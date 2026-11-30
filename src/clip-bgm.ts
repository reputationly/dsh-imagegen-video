/**
 * Local score-for-a-clip pipeline (ffmpeg) — the host half of 「给视频配乐」.
 *
 * Two halves, split the same way `clip-compose.ts` splits its own:
 *
 *  - **what to do** is pure and exported (`canCopyVideoToMp4`, `parseProbeJson`,
 *    `planVideoBgm`, and later `bgmDurationPlan` / `buildBgmMixArgs`), so the
 *    smoke suites can pin the exact ffmpeg argv with no ffmpeg installed;
 *  - **doing it** is one constructor (`createClipBgmMixer`) that resolves the
 *    tools, runs them, and hands back plain data.
 *
 * Why this file is separate from `music-engine.ts`: nothing here talks to a
 * music provider. The score is already paid for and on disk; this is local
 * media work, and a music-engine change must never be able to break it.
 *
 * Three measured facts shape the design:
 *
 *  - the picture is **copied**, never re-encoded: a portrait 9:16 clip must stay
 *    1080×1920. `buildStitchArgs` is not reusable precisely because it normalises
 *    everything onto 1280×720.
 *  - referencing an audio stream the video does not have fails the whole
 *    filtergraph, so "does it have audio" must be measured, not assumed.
 *  - the duration that decides the score's length must come from ffprobe on this
 *    machine. A client-declared duration is a hint for the UI only.
 */

import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { GALLERY_API, VIDEO_API, type MusicVideoTarget } from './protocol.ts'
import { resolveServedClip } from './clip-compose.ts'
import { describeTools, findTool, runProcess, tail, type ProcessResult, type ToolPair } from './video-tools.ts'

// --------------------------------------------------------------- constants

/** A clip longer than this is refused before payment: the score would be a guess. */
export const VIDEO_BGM_MAX_SECONDS = 300

/** ACE-Step's own floor; a shorter clip still gets a 5s score and is trimmed locally. */
export const VIDEO_BGM_MIN_SECONDS = 5

/** Wall-clock cap for one probe. */
const PROBE_TIMEOUT_MS = 60_000

/** Wall-clock cap for one mix. A 5-minute clip mixes in seconds; this is a hang guard. */
const MIX_TIMEOUT_MS = 10 * 60_000

/** Levels for the two mix modes. Product decision, not a technical limit. */
export const BGM_ORIGINAL_VOLUME = 1
export const BGM_MUSIC_VOLUME = 0.4

/** Everything the mix re-encodes its audio to. */
const MIX_SAMPLE_RATE = 48_000

/**
 * Container formats a copied video stream can live in for the output.
 *
 * Matched against ffprobe's comma-separated `format_name`, which for an MP4 is
 * `mov,mp4,m4a,3gp,3g2,mj2` — so the check is "some part is mp4 or mov", never
 * an equality against the whole string.
 */
const COPYABLE_FORMATS = ['mp4', 'mov'] as const

/**
 * Video codecs accepted for `-c:v copy` into MP4.
 *
 * Everything else (vp9/av1 in webm, mpeg2, prores) would have to be re-encoded
 * to land in MP4. The first version refuses those by name instead of silently
 * re-encoding the user's picture: a re-encode changes quality and costs minutes,
 * which is a different product decision than "add a score".
 */
const COPYABLE_VIDEO_CODECS = ['h264', 'hevc'] as const

// ------------------------------------------------------------------ errors

/** Stable failure codes; the routes hand these to the browser verbatim. */
export type ClipBgmCode =
  | 'video-unresolvable'
  | 'bgm-tools-missing'
  | 'bgm-probe-failed'
  | 'bgm-unsupported-video'
  | 'video-too-long'
  | 'bgm-encode-failed'
  | 'video-publish-failed'

export class ClipBgmError extends Error {
  readonly code: ClipBgmCode
  constructor(code: ClipBgmCode, message: string) {
    super(message)
    this.name = 'ClipBgmError'
    this.code = code
  }
}

// ------------------------------------------------------------ pure: probing

