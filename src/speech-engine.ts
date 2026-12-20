/**
 * Offline speech generation engine for the MaaS `/v1/audio/speech` endpoint.
 *
 * One request is one paid, synchronous POST. There is no task id to resume:
 * once bytes are sent, a network failure leaves the outcome unknown, which the
 * queue surfaces as possibly-charged instead of auto-submitting again.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { SpeechGenerateRequest, SpeechModel } from './protocol.ts'
import { recordDiagnostic, networkErrorFields } from './diagnostics-store.ts'
import { measureVolume, probeAudioDuration, speechCollapsed, voiceTempDir } from './voice-media.ts'
import { shapeSpeechChunk } from './speech-text.ts'
import { SPEECH_MODEL_FAMILY, type SpeechCatalogEntry } from './speech-model-catalog.ts'

export interface SpeechUpstreamConfig {
  apiUrl: string
  apiKey: string
  channelName?: string
}

export class SpeechGenError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly status?: number
  /** True after the paid POST was sent but its outcome could not be learned. */
  readonly unknownOutcome: boolean
  constructor(message: string, code: string, options: { retryable?: boolean; status?: number; unknownOutcome?: boolean } = {}) {
    super(message)
    this.name = 'SpeechGenError'
    this.code = code
    this.retryable = options.retryable === true
    this.unknownOutcome = options.unknownOutcome === true
    if (options.status !== undefined) this.status = options.status
  }
}

