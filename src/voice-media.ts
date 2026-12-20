/**
 * Local audio media work for the voice workbench.
 *
 * This file owns ffmpeg/ffprobe invocations only: normalization, measurement,
 * concatenation, free post-processing, loudness matching and drama stems. It
 * never talks to a speech provider; paid audio arrives here as local files.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SpeechPostProcess } from './protocol.ts'
import { describeTools, findTool, runProcess, tail } from './video-tools.ts'

const TIMEOUT_MS = 10 * 60_000
const PROBE_TIMEOUT_MS = 60_000

export class VoiceMediaError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'VoiceMediaError'
    this.code = code
  }
}

function tools(): { ffmpeg: string; ffprobe: string } {
  const ffmpeg = findTool('ffmpeg')
  const ffprobe = findTool('ffprobe')
  if (ffmpeg === undefined || ffprobe === undefined) {
    throw new VoiceMediaError('voice-tools-missing', `语音后期需要 ffmpeg 与 ffprobe；${describeTools({ ffmpeg, ffprobe })}`)
  }
  return { ffmpeg, ffprobe }
}

async function run(command: string, args: readonly string[], timeoutMs = TIMEOUT_MS): Promise<void> {
  const result = await runProcess(command, args, { timeoutMs })
  if (result.code !== 0) throw new VoiceMediaError('voice-media-failed', `${path.basename(command)} 退出码 ${result.code}：${tail(result.stderr)}`)
}

/** Container duration in seconds, undefined when ffprobe cannot measure it. */
export async function probeAudioDuration(file: string): Promise<number | undefined> {
  const { ffprobe } = tools()
  const result = await runProcess(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeoutMs: PROBE_TIMEOUT_MS })
  if (result.code !== 0) return undefined
  const seconds = Number.parseFloat(result.stdout.trim())
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

export interface AudioVolume {
  meanVolumeDb?: number
  maxVolumeDb?: number
}

/** Parse ffmpeg's volumedetect stderr. */
export function parseVolumeDetect(stderr: string): AudioVolume {
  const mean = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(stderr)
  const max = /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(stderr)
  return {
    ...mean === null ? {} : { meanVolumeDb: Number(mean[1]) },
    ...max === null ? {} : { maxVolumeDb: Number(max[1]) },
  }
}

/** Measure mean/max volume through ffmpeg volumedetect. */
export async function measureVolume(file: string): Promise<AudioVolume> {
  const { ffmpeg } = tools()
  const result = await runProcess(ffmpeg, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { timeoutMs: PROBE_TIMEOUT_MS })
  // volumedetect reports on stderr even for a successful run.
  return parseVolumeDetect(result.stderr)
}

/** Whether a generated take looks collapsed enough to justify the single seed+1 retry. */
export function speechCollapsed(volume: AudioVolume, durationSeconds: number | undefined, text: string): boolean {
  if ((volume.meanVolumeDb ?? 0) < -40) return true
  // Speech is slower than ~18 Chinese characters/second even when hurried. A
  // drastically shorter file is usually truncation rather than performance.
  if (durationSeconds !== undefined && [...text].length >= 12 && durationSeconds < [...text].length / 18) return true
  return false
}

/** Normalize an uploaded reference to mono 24 kHz 16-bit wav, trimmed to start/end. */
export async function normalizeVoiceReference(inputFile: string, outputFile: string, startSeconds: number, endSeconds: number | undefined): Promise<void> {
  const { ffmpeg } = tools()
  const duration = endSeconds === undefined ? undefined : Math.max(0, endSeconds - startSeconds)
  const args = ['-y', '-hide_banner', '-ss', String(Math.max(0, startSeconds)), '-i', inputFile]
  if (duration !== undefined) args.push('-t', String(duration))
  args.push('-vn', '-ac', '1', '-ar', '24000', '-sample_fmt', 's16', outputFile)
  await run(ffmpeg, args)
}

/** Build the ffmpeg argument vector for joining chunks with silence gaps. */
export function buildSpeechConcatArgs(input: { files: string[]; paragraphAfter?: boolean[]; sentenceGapMs: number; paragraphGapMs: number; outputFile: string }): string[] {
  const args = ['-y', '-hide_banner']
  const parts: string[] = []
  let index = 0
  for (const [fileIndex, file] of input.files.entries()) {
    args.push('-i', file)
    parts.push(`[${index}:a]aresample=44100,aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono[a${index}]`)
    index += 1
    if (fileIndex < input.files.length - 1) {
      const gap = (input.paragraphAfter?.[fileIndex] === true ? input.paragraphGapMs : input.sentenceGapMs) / 1000
      if (gap > 0) {
        args.push('-f', 'lavfi', '-i', `aevalsrc=0:d=${gap.toFixed(3)}:s=44100`)
        parts.push(`[${index}:a]aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono[a${index}]`)
        index += 1
      }
    }
  }
  const concatInputs = Array.from({ length: index }, (_, part) => `[a${part}]`).join('')
  parts.push(`${concatInputs}concat=n=${index}:v=0:a=1[out]`)
  args.push('-filter_complex', parts.join(';'), '-map', '[out]', '-ar', '44100', '-ac', '1', '-sample_fmt', 's16', input.outputFile)
  return args
}

/** Join chunk files onto one 44.1 kHz mono wav timeline. */
export async function concatSpeechFiles(input: { files: string[]; paragraphAfter?: boolean[]; sentenceGapMs: number; paragraphGapMs: number; outputFile: string }): Promise<void> {
  const { ffmpeg } = tools()
  if (input.files.length === 1) {
    await run(ffmpeg, ['-y', '-hide_banner', '-i', input.files[0], '-vn', '-ar', '44100', '-ac', '1', '-sample_fmt', 's16', input.outputFile])
    return
  }
  await run(ffmpeg, buildSpeechConcatArgs(input))
}