/** What the mix needs to know about one source clip, all of it measured. */
export interface ClipBgmProbe {
  /** Container duration in seconds. */
  durationSeconds: number
  hasAudio: boolean
  /** Coded pixel size, before any rotation metadata is applied. */
  width: number
  height: number
  /** Size the viewer actually sees; swapped when the stream declares a 90° rotation. */
  displayWidth: number
  displayHeight: number
  codecName: string
  /** ffprobe's `format_name`, e.g. `mov,mp4,m4a,3gp,3g2,mj2`. */
  formatName: string
}

interface ProbeStream {
  codec_type?: unknown
  codec_name?: unknown
  width?: unknown
  height?: unknown
  duration?: unknown
  tags?: unknown
  side_data_list?: unknown
}

/** Read the rotation in degrees out of a stream's display matrix, if present. */
function rotationOf(stream: ProbeStream): number {
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : []
  for (const entry of sideData) {
    if (entry === null || typeof entry !== 'object') continue
    const rotation = (entry as { rotation?: unknown }).rotation
    if (typeof rotation === 'number' && Number.isFinite(rotation)) return rotation
  }
  // Older containers carry the same fact as a tag (`rotate=90`).
  const tags = stream.tags !== null && typeof stream.tags === 'object' ? stream.tags as Record<string, unknown> : {}
  const tagged = tags.rotate ?? tags.rotation
  const parsed = typeof tagged === 'string' ? Number(tagged) : typeof tagged === 'number' ? tagged : Number.NaN
  return Number.isFinite(parsed) ? parsed : 0
}

function positive(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/**
 * Turn `ffprobe -print_format json -show_streams -show_format` output into a probe.
 *
 * Throws `bgm-probe-failed` for anything it cannot answer honestly: a clip whose
 * duration or pixel size is unknown cannot be scored to length or reported in the
 * video history without lying.
 */
export function parseProbeJson(stdout: string): ClipBgmProbe {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new ClipBgmError('bgm-probe-failed', 'ffprobe 返回的内容不是 JSON，无法判断视频参数')
  }
  if (parsed === null || typeof parsed !== 'object') throw new ClipBgmError('bgm-probe-failed', 'ffprobe 没有返回任何流信息')
  const { streams, format } = parsed as { streams?: unknown; format?: unknown }
  const rows = Array.isArray(streams) ? streams.filter((row): row is ProbeStream => row !== null && typeof row === 'object') : []
  const video = rows.find(row => row.codec_type === 'video')
  if (video === undefined) throw new ClipBgmError('bgm-probe-failed', '这条视频里没有视频流')
  const formatRow = format !== null && typeof format === 'object' ? format as Record<string, unknown> : {}
  const duration = positive(formatRow.duration) || positive(video.duration)
  if (duration <= 0) throw new ClipBgmError('bgm-probe-failed', '读不到视频时长')
  const width = positive(video.width)
  const height = positive(video.height)
  if (width <= 0 || height <= 0) throw new ClipBgmError('bgm-probe-failed', '读不到视频画面尺寸')
  const rotation = rotationOf(video)
  const turned = Math.abs(Math.round(rotation / 90)) % 2 === 1
  return {
    durationSeconds: duration,
    hasAudio: rows.some(row => row.codec_type === 'audio'),
    width,
    height,
    displayWidth: turned ? height : width,
    displayHeight: turned ? width : height,
    codecName: typeof video.codec_name === 'string' ? video.codec_name : '',
    formatName: typeof formatRow.format_name === 'string' ? formatRow.format_name : '',
  }
}

/** Whether this clip's picture can be copied straight into an MP4 without re-encoding. */
export function canCopyVideoToMp4(input: { codecName: string; formatName: string }): boolean {
  const codec = input.codecName.trim().toLowerCase()
  if (!(COPYABLE_VIDEO_CODECS as readonly string[]).includes(codec)) return false
  const parts = input.formatName.split(',').map(part => part.trim().toLowerCase())
  return COPYABLE_FORMATS.some(format => parts.includes(format))
}

