/**
 * Gateway music generation engine: submit → poll → download.
 *
 * This is deliberately smaller than the video engine: music has one gateway
 * task API (`/v1/videos`) and one output file. Provider/model differences are
 * already resolved by `music-model-catalog.ts`; this file owns transport,
 * timeout/cancellation, diagnostics, and byte limits.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { MusicGenerateRequest } from './protocol.ts'
import { executionMusicDecision, musicTaskBody, type MusicRouteDecision } from './music-model-catalog.ts'
import { bodyByteLength, networkErrorFields, recordDiagnostic } from './diagnostics-store.ts'

/** Channel credentials the host resolved for one render. */
export interface MusicUpstreamConfig {
  apiUrl: string
  apiKey: string
  apiUrlFull?: boolean
  channelName?: string
}

/** Raw provider outcome before host persistence. */
export interface MusicEngineOutput {
  audios: Array<{ bytes: Buffer; mime: string; sourceUrl: string; duration?: number }>
  scoreAbc?: string
  remoteTaskId?: string
  durationSeconds?: number
}

/** One submit notification, consumed by the queue to persist restart state. */
export interface MusicSubmitEvent {
  signal: AbortSignal
  upstream: MusicUpstreamConfig
  request: MusicGenerateRequest
  taskId: string
  submittedAt: number
}

const submitListeners = new Set<(event: MusicSubmitEvent) => void>()

/** Subscribe to successful remote submits. Used only by the host task queue. */
export function onMusicSubmitted(listener: (event: MusicSubmitEvent) => void): () => void {
  submitListeners.add(listener)
  return () => { submitListeners.delete(listener) }
}

function emitMusicSubmitted(event: MusicSubmitEvent): void {
  for (const listener of submitListeners) {
    try { listener(event) } catch { /* observers must not break rendering */ }
  }
}

/** Host-shaped error with enough classification for retry/copy decisions. */
export class MusicGenError extends Error {
  readonly code: string
  readonly status?: number
  readonly retryable: boolean

  constructor(message: string, code: string, retryable = false, status?: number) {
    super(message)
    this.name = 'MusicGenError'
    this.code = code
    this.retryable = retryable
    if (status !== undefined) this.status = status
  }
}

/** Hard cap so a bad upstream cannot make the host buffer unbounded audio. */
export const MAX_MUSIC_BYTES = 128 * 1024 * 1024
const POLL_INTERVAL_MS = 5_000
const POLL_TIMEOUT_MS = 20 * 60_000

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const onAbort = (): void => { cleanup(); reject(new MusicGenError('已取消', 'cancelled')) }
    const cleanup = (): void => { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function joinUrl(apiUrl: string, suffix: string): string {
  return `${apiUrl.replace(/\/+$/, '')}${suffix}`
}

function displayUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url.split('?')[0] ?? url
  }
}

function recordFailure(phase: 'music-submit' | 'music-poll' | 'music-download', upstream: MusicUpstreamConfig, request: MusicGenerateRequest, url: string, method: string, error: unknown, requestBody?: unknown, responseBody?: string): void {
  const failure = error instanceof MusicGenError ? error : new MusicGenError(error instanceof Error ? error.message : String(error), 'network')
  const network = networkErrorFields(error)
  recordDiagnostic({
    phase,
    channel: upstream.channelName?.trim() || '默认渠道',
    model: request.upstream ?? '',
    mode: `music-${request.play}`,
    url: displayUrl(url),
    method,
    status: failure.status,
    errorCode: network.errorCode,
    failureCode: failure.code,
    message: failure.message,
    requestExcerpt: requestBody === undefined ? undefined : JSON.stringify(requestBody),
    bodyExcerpt: responseBody,
    requestBytes: requestBody === undefined ? undefined : bodyByteLength(JSON.stringify(requestBody)),
    durationMs: 0,
    hadAuth: upstream.apiKey.trim() !== '',
    apiUrlFull: upstream.apiUrlFull,
  })
}