function atempoFilters(speed: number): string[] {
  let remaining = Math.min(2, Math.max(0.5, speed))
  const filters: string[] = []
  while (remaining > 2) { filters.push('atempo=2'); remaining /= 2 }
  while (remaining < 0.5) { filters.push('atempo=0.5'); remaining /= 0.5 }
  if (Math.abs(remaining - 1) > 0.001) filters.push(`atempo=${remaining.toFixed(4)}`)
  return filters
}

/** Build the free local post-processing filter chain. */
export function speechPostFilters(post: SpeechPostProcess | undefined, loudnessNormalize = false): string[] {
  const filters: string[] = []
  if (post?.pitchSemitones !== undefined && post.pitchSemitones !== 0) {
    const ratio = Math.pow(2, post.pitchSemitones / 12)
    filters.push(`asetrate=44100*${ratio.toFixed(6)}`, 'aresample=44100', `atempo=${(1 / ratio).toFixed(6)}`)
  }
  if (post?.speed !== undefined) filters.push(...atempoFilters(post.speed))
  if (post?.gainDb !== undefined && post.gainDb !== 0) filters.push(`volume=${post.gainDb.toFixed(2)}dB`)
  if (loudnessNormalize) filters.push('loudnorm=I=-16:TP=-1.5:LRA=11')
  return filters
}

/** Apply local post-processing and/or loudness normalization. */
export async function processSpeechFile(inputFile: string, outputFile: string, post?: SpeechPostProcess, loudnessNormalize = false): Promise<void> {
  const { ffmpeg } = tools()
  const filters = speechPostFilters(post, loudnessNormalize)
  const args = ['-y', '-hide_banner', '-i', inputFile]
  if (filters.length > 0) args.push('-af', filters.join(','))
  args.push('-ar', '44100', '-ac', '1', '-sample_fmt', 's16', outputFile)
  await run(ffmpeg, args)
}

/** Input on a drama timeline: one local wav, its role, text and start offset. */
export interface DramaTimelineInput {
  role: string
  text: string
  file: string
  start: number
  duration: number
  takeId?: string
}

function timelineDuration(lines: readonly DramaTimelineInput[]): number {
  return Math.max(0, ...lines.map(line => line.start + line.duration))
}

/**
 * Build a role-stem or mixdown graph by delaying every input onto one shared
 * timeline. Every stem is exactly the same length, which is what makes the ZIP
 * usable in an editor without manual alignment.
 */
export function buildDramaMixArgs(lines: readonly DramaTimelineInput[], outputFile: string, role?: string): string[] {
  const selected = role === undefined ? lines : lines.filter(line => line.role === role)
  const args = ['-y', '-hide_banner']
  for (const line of selected) args.push('-i', line.file)
  const total = timelineDuration(lines)
  if (selected.length === 0) {
    args.push('-f', 'lavfi', '-i', `anullsrc=r=44100:cl=mono:d=${Math.max(0.1, total).toFixed(3)}`)
    args.push('-map', String(selected.length))
  } else {
    const parts: string[] = []
    const labels: string[] = []
    selected.forEach((line, index) => {
      const delay = Math.max(0, Math.round(line.start * 1000))
      parts.push(`[${index}:a]aresample=44100,aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono,adelay=${delay}|${delay},apad=pad_dur=${Math.max(0.1, total).toFixed(3)},atrim=duration=${Math.max(0.1, total).toFixed(3)}[a${index}]`)
      labels.push(`[a${index}]`)
    })
    if (selected.length === 1) parts.push(`${labels[0]}anull[out]`)
    else parts.push(`${labels.join('')}amix=inputs=${selected.length}:normalize=0[out]`)
    args.push('-filter_complex', parts.join(';'), '-map', '[out]')
  }
  args.push('-ar', '44100', '-ac', '1', '-sample_fmt', 's16', outputFile)
  return args
}

/** Render one drama stem/mixdown WAV. */
export async function renderDramaMix(lines: readonly DramaTimelineInput[], outputFile: string, role?: string): Promise<void> {
  const { ffmpeg } = tools()
  await run(ffmpeg, buildDramaMixArgs(lines, outputFile, role))
}

/** Build the ffmpeg argv for layering a looping music bed under a voice take. */
export function buildVoiceMusicMixArgs(
  voiceFile: string,
  musicFile: string,
  outputFile: string,
  musicVolume = 0.25,
  durationSeconds?: number,
): string[] {
  const volume = Number.isFinite(musicVolume) ? Math.min(2, Math.max(0, musicVolume)) : 0.25
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', voiceFile,
    '-stream_loop', '-1', '-i', musicFile,
    '-filter_complex', `[1:a]volume=${volume.toFixed(3)}[bgm];[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[mix]`,
    '-map', '[mix]', '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le',
  ]
  if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0) {
    args.push('-t', durationSeconds.toFixed(3))
  }
  args.push(outputFile)
  return args
}

/** Mix a looping background music track under a voice take, locally. */
export async function mixVoiceWithMusic(
  voiceFile: string,
  musicFile: string,
  outputFile: string,
  musicVolume = 0.25,
  durationSeconds?: number,
): Promise<void> {
  const { ffmpeg } = tools()
  await run(ffmpeg, buildVoiceMusicMixArgs(voiceFile, musicFile, outputFile, musicVolume, durationSeconds))
}

/** Create one temporary directory the caller must remove. */
export async function voiceTempDir(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-voice-'))
}