/** What a preflight decided, or why it refused. */
export type VideoBgmPlan =
  | { ok: true; durationSeconds: number }
  | { ok: false; code: ClipBgmCode; message: string }

/**
 * Decide the score's length for one measured clip.
 *
 * Rounded UP to whole seconds on purpose: ACE-Step has only ever been verified
 * with integer `audio_duration`, and the local trim/loop absorbs the leftover, so
 * there is nothing to gain from sending a fractional target.
 */
export function planVideoBgm(probe: ClipBgmProbe): VideoBgmPlan {
  if (!canCopyVideoToMp4({ codecName: probe.codecName, formatName: probe.formatName })) {
    return {
      ok: false,
      code: 'bgm-unsupported-video',
      message: `这条视频的编码（${probe.codecName || '未知'} / ${probe.formatName || '未知容器'}）无法在不重编码画面的前提下合成，请先转成 H.264 或 HEVC 的 MP4`,
    }
  }
  if (!(probe.durationSeconds > 0)) return { ok: false, code: 'bgm-probe-failed', message: '读不到视频时长' }
  if (probe.durationSeconds > VIDEO_BGM_MAX_SECONDS) {
    return {
      ok: false,
      code: 'video-too-long',
      message: `视频 ${probe.durationSeconds.toFixed(1)} 秒，超过 ${VIDEO_BGM_MAX_SECONDS} 秒上限：请先剪出一段再来配乐`,
    }
  }
  return { ok: true, durationSeconds: Math.max(VIDEO_BGM_MIN_SECONDS, Math.ceil(probe.durationSeconds)) }
}

// ------------------------------------------------------------ pure: planning

/** What one mix run has to decide before any argv exists. */
export interface BgmDurationPlan {
  /** Seconds the output is cut to: the clip's own length. */
  targetSeconds: number
  /** Whether the music input must be looped to cover the clip. */
  loopMusic: boolean
  /** Whether the clip's own audio is mixed in (false for `replace` or a silent clip). */
  mixed: boolean
}

/**
 * Decide loop/trim/mix for one pair of inputs.
 *
 * The clip is always the length authority: a score that runs long is trimmed, a
 * score that runs short is looped. Both are local, free operations, which is why
 * the engine's own output length never has to be exact.
 */
export function bgmDurationPlan(input: {
  videoSeconds: number
  videoHasAudio: boolean
  musicSeconds: number
  mode: 'mix' | 'replace'
}): BgmDurationPlan {
  const targetSeconds = Math.max(0, input.videoSeconds)
  return {
    targetSeconds,
    // A hair of tolerance keeps a score that is 0.02s short from being looped
    // just to fill a rounding gap.
    loopMusic: input.musicSeconds + 0.05 < targetSeconds,
    mixed: input.mode === 'mix' && input.videoHasAudio,
  }
}

/** Seconds formatted for a filter expression. */
function secondsOf(value: number): string {
  return Math.max(0, value).toFixed(3)
}

/** Limiter choice: `alimiter` when the build has it, a plain gain trim otherwise. */
export type BgmLimiter = 'alimiter' | 'volume'

export interface BgmMixInput {
  videoPath: string
  musicPath: string
  outputPath: string
  plan: BgmDurationPlan
  /** Which limiter chain to emit; the executor retries with `volume` when `alimiter` is missing. */
  limiter?: BgmLimiter
}

/**
 * The exact ffmpeg argv for one mix.
 *
 * Deliberately fixed rather than "reasonable defaults": the picture is copied
 * (never scaled or re-encoded), the audio is always re-encoded because it is
 * trimmed and mixed, `-t` is an OUTPUT option so the result is exactly the clip's
 * length, and `[0:a]` is never referenced unless the clip really has audio —
 * referencing a missing stream fails the whole filtergraph.
 */