async function readJsonResponse(response: Response, url: string, phase: 'music-submit' | 'music-poll', upstream: MusicUpstreamConfig, request: MusicGenerateRequest, method: string, requestBody?: unknown): Promise<unknown> {
  const text = await response.text()
  if (!response.ok) {
    const message = `${method} ${displayUrl(url)} 返回 HTTP ${response.status}${text === '' ? '' : `：${text.slice(0, 300)}`}`
    const error = new MusicGenError(message, `http-${response.status}`, response.status >= 500 || response.status === 429, response.status)
    recordFailure(phase, upstream, request, url, method, error, requestBody, text.slice(0, 2000))
    throw error
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    const error = new MusicGenError('上游返回的不是有效 JSON', 'invalid-json', true, response.status)
    recordFailure(phase, upstream, request, url, method, error, requestBody, text.slice(0, 2000))
    throw error
  }
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number, phase: 'music-submit' | 'music-poll', upstream: MusicUpstreamConfig, request: MusicGenerateRequest, method: string, requestBody?: unknown): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  const outer = init.signal
  const onOuterAbort = (): void => { controller.abort() }
  if (outer?.aborted === true) controller.abort()
  else outer?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    return await readJsonResponse(response, url, phase, upstream, request, method, requestBody)
  } catch (error) {
    if (error instanceof MusicGenError) throw error
    if (outer?.aborted === true) throw new MusicGenError('已取消', 'cancelled')
    const timeout = controller.signal.aborted
    throw new MusicGenError(timeout ? '请求上游超时' : (error instanceof Error ? error.message : String(error)), timeout ? 'timeout' : 'network', true)
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onOuterAbort)
  }
}

function taskIdOf(value: unknown): string {
  if (value === null || typeof value !== 'object') return ''
  const row = value as Record<string, unknown>
  const direct = row.id ?? row.task_id ?? row.taskId
  if (typeof direct === 'string') return direct
  const data = row.data
  if (data !== null && typeof data === 'object') {
    const nested = (data as Record<string, unknown>).id ?? (data as Record<string, unknown>).task_id
    if (typeof nested === 'string') return nested
  }
  return ''
}

function statusOf(value: unknown): string {
  if (value === null || typeof value !== 'object') return ''
  const row = value as Record<string, unknown>
  const status = row.status ?? (row.data !== null && typeof row.data === 'object' ? (row.data as Record<string, unknown>).status : undefined)
  return typeof status === 'string' ? status.toLowerCase() : ''
}

function metadataOf(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') return {}
  const row = value as Record<string, unknown>
  const source = row.data !== null && typeof row.data === 'object' && row.data !== undefined ? row.data as Record<string, unknown> : row
  const metadata = source.metadata
  return metadata !== null && typeof metadata === 'object' ? metadata as Record<string, unknown> : {}
}

function resultUrlOf(value: unknown): string {
  const metadata = metadataOf(value)
  for (const key of ['url', 'audio_url', 'audioUrl', 'result_url', 'resultUrl']) {
    const candidate = metadata[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>
    for (const key of ['url', 'audio_url', 'result_url']) {
      const candidate = row[key]
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
    }
  }
  return ''
}

function scoreAbcOf(value: unknown): string | undefined {
  const metadata = metadataOf(value)
  for (const key of ['score_abc', 'scoreAbc', 'abc']) {
    const candidate = metadata[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return undefined
}

function durationOf(value: unknown): number | undefined {
  const metadata = metadataOf(value)
  for (const key of ['duration', 'audio_duration', 'audioDuration']) {
    const candidate = metadata[key]
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
    if (typeof candidate === 'string' && candidate.trim() !== '' && Number.isFinite(Number(candidate))) return Number(candidate)
  }
  return undefined
}

/** ACE-Music-Flash answers with a 48 kHz stereo WAV and no duration metadata.
 *  Read the standard RIFF chunks so the result row can still show its real
 *  length (and not the requested target, which the engine treats as a hint). */
function wavDurationOf(bytes: Buffer): number | undefined {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return undefined
  let offset = 12
  let byteRate = 0
  let dataBytes = 0
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    if (id === 'fmt ' && size >= 16 && offset + 24 <= bytes.length) byteRate = bytes.readUInt32LE(offset + 16)
    if (id === 'data') dataBytes = Math.min(size, Math.max(0, bytes.length - offset - 8))
    const next = offset + 8 + size + (size % 2)
    if (next <= offset) break
    offset = next
  }
  if (byteRate <= 0 || dataBytes <= 0) return undefined
  const duration = dataBytes / byteRate
  return Number.isFinite(duration) && duration > 0 ? duration : undefined
}

function resolveResultUrl(apiUrl: string, value: string): string {
  if (/^https?:\/\//i.test(value)) return value
  try {
    const base = new URL(apiUrl)
    return new URL(value, `${base.origin}/`).toString()
  } catch {
    return value
  }
}

function audioMime(contentType: string | null, sourceUrl: string): string {
  const clean = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (clean.startsWith('audio/')) return clean
  const lower = sourceUrl.toLowerCase().split('?')[0] ?? ''
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.flac')) return 'audio/flac'
  if (lower.endsWith('.ogg')) return 'audio/ogg'
  return 'audio/mpeg'
}


function privateIp(value: string): boolean {
  const ip = value.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const kind = isIP(ip)
  if (kind === 4) {
    const parts = ip.split('.').map(Number)
    const [a, b] = parts
    return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 0
  }
  if (kind === 6) return ip === '::1' || ip === '::' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')
  return false
}

async function privateHost(hostname: string): Promise<boolean> {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || privateIp(host)) return true
  if (isIP(host) !== 0) return false
  try {
    const rows = await lookup(host, { all: true, verbatim: true })
    return rows.some(row => privateIp(row.address))
  } catch {
    return false
  }
}

async function assertDownloadDestination(sourceUrl: string, upstream: MusicUpstreamConfig): Promise<void> {
  const source = new URL(sourceUrl)
  if (source.protocol !== 'https:' && source.protocol !== 'http:') throw new MusicGenError('音频地址协议不安全', 'unsafe-result-url')
  const apiPrivate = await privateHost(new URL(upstream.apiUrl).hostname)
  if (!apiPrivate && await privateHost(source.hostname)) throw new MusicGenError('音频地址指向私有网络', 'unsafe-result-url')
}

/**
 * Whether the first bytes look like a text document rather than audio.
 *
 * Deliberately a deny-list of the shapes a misrouted gateway answers with
 * (`<!doctype`, `<html`, an XML error, a JSON body) instead of an audio signature
 * allow-list: a container this file has never heard of must still be storable.
 * No audio container starts with `<` or `{`, so the false-positive risk is nil.
 */
function looksLikeDocument(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 64).toString('utf8').trimStart().toLowerCase()
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head')
    || head.startsWith('<?xml') || head.startsWith('{') || head.startsWith('[')
}

async function fetchAudioResponse(sourceUrl: string, upstream: MusicUpstreamConfig, signal: AbortSignal): Promise<Response> {
  const api = new URL(upstream.apiUrl)
  let current = sourceUrl
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    await assertDownloadDestination(current, upstream)
    const source = new URL(current)
    const headers: Record<string, string> = {}
    if (source.origin === api.origin && upstream.apiKey.trim() !== '') headers.authorization = `Bearer ${upstream.apiKey}`
    const response = await fetch(current, { headers, signal, redirect: 'manual' })
    if (response.status < 300 || response.status >= 400) return response
    const location = response.headers.get('location')
    if (location === null) return response
    current = new URL(location, current).toString()
  }
  throw new MusicGenError('音频下载重定向过多', 'unsafe-result-url')
}