function joinUrl(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`
}

function displayUrl(value: string): string {
  try {
    const url = new URL(value)
    return `${url.origin}${url.pathname}`
  } catch { return value }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function recordSpeechFailure(phase: 'speech-submit' | 'speech-models', upstream: SpeechUpstreamConfig, model: string, url: string, error: unknown, requestBody?: unknown, responseBody?: string): void {
  const failure = error instanceof SpeechGenError ? error : new SpeechGenError(error instanceof Error ? error.message : String(error), 'network')
  const network = networkErrorFields(error)
  recordDiagnostic({
    phase,
    channel: upstream.channelName?.trim() || '默认渠道',
    model,
    mode: 'speech',
    url: displayUrl(url),
    method: phase === 'speech-models' ? 'GET' : 'POST',
    status: failure.status,
    errorCode: network.errorCode,
    failureCode: failure.code,
    message: failure.message,
    requestExcerpt: requestBody === undefined ? undefined : JSON.stringify(requestBody),
    bodyExcerpt: responseBody,
    requestBytes: requestBody === undefined ? undefined : byteLength(JSON.stringify(requestBody)),
    durationMs: 0,
    hadAuth: upstream.apiKey.trim() !== '',
  })
}

/** Exact JSON body sent for one chunk. Exported so the smoke suite pins family differences. */
export function speechRequestBody(input: {
  model: SpeechModel
  text: string
  seed?: number
  instructions?: string
  refAudio?: string
  refText?: string
}): Record<string, unknown> {
  const family = SPEECH_MODEL_FAMILY[input.model]
  const shaped = shapeSpeechChunk(input.text, family, input.instructions)
  const body: Record<string, unknown> = {
    model: input.model,
    input: shaped.input,
    response_format: 'wav',
  }
  if (input.seed !== undefined) body.seed = input.seed
  if (input.refAudio !== undefined && input.refText !== undefined) {
    body.ref_audio = input.refAudio
    body.ref_text = input.refText
  }
  if (family === 'breeze') {
    if (shaped.instructions !== undefined) body.instructions = shaped.instructions
    body.extra_params = { guidance_scale: input.refAudio === undefined ? 4 : 3 }
  }
  return body
}

function gatewayMessage(text: string, fallback: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown }
    const nested = parsed.error?.message
    if (typeof nested === 'string' && nested.trim() !== '') return nested
    if (typeof parsed.message === 'string' && parsed.message.trim() !== '') return parsed.message
  } catch { /* not JSON */ }
  return text.trim() === '' ? fallback : text.trim().slice(0, 300)
}

function makeAbort(outer: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cancel: () => void; timedOut: () => boolean } {
  const controller = new AbortController()
  let timeout = false
  const timer = setTimeout(() => { timeout = true; controller.abort() }, timeoutMs)
  const onOuter = (): void => { controller.abort() }
  if (outer?.aborted === true) controller.abort()
  else outer?.addEventListener('abort', onOuter, { once: true })
  return {
    signal: controller.signal,
    timedOut: () => timeout,
    cancel: () => {
      clearTimeout(timer)
      outer?.removeEventListener('abort', onOuter)
    },
  }
}

export interface SpeechEngineOutput {
  bytes: Buffer
  mime: string
  duration?: number
  meanVolumeDb?: number
  attempts: number
  seed?: number
  /** True when the final attempt still measures silent or truncated for its text. */
  suspectedCollapse?: boolean
}

async function postSpeechOnce(upstream: SpeechUpstreamConfig, body: Record<string, unknown>, signal: AbortSignal | undefined): Promise<{ bytes: Buffer; mime: string }> {
  const url = joinUrl(upstream.apiUrl, '/audio/speech')
  const abort = makeAbort(signal, 5 * 60_000)
  // The request is considered potentially sent as soon as fetch is invoked:
  // fetch cannot tell us whether bytes reached the gateway before a failure.
  let sent = true
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...upstream.apiKey.trim() === '' ? {} : { authorization: `Bearer ${upstream.apiKey}` },
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    })
    sent = true
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!response.ok) {
      const text = bytes.toString('utf8')
      const error = new SpeechGenError(gatewayMessage(text, `HTTP ${response.status}`), `http-${response.status}`, { retryable: response.status >= 500 || response.status === 429, status: response.status })
      recordSpeechFailure('speech-submit', upstream, String(body.model ?? ''), url, error, body, text.slice(0, 2000))
      throw error
    }
    // Same lesson as the music download path: a 200 is not audio merely because
    // the gateway says so. Paid bytes that are JSON/HTML must never become a
    // silent player in history.
    if (!contentType.startsWith('audio/')) {
      const text = bytes.subarray(0, 2000).toString('utf8')
      const error = new SpeechGenError(`网关返回 200，但内容不是音频（content-type: ${contentType || 'missing'}）`, 'not-audio')
      recordSpeechFailure('speech-submit', upstream, String(body.model ?? ''), url, error, body, text)
      throw error
    }
    if (bytes.byteLength < 100) throw new SpeechGenError('网关返回的音频过短，无法使用', 'empty-audio')
    return { bytes, mime: contentType }
  } catch (error) {
    if (error instanceof SpeechGenError) throw error
    if (signal?.aborted === true) throw new SpeechGenError('已取消', 'cancelled')
    const timeout = abort.timedOut()
    // If the POST had already been dispatched there is no safe retry: the
    // gateway may have synthesized and charged it. The queue shows that state
    // explicitly instead of hiding it behind a generic network failure.
    throw new SpeechGenError(
      timeout ? '语音合成请求超过 5 分钟未完成；结果未知，请先查看历史，以免重复生成' : (error instanceof Error ? error.message : String(error)),
      timeout ? 'timeout-unknown' : 'network-unknown',
      { retryable: false, unknownOutcome: sent || timeout },
    )
  } finally {
    abort.cancel()
  }
}

/**
 * Synthesize one already-chunked input. The collapse guard is on by default:
 * silent/truncated output is retried exactly once with seed+1, never more.
 */
export async function synthesizeSpeech(
  upstream: SpeechUpstreamConfig,
  request: Pick<SpeechGenerateRequest, 'model' | 'text' | 'instructions' | 'seed' | 'collapseGuard'>,
  options: { refAudio?: string; refText?: string; signal?: AbortSignal } = {},
): Promise<SpeechEngineOutput> {
  const baseSeed = request.seed
  const attempts: Array<{ seed?: number; bytes: Buffer; mime: string }> = []
  const maxAttempts = request.collapseGuard === false ? 1 : 2
  const dir = await voiceTempDir()
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const seed = baseSeed === undefined ? undefined : baseSeed + attempt
      const body = speechRequestBody({
        model: request.model,
        text: request.text,
        ...seed === undefined ? {} : { seed },
        ...request.instructions === undefined ? {} : { instructions: request.instructions },
        ...options.refAudio === undefined ? {} : { refAudio: options.refAudio },
        ...options.refText === undefined ? {} : { refText: options.refText },
      })
      const output = await postSpeechOnce(upstream, body, options.signal)
      attempts.push({ ...seed === undefined ? {} : { seed }, ...output })
      if (request.collapseGuard === false || attempt === maxAttempts - 1) {
        const file = path.join(dir, `take-${attempt}.wav`)
        await fs.writeFile(file, output.bytes)
        const [volume, duration] = await Promise.all([
          measureVolume(file).catch((): { meanVolumeDb?: number } => ({})),
          probeAudioDuration(file).catch(() => undefined),
        ])
        // The retry budget is exhausted (or the guard is off). The audio is
        // still returned — deleting paid output would hide it from the user —
        // but a collapse measurement is carried as an explicit flag so the
        // take list can warn instead of presenting it as a clean take.
        const collapsed = speechCollapsed(volume, duration, request.text)
        return {
          bytes: output.bytes,
          mime: output.mime,
          ...duration === undefined ? {} : { duration },
          ...volume.meanVolumeDb === undefined ? {} : { meanVolumeDb: volume.meanVolumeDb },
          attempts: attempt + 1,
          ...seed === undefined ? {} : { seed },
          ...collapsed ? { suspectedCollapse: true } : {},
        }
      }
      const file = path.join(dir, `probe-${attempt}.wav`)
      await fs.writeFile(file, output.bytes)
      const [volume, duration] = await Promise.all([
        measureVolume(file).catch((): { meanVolumeDb?: number } => ({})),
        probeAudioDuration(file).catch(() => undefined),
      ])
      if (!speechCollapsed(volume, duration, request.text)) {
        return {
          bytes: output.bytes,
          mime: output.mime,
          ...duration === undefined ? {} : { duration },
          ...volume.meanVolumeDb === undefined ? {} : { meanVolumeDb: volume.meanVolumeDb },
          attempts: attempt + 1,
          ...seed === undefined ? {} : { seed },
        }
      }
    }
    // Unreachable by construction, but keeps the failure honest if maxAttempts changes.
    throw new SpeechGenError('语音合成没有完成', 'not-run')
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}


/** Fetch `/v1/ov/capabilities` speech rows with the same credential used for synthesis. */
export async function listSpeechGatewayCapabilities(upstream: SpeechUpstreamConfig, signal?: AbortSignal): Promise<SpeechCatalogEntry[]> {
  const url = joinUrl(upstream.apiUrl, '/ov/capabilities')
  const abort = makeAbort(signal, 30_000)
  try {
    const response = await fetch(url, {
      headers: upstream.apiKey.trim() === '' ? {} : { authorization: `Bearer ${upstream.apiKey}` },
      signal: abort.signal,
    })
    const text = await response.text()
    if (!response.ok) throw new SpeechGenError(gatewayMessage(text, `HTTP ${response.status}`), `http-${response.status}`, { status: response.status })
    const parsed = JSON.parse(text) as { capabilities?: unknown }
    const rows = Array.isArray(parsed.capabilities) ? parsed.capabilities : []
    return rows.flatMap(row => {
      if (row === null || typeof row !== 'object') return []
      const value = row as { model?: unknown; operation?: unknown }
      return typeof value.model === 'string'
        ? [{ model: value.model, ...typeof value.operation === 'string' ? { operation: value.operation } : {} }]
        : []
    })
  } catch (error) {
    if (error instanceof SpeechGenError) throw error
    throw new SpeechGenError(error instanceof Error ? error.message : String(error), 'network')
  } finally {
    abort.cancel()
  }
}

/** Fetch `/v1/models` ids with the same credential used for synthesis. */
export async function listSpeechGatewayModels(upstream: SpeechUpstreamConfig, signal?: AbortSignal): Promise<string[]> {
  const url = joinUrl(upstream.apiUrl, '/models')
  const abort = makeAbort(signal, 30_000)
  try {
    const response = await fetch(url, {
      headers: upstream.apiKey.trim() === '' ? {} : { authorization: `Bearer ${upstream.apiKey}` },
      signal: abort.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      const error = new SpeechGenError(gatewayMessage(text, `HTTP ${response.status}`), `http-${response.status}`, { status: response.status })
      recordSpeechFailure('speech-models', upstream, '', url, error, undefined, text.slice(0, 2000))
      throw error
    }
    const parsed = JSON.parse(text) as { data?: unknown }
    const rows = Array.isArray(parsed.data) ? parsed.data : []
    return rows.flatMap(row => row !== null && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string' ? [(row as { id: string }).id] : [])
  } catch (error) {
    if (error instanceof SpeechGenError) throw error
    throw new SpeechGenError(error instanceof Error ? error.message : String(error), 'network')
  } finally {
    abort.cancel()
  }
}