export function buildBgmMixArgs(input: BgmMixInput): string[] {
  const duration = secondsOf(input.plan.targetSeconds)
  const audioChain = `atrim=0:${duration},asetpts=PTS-STARTPTS,aformat=sample_rates=${MIX_SAMPLE_RATE}:channel_layouts=stereo`
  const limiter = input.limiter ?? 'alimiter'
  const filter = input.plan.mixed
    ? `[0:a]aformat=sample_rates=${MIX_SAMPLE_RATE}:channel_layouts=stereo,volume=${BGM_ORIGINAL_VOLUME}[orig];`
      + `[1:a]${audioChain},volume=${BGM_MUSIC_VOLUME}[bgm];`
      // The limiter is the last stage: it is what keeps a loud original plus a
      // 40% score from clipping. When the build lacks `alimiter`, the substitute
      // has to attenuate on purpose (a plain `volume=1.0` there would be a
      // limiter in name only).
      + `[orig][bgm]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0${limiter === 'alimiter' ? ',alimiter=limit=0.95' : ',volume=0.9'}[aout]`
    : `[1:a]${audioChain},volume=1.0[aout]`
  return [
    '-hide_banner',
    '-y',
    '-i', input.videoPath,
    ...input.plan.loopMusic ? ['-stream_loop', '-1'] : [],
    '-i', input.musicPath,
    '-filter_complex', filter,
    '-map', '0:v:0',
    '-map', '[aout]',
    '-t', duration,
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    input.outputPath,
  ]
}

/** `16:9`-style label from the clip's DISPLAY size, for the video history row. */
export function aspectRatioOf(width: number, height: number): string {
  if (!(width > 0) || !(height > 0)) return '16:9'
  const gcd = (a: number, b: number): number => b === 0 ? a : gcd(b, a % b)
  const divisor = gcd(Math.round(width), Math.round(height))
  const w = Math.round(width) / divisor
  const h = Math.round(height) / divisor
  // Reduced ratios stay readable up to phone dimensions; beyond that a decimal
  // pair is more honest than something like 1366:768.
  return w <= 32 && h <= 32 ? `${w}:${h}` : `${(width / height).toFixed(2)}:1`
}

// ---------------------------------------------------------------- the seam

/** One probed clip, resolved to a real local file. */
export interface ClipBgmSource {
  /** Absolute path on this machine. */
  path: string
  probe: ClipBgmProbe
}

/** What one finished ffmpeg run produced. */
export interface ClipBgmRender {
  bytes: Uint8Array
  mime: string
  /** Measured from the produced file, never summed from the inputs. */
  duration?: number
  /** Whether the produced file really carries an audio track. */
  hasAudio: boolean
}

/** One mix request, already resolved to local files. */
export interface ClipBgmRenderInput {
  videoPath: string
  musicPath: string
  plan: BgmDurationPlan
}

/** The injected seam: everything the routes need from the local media stack. */
export interface ClipBgmMixer {
  /** Whether both tools were found (never throws). */
  available: () => boolean
  /** Human-readable tool summary, for the "ffmpeg is missing" diagnostic. */
  describe: () => string
  /** Resolve one served clip URL and measure it. Throws {@link ClipBgmError}. */
  probe: (url: string) => Promise<ClipBgmSource>
  /**
   * Container duration of a local audio file.
   *
   * Measured rather than read from the history row: the provider's duration is
   * optional metadata, and a wrong value here would trim or loop the score for
   * no reason.
   */
  probeAudioSeconds: (filePath: string) => Promise<number>
  /** Run the mix and return the produced bytes. Throws {@link ClipBgmError}. */
  render: (input: ClipBgmRenderInput) => Promise<ClipBgmRender>
}

function assertServedClipUrl(url: string): void {
  if (url.trim() === '') throw new ClipBgmError('video-unresolvable', '缺少视频地址')
  const path = ((): string => {
    try {
      return new URL(url, 'http://localhost').pathname
    } catch {
      return ''
    }
  })()
  const ours = [VIDEO_API.file, GALLERY_API.videoFile].some(prefix => path.startsWith(`${prefix}/`))
  if (!ours) throw new ClipBgmError('video-unresolvable', '这条视频不是本机视频库里的片段，无法在本地合成')
}