async function readCappedAudio(response: Response): Promise<Buffer> {
  const length = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(length) && length > MAX_MUSIC_BYTES) throw new MusicGenError('音频超过宿主大小上限', 'too-large')
  if (response.body === null) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value !== undefined) {
      total += value.byteLength
      if (total > MAX_MUSIC_BYTES) {
        await reader.cancel().catch(() => {})
        throw new MusicGenError('音频超过宿主大小上限', 'too-large')
      }
      chunks.push(Buffer.from(value))
    }
  }
  return Buffer.concat(chunks)
}

async function downloadAudio(sourceUrl: string, upstream: MusicUpstreamConfig, request: MusicGenerateRequest, signal: AbortSignal): Promise<{ bytes: Buffer; mime: string; sourceUrl: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, 120_000)
  const onAbort = (): void => { controller.abort() }
  if (signal.aborted) controller.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetchAudioResponse(sourceUrl, upstream, controller.signal)
    if (!response.ok) throw new MusicGenError(`下载音频失败（HTTP ${response.status}）`, `http-${response.status}`, response.status >= 500, response.status)
    const bytes = await readCappedAudio(response)
    // A wrong API base (or a login/portal page) answers 200 with HTML, and a
    // gateway error sometimes answers 200 with a JSON body. Storing either as an
    // .mp3 spends the user's money on a file no player can open: the panel shows a
    // player that plays silence, and the mix later fails with "cannot read the
    // score's duration" — two steps away from the real cause. The video path
    // already refuses an HTML body by name; audio is where a paid render is at
    // stake, so it gets the same courtesy.
    if (looksLikeDocument(bytes)) {
      throw new MusicGenError('下载到的不是音频文件（像是网关返回的网页或错误信息）：请检查 API 地址', 'not-audio')
    }
    return { bytes, mime: audioMime(response.headers.get('content-type'), sourceUrl), sourceUrl }
  } catch (error) {
    if (error instanceof MusicGenError) {
      recordFailure('music-download', upstream, request, sourceUrl, 'GET', error)
      throw error
    }
    const failure = new MusicGenError(signal.aborted ? '已取消' : '下载音频超时或网络失败', signal.aborted ? 'cancelled' : 'download-failed', true)
    recordFailure('music-download', upstream, request, sourceUrl, 'GET', failure)
    throw failure
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Render one music request. `request.upstream` must already contain the model
 * chosen by the routing layer; the engine never re-routes or falls back.
 */
export async function generateMusic(upstream: MusicUpstreamConfig, request: MusicGenerateRequest, signal: AbortSignal): Promise<MusicEngineOutput> {
  if (upstream.apiUrl.trim() === '') throw new MusicGenError('音乐渠道缺少 API 地址', 'config')
  const decision: MusicRouteDecision = executionMusicDecision(request)
  const submitUrl = joinUrl(upstream.apiUrl, '/videos')
  let remoteTaskId = request.resume?.taskId ?? ''
  const submittedAt = request.resume?.submittedAt ?? Date.now()

  if (remoteTaskId === '') {
    const body = musicTaskBody({ ...request, upstream: decision.model }, decision)
    const payload = await fetchJson(submitUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...upstream.apiKey.trim() === '' ? {} : { authorization: `Bearer ${upstream.apiKey}` },
      },
      body: JSON.stringify(body),
      signal,
    }, 60_000, 'music-submit', upstream, { ...request, upstream: decision.model }, 'POST', body)
    remoteTaskId = taskIdOf(payload)
    if (remoteTaskId === '') throw new MusicGenError('上游已接受请求，但没有返回任务 ID', 'missing-task-id', true)
    emitMusicSubmitted({ signal, upstream, request: { ...request, upstream: decision.model }, taskId: remoteTaskId, submittedAt: Date.now() })
  }

  const pollUrl = joinUrl(upstream.apiUrl, `/videos/${encodeURIComponent(remoteTaskId)}`)
  const deadline = submittedAt + POLL_TIMEOUT_MS
  let lastStatus = ''
  for (;;) {
    if (signal.aborted) throw new MusicGenError('已取消', 'cancelled')
    let payload: unknown
    try {
      payload = await fetchJson(pollUrl, {
        method: 'GET',
        headers: upstream.apiKey.trim() === '' ? {} : { authorization: `Bearer ${upstream.apiKey}` },
        signal,
      }, 30_000, 'music-poll', upstream, { ...request, upstream: decision.model }, 'GET')
    } catch (error) {
      if (error instanceof MusicGenError && error.retryable && Date.now() <= deadline) {
        await sleep(POLL_INTERVAL_MS, signal)
        continue
      }
      throw error
    }
    const status = statusOf(payload)
    if (status !== '') lastStatus = status
    if (['succeeded', 'success', 'completed', 'done'].includes(status)) {
      const sourceUrl = resultUrlOf(payload)
      if (sourceUrl === '') throw new MusicGenError('任务已完成，但响应里没有音频地址', 'missing-result-url')
      const absolute = resolveResultUrl(upstream.apiUrl, sourceUrl)
      const audio = await downloadAudio(absolute, upstream, { ...request, upstream: decision.model }, signal)
      const durationSeconds = durationOf(payload) ?? wavDurationOf(audio.bytes)
      return {
        audios: [{ ...audio, ...durationSeconds === undefined ? {} : { duration: durationSeconds } }],
        ...scoreAbcOf(payload) === undefined ? {} : { scoreAbc: scoreAbcOf(payload) },
        remoteTaskId,
        ...durationSeconds === undefined ? {} : { durationSeconds },
      }
    }
    if (['failed', 'failure', 'error', 'cancelled', 'canceled'].includes(status)) {
      const metadata = metadataOf(payload)
      const reason = typeof metadata.error === 'string' ? metadata.error : typeof metadata.message === 'string' ? metadata.message : ''
      throw new MusicGenError(reason === '' ? '音乐任务失败' : `音乐任务失败：${reason}`, 'upstream-failed')
    }
    if (Date.now() > deadline) throw new MusicGenError(`音乐任务超时（最后状态：${lastStatus || '未知'}）`, 'poll-timeout', true)
    await sleep(POLL_INTERVAL_MS, signal)
  }
}

/**
 * Ask the gateway to cancel one remote task. The gateway only accepts this for
 * queued tasks; anything already running is honestly reported as unsupported.
 */
export async function cancelRemoteMusic(upstream: MusicUpstreamConfig, taskId: string): Promise<'stopped' | 'unsupported' | 'unconfirmed'> {
  if (upstream.apiUrl.trim() === '' || upstream.apiKey.trim() === '') return 'unsupported'
  try {
    const response = await fetch(joinUrl(upstream.apiUrl, `/videos/${encodeURIComponent(taskId)}`), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${upstream.apiKey}` },
    })
    if (response.ok) return 'stopped'
    if (response.status === 404 || response.status === 409) return 'unsupported'
    return 'unconfirmed'
  } catch {
    return 'unconfirmed'
  }
}
