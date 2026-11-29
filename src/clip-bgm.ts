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

import { GALLERY_API, VIDEO_API, type MusicVideoTarget } from './protocol.ts'
import { resolveServedClip } from './clip-compose.ts'
import { describeTools, findTool, runProcess, tail, type ToolPair } from './video-tools.ts'

// --------------------------------------------------------------- constants

/** A clip longer than this is refused before payment: the score would be a guess. */
export const VIDEO_BGM_MAX_SECONDS = 300

/** ACE-Step's own floor; a shorter clip still gets a 5s score and is trimmed locally. */
export const VIDEO_BGM_MIN_SECONDS = 5

/** Wall-clock cap for one probe. */
const PROBE_TIMEOUT_MS = 60_000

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

// ---------------------------------------------------------------- the seam

/** One probed clip, resolved to a real local file. */
export interface ClipBgmSource {
  /** Absolute path on this machine. */
  path: string
  probe: ClipBgmProbe
}

/** The injected seam: everything the routes need from the local media stack. */
export interface ClipBgmMixer {
  /** Whether both tools were found (never throws). */
  available: () => boolean
  /** Human-readable tool summary, for the "ffmpeg is missing" diagnostic. */
  describe: () => string
  /** Resolve one served clip URL and measure it. Throws {@link ClipBgmError}. */
  probe: (url: string) => Promise<ClipBgmSource>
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
export function createClipBgmMixer(): ClipBgmMixer {
  let cached: ToolPair | undefined
  const locate = (): ToolPair => {
    if (cached === undefined) cached = { ffmpeg: findTool('ffmpeg'), ffprobe: findTool('ffprobe') }
    return cached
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
      const result = await runProcess(found.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path], {
        timeoutMs: PROBE_TIMEOUT_MS,
      })
      if (result.code !== 0) throw new ClipBgmError('bgm-probe-failed', `ffprobe 退出码 ${result.code}：${tail(result.stderr)}`)
      return { path, probe: parseProbeJson(result.stdout) }
    },
  }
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