/**
 * The host's local score mixer.
 *
 * Constructed with no arguments, like `createClipComposer()`: the tool paths are
 * resolved lazily on first use, so a machine without ffmpeg still runs every
 * other music feature and only the preflight reports the missing tool.
 */
export interface ClipBgmMixerOptions {
  /**
   * Tool lookup override, mainly so tests can simulate "not installed yet".
   * Production omits it and gets `findTool`'s absolute-path discovery.
   */
  lookup?: (name: 'ffmpeg' | 'ffprobe') => string | undefined
}

export function createClipBgmMixer(options: ClipBgmMixerOptions = {}): ClipBgmMixer {
  const lookup = options.lookup ?? findTool
  let cached: ToolPair | undefined
  /**
   * Resolve the tools, but do not cache a FAILED answer forever.
   *
   * The common real-world sequence is: the user hits "ffmpeg is missing", installs
   * it, and retries — without restarting the host. Caching `undefined` would keep
   * failing until a restart, which reads as "the plugin is broken". A successful
   * pair stays cached (that is the steady state); a half-found or empty pair is
   * re-checked on the next call. `dropTools` covers the other direction: a cached
   * path that no longer launches is forgotten so the next call re-checks.
   */
  const locate = (): ToolPair => {
    if (cached !== undefined && cached.ffmpeg !== undefined && cached.ffprobe !== undefined) return cached
    cached = { ffmpeg: lookup('ffmpeg'), ffprobe: lookup('ffprobe') }
    return cached
  }
  const dropTools = (): void => { cached = undefined }
  /**
   * Run one tool, treating "the binary no longer starts" as a missing tool.
   *
   * That is what an uninstalled ffmpeg looks like when the path was cached: spawn
   * fails with ENOENT. Reporting it as a media-tools problem (and forgetting the
   * stale path) is both honest and self-healing.
   */
  const runTool = async (command: string, args: readonly string[], timeoutMs: number): Promise<ProcessResult> => {
    try {
      return await runProcess(command, args, { timeoutMs })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Only "it would not start" means the install is gone. A timeout or an abort
      // is a real run that did not finish: reporting that as "ffmpeg is missing"
      // would send the user to reinstall a working tool, and evicting the cached
      // path would make the next attempt re-discover it for no reason.
      if (!isMissingToolFailure(message)) throw error
      dropTools()
      throw new ClipBgmError('bgm-tools-missing', `媒体工具无法启动（${path.basename(command)}）：${message}`)
    }
  }
  const requireTools = (): Required<ToolPair> => {
    const found = locate()
    if (found.ffmpeg === undefined || found.ffprobe === undefined) {
      throw new ClipBgmError('bgm-tools-missing', `配乐合成需要 ffmpeg 与 ffprobe；${describeTools(found)}`)
    }
    return { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe }
  }
  /** Measure a produced file: duration and whether it really has audio. */
  const inspectOutput = async (ffprobe: string, filePath: string): Promise<{ duration?: number; hasAudio: boolean }> => {
    const result = await runTool(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', filePath], PROBE_TIMEOUT_MS).catch(() => undefined)
    if (result === undefined || result.code !== 0) return { hasAudio: false }
    try {
      const probe = parseProbeJson(result.stdout)
      return { duration: probe.durationSeconds, hasAudio: probe.hasAudio }
    } catch {
      return { hasAudio: false }
    }
  }

  /** Container duration of one local file, or undefined when it cannot be read. */
  const durationOf = async (ffprobe: string, filePath: string): Promise<number | undefined> => {
    const result = await runTool(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-print_format', 'json', filePath], PROBE_TIMEOUT_MS)
    if (result.code !== 0) return undefined
    const parsed = ((): unknown => {
      try { return JSON.parse(result.stdout) } catch { return undefined }
    })()
    const duration = parsed !== null && typeof parsed === 'object'
      ? positive((parsed as { format?: { duration?: unknown } }).format?.duration)
      : 0
    return duration > 0 ? duration : undefined
  }

  return {
    available: () => {
      const found = locate()
      return found.ffmpeg !== undefined && found.ffprobe !== undefined
    },
    describe: () => describeTools(locate()),
    probe: async (url: string): Promise<ClipBgmSource> => {
      assertServedClipUrl(url)
      const found = locate()
      if (found.ffprobe === undefined) {
        throw new ClipBgmError('bgm-tools-missing', `需要 ffprobe 才能检查视频；${describeTools(found)}`)
      }
      // Resolve AFTER the URL gate: the gate is what says the path may only come
      // from our own stores, and it must not be skippable by a failed lookup.
      const path = await resolveServedClip(url)
      if (path === undefined) throw new ClipBgmError('video-unresolvable', '这条视频的本地文件已不在，可能已被删除')
      const result = await runTool(found.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path], PROBE_TIMEOUT_MS)
      if (result.code !== 0) throw new ClipBgmError('bgm-probe-failed', `ffprobe 退出码 ${result.code}：${tail(result.stderr)}`)
      return { path, probe: parseProbeJson(result.stdout) }
    },
    probeAudioSeconds: async (filePath: string): Promise<number> => {
      const { ffprobe } = requireTools()
      const duration = await durationOf(ffprobe, filePath)
      if (duration === undefined) throw new ClipBgmError('bgm-probe-failed', '读不到配乐音频的时长')
      return duration
    },
    render: async (input: ClipBgmRenderInput): Promise<ClipBgmRender> => {
      const { ffmpeg, ffprobe } = requireTools()
      // A mix of a zero-length clip would produce an empty file; refuse it here
      // rather than letting ffmpeg write something unplayable.
      if (!(input.plan.targetSeconds > 0)) throw new ClipBgmError('bgm-encode-failed', '源视频时长为 0，无法合成')
      const dir = await fs.mkdtemp(path.join(tmpdir(), 'dsh-bgm-'))
      const outputPath = path.join(dir, 'scored.mp4')
      try {
        const runOnce = async (limiter: BgmLimiter) => await runTool(
          ffmpeg,
          buildBgmMixArgs({ videoPath: input.videoPath, musicPath: input.musicPath, outputPath, plan: input.plan, limiter }),
          MIX_TIMEOUT_MS,
        )
        let result = await runOnce('alimiter')
        // `alimiter` is not in every ffmpeg build. Retry exactly once, and only
        // when the failure says that filter is the reason — any other error is a
        // real error and must not be masked as "retried with a fallback".
        if (result.code !== 0 && /no such filter:?\s*'?alimiter/i.test(result.stderr)) {
          result = await runOnce('volume')
        }
        if (result.code !== 0) throw new ClipBgmError('bgm-encode-failed', `ffmpeg 退出码 ${result.code}：${tail(result.stderr)}`)
        const bytes = await fs.readFile(outputPath)
        if (bytes.length === 0) throw new ClipBgmError('bgm-encode-failed', 'ffmpeg 没有产出任何数据')
        // Measure the RESULT, not the intent: a copy-muxed file can come out
        // shorter, longer or without an audio track depending on the source, and
        // reporting either as success would be a lie the history then repeats.
        const inspected = await inspectOutput(ffprobe, outputPath)
        return {
          bytes,
          mime: 'video/mp4',
          ...inspected.duration === undefined ? {} : { duration: inspected.duration },
          hasAudio: inspected.hasAudio,
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => { /* best effort */ })
      }
    },
  }
}

/**
 * Whether a failed child process means "this tool is not installed".
 *
 * `runProcess` rejects on three things: a spawn failure (`could not start`), the
 * wall-clock timeout, and an abort. Only the first is a missing install — the
 * other two are real runs that the caller has to see as such.
 */
export function isMissingToolFailure(message: string): boolean {
  return /could not start/i.test(message)
}

/**
 * Build the target the rest of the host works from.
 *
 * `durationSeconds` becomes the MEASURED length (what the file really is), while
 * the caller writes the rounded generation target into the request separately.
 */
export function measuredTarget(target: MusicVideoTarget, probe: ClipBgmProbe): MusicVideoTarget {
  return { ...target, durationSeconds: Number(probe.durationSeconds.toFixed(3)) }
}
