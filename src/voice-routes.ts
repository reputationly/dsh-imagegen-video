/**
 * Voice workbench route family (`/api/dsh-imagegen/voice/*`).
 *
 * Kept out of `routes.ts` because the family is large and has its own stores;
 * the security envelope intentionally matches the rest of the plugin exactly.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ImageGenerationRuntime } from './generation-runtime.ts'
import type { CanvasBackend } from './routes.ts'
import type { ClipBgmMixer } from './clip-bgm.ts'
import { aspectRatioOf, bgmDurationPlan, ClipBgmError, createClipBgmMixer } from './clip-bgm.ts'
import { publishVideoBytes } from './clip-compose.ts'
import { MUSIC_API, VOICE_API, type MusicVideoTarget, type SpeechGenerateRequest, type SpeechModel, type VoiceDramaLine, type VoiceDramaManifest, type VoiceDramaProject, type VoicePreset } from './protocol.ts'
import { chunkSpeechText } from './speech-text.ts'
import { estimateSpeechPrice, SPEECH_MODEL_FAMILY, speechModelInfos, validateSpeechRequestShape } from './speech-model-catalog.ts'
import { appendSpeechHistory, clearSpeechHistory, createVoice, listSpeechHistory, listVoiceProjects, listVoices, readProjectAutoVoice, readSpeechFile, readVoiceAudio, reanchorProjectAutoVoice, removeSpeechHistory, removeVoice, removeVoiceProject, saveVoiceProject, updateVoice } from './voice-store.ts'
import { listMusicHistory, readMusicFile } from './music-store.ts'
import { mixVoiceWithMusic, probeAudioDuration, renderDramaMix, voiceTempDir } from './voice-media.ts'
import { computeDramaTimeline, dramaRoleFileName } from './voice-drama.ts'
import { dramaSrt, shapeSpeechChunk } from './speech-text.ts'
import { writeZipBuffer } from './zip.ts'

const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024

interface VoiceRoutesDeps {
  runtime?: ImageGenerationRuntime
  bindHost?: string
  canvas?: CanvasBackend
  bgm?: ClipBgmMixer
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.byteLength
    if (size > maxBytes) return undefined
    chunks.push(bytes)
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch { return undefined }
}

function authorityNameOf(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('[')) return trimmed.split(']')[0] + ']'
  return trimmed.split(':')[0]
}

function isLoopbackRequest(request: IncomingMessage, bindHost?: string): boolean {
  const host = request.headers.host
  if (typeof host !== 'string') return false
  let hostUrl: URL
  try { hostUrl = new URL(`http://${host}`) } catch { return false }
  const remote = request.socket.remoteAddress
  const fromLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  const bindName = bindHost === undefined ? undefined : authorityNameOf(bindHost)
  const namesListener = bindName !== undefined && bindName !== '0.0.0.0' && bindName !== '[::]' && hostUrl.hostname === bindName
  if (!fromLoopback && !namesListener) return false
  if (!namesListener && hostUrl.hostname !== '127.0.0.1' && hostUrl.hostname !== 'localhost' && hostUrl.hostname !== '[::1]') return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try { return new URL(origin).host === hostUrl.host } catch { return false }
}

function guard(req: IncomingMessage, res: ServerResponse, method: 'GET' | 'POST', bindHost?: string): boolean {
  if (req.method !== method || !isLoopbackRequest(req, bindHost)) {
    writeJson(res, 403, { ok: false, code: 'forbidden', message: 'forbidden' })
    return false
  }
  return true
}

function fileFromUrl(rawUrl: string | undefined, basePath: string): string | undefined {
  if (rawUrl === undefined) return undefined
  let pathname: string
  try { pathname = new URL(rawUrl, 'http://localhost').pathname } catch { return undefined }
  if (!pathname.startsWith(`${basePath}/`)) return undefined
  try { return decodeURIComponent(pathname.slice(basePath.length + 1)) } catch { return undefined }
}

async function serveFile(req: IncomingMessage, res: ServerResponse, file: { path: string; size: number; mime: string }): Promise<void> {
  const statSize = file.size
  const range = typeof req.headers.range === 'string' ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range) : null
  if (range !== null) {
    const start = Number(range[1])
    const end = range[2] === '' ? statSize - 1 : Math.min(statSize - 1, Number(range[2]))
    if (!Number.isSafeInteger(start) || start < 0 || start >= statSize || end < start) {
      res.writeHead(416, { 'content-range': `bytes */${statSize}` })
      res.end()
      return
    }
    res.writeHead(206, {
      'content-type': file.mime,
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${statSize}`,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    })
    res.end((await fs.readFile(file.path)).subarray(start, end + 1))
    return
  }
  res.writeHead(200, { 'content-type': file.mime, 'content-length': statSize, 'accept-ranges': 'bytes', 'cache-control': 'no-store' })
  res.end(await fs.readFile(file.path))
}

function parseModel(value: unknown): SpeechModel | undefined {
  return value === 'tts2' || value === 'tts3' ? value : undefined
}

function parseSpeechRequest(body: Record<string, unknown> | undefined): SpeechGenerateRequest | undefined {
  const model = parseModel(body?.model)
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (model === undefined || text === '') return undefined
  const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const post = body?.post !== null && typeof body?.post === 'object' && !Array.isArray(body?.post) ? body.post as Record<string, unknown> : undefined
  return {
    purpose: body?.purpose === 'design' || body?.purpose === 'clone-test' || body?.purpose === 'drama-line' ? body.purpose : 'speak',
    model,
    text,
    ...typeof body?.voiceId === 'string' && body.voiceId.trim() !== '' ? { voiceId: body.voiceId.trim() } : {},
    ...typeof body?.instructions === 'string' && body.instructions.trim() !== '' ? { instructions: body.instructions.trim() } : {},
    ...number(body?.candidates) === undefined ? {} : { candidates: number(body?.candidates) },
    ...number(body?.seed) === undefined ? {} : { seed: Math.floor(number(body?.seed)!) },
    ...typeof body?.channelId === 'string' && body.channelId.trim() !== '' ? { channelId: body.channelId.trim() } : {},
    ...post === undefined ? {} : { post: {
      ...number(post.speed) === undefined ? {} : { speed: Math.min(2, Math.max(0.5, number(post.speed)!)) },
      ...number(post.gainDb) === undefined ? {} : { gainDb: Math.min(24, Math.max(-24, number(post.gainDb)!)) },
      ...number(post.pitchSemitones) === undefined ? {} : { pitchSemitones: Math.min(12, Math.max(-12, number(post.pitchSemitones)!)) },
    } },
    ...number(body?.sentenceGapMs) === undefined ? {} : { sentenceGapMs: number(body?.sentenceGapMs) },
    ...number(body?.paragraphGapMs) === undefined ? {} : { paragraphGapMs: number(body?.paragraphGapMs) },
    ...body?.collapseGuard === false ? { collapseGuard: false } : {},
    ...typeof body?.projectId === 'string' && body.projectId.trim() !== '' ? { projectId: body.projectId.trim() } : {},
    ...typeof body?.lineId === 'string' && body.lineId.trim() !== '' ? { lineId: body.lineId.trim() } : {},
    ...typeof body?.role === 'string' && body.role.trim() !== '' ? { role: body.role.trim() } : {},
  }
}

function parseTags(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string').map(tag => tag.trim()).filter(tag => tag !== '').slice(0, 12) : []
}

function parsePresets(value: unknown): VoicePreset[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (item === null || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.direction !== 'string') return []
    return [{
      id: row.id,
      name: row.name.slice(0, 80),
      direction: row.direction.slice(0, 500),
      ...typeof row.guidance === 'number' && Number.isFinite(row.guidance) ? { guidance: row.guidance } : {},
      ...parseModel(row.model) === undefined ? {} : { model: parseModel(row.model) },
    }]
  }).slice(0, 30)
}

function parseDramaLines(value: unknown): VoiceDramaLine[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (item === null || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || typeof row.role !== 'string' || typeof row.text !== 'string' || row.text.trim() === '') return []
    const number = (input: unknown): number | undefined => typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : undefined
    return [{
      id: row.id.slice(0, 100),
      role: row.role.slice(0, 24) || '旁白',
      text: row.text.slice(0, 4000),
      ...typeof row.direction === 'string' && row.direction.trim() !== '' ? { direction: row.direction.slice(0, 200) } : {},
      ...row.paragraphAfter === true ? { paragraphAfter: true } : {},
      ...number(row.start) === undefined ? {} : { start: number(row.start) },
      ...number(row.end) === undefined ? {} : { end: number(row.end) },
      ...typeof row.voiceId === 'string' && row.voiceId !== '' ? { voiceId: row.voiceId } : {},
      ...typeof row.presetId === 'string' && row.presetId !== '' ? { presetId: row.presetId } : {},
      ...parseModel(row.model) === undefined ? {} : { model: parseModel(row.model) },
      ...typeof row.takeId === 'string' && row.takeId !== '' ? { takeId: row.takeId } : {},
      ...row.locked === true ? { locked: true } : {},
    }]
  }).slice(0, 500)
}

function parseVideoTarget(value: unknown): MusicVideoTarget | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const row = value as Record<string, unknown>
  const url = typeof row.url === 'string' ? row.url.trim() : ''
  if (url === '' || url.length > 2000) return undefined
  return {
    url,
    ...typeof row.mime === 'string' ? { mime: row.mime.slice(0, 80) } : {},
    ...typeof row.durationSeconds === 'number' && Number.isFinite(row.durationSeconds) ? { durationSeconds: row.durationSeconds } : {},
    ...typeof row.title === 'string' ? { title: row.title.slice(0, 160) } : {},
    ...typeof row.nodeId === 'string' ? { nodeId: row.nodeId.slice(0, 120) } : {},
    ...typeof row.canvasId === 'string' ? { canvasId: row.canvasId.slice(0, 120) } : {},
  }
}

/** Locate one audition take. `takeId` is `<history-entry-id>:<candidate>`, with bare entry id meaning candidate 1. */
async function resolveTake(takeId: string): Promise<{ file: { path: string; size: number; mime: string }; entryId: string; candidate: number; duration?: number } | undefined> {
  const [entryId, rawCandidate] = takeId.split(':')
  const candidate = rawCandidate === undefined ? 1 : Number(rawCandidate)
  const entry = (await listSpeechHistory()).find(row => row.id === entryId)
  const audio = entry?.audios.find(row => row.candidate === candidate)
  const file = audio === undefined ? undefined : fileFromUrl(audio.url, VOICE_API.file)
  const found = file === undefined ? undefined : await readSpeechFile(file)
  return found === undefined || audio === undefined || entry === undefined
    ? undefined
    : { file: found, entryId, candidate, ...audio.duration === undefined ? {} : { duration: audio.duration } }
}

async function prepareDramaRender(lines: VoiceDramaProject['lines']): Promise<{
  resolved: Map<string, { file: { path: string; size: number; mime: string }; duration: number }>
  timeline: ReturnType<typeof computeDramaTimeline>
}> {
  const resolved = new Map<string, { file: { path: string; size: number; mime: string }; duration: number }>()
  const durations = new Map<string, number>()
  for (const line of lines) {
    if (line.takeId === undefined) continue
    const take = await resolveTake(line.takeId)
    if (take === undefined) continue
    const duration = take.duration ?? await probeAudioDuration(take.file.path) ?? 0
    if (duration <= 0) continue
    resolved.set(line.id, { file: take.file, duration })
    durations.set(line.id, duration)
  }
  return { resolved, timeline: computeDramaTimeline(lines, durations) }
}

export function makeVoiceRoutes(deps: VoiceRoutesDeps): WebRoute[] {
  const bgm = deps.bgm ?? createClipBgmMixer()
  const canvas = deps.canvas
  const json = (res: ServerResponse, body: unknown): void => writeJson(res, 200, body)
  return [
    {
      kind: 'exact', path: VOICE_API.models,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const runtime = deps.runtime
        if (runtime === undefined) { json(res, { ok: false, code: 'voice-unavailable', message: '当前宿主未挂载生成运行时' }); return }
        try {
          const models = await runtime.speechModels(typeof body?.channelId === 'string' ? body.channelId : undefined, body?.refresh === true)
          json(res, { ok: true, models })
        } catch (error) { json(res, { ok: false, code: 'voice-models-failed', message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact', path: VOICE_API.estimate,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const request = parseSpeechRequest(body)
        if (request === undefined) { json(res, { ok: false, code: 'bad-request', message: '缺少模型或文本' }); return }
        const invalid = validateSpeechRequestShape(request)
        if (invalid !== undefined) { json(res, { ok: false, code: 'invalid-request', message: invalid }); return }
        const chunks = chunkSpeechText(request.text, SPEECH_MODEL_FAMILY[request.model])
        const candidates = Math.max(1, Math.min(4, Math.round(request.candidates ?? 3)))
        json(res, {
          ok: true,
          estimate: {
            chunks: chunks.length,
            candidates,
            priceCny: estimateSpeechPrice(request.model, chunks.length, candidates),
            maxChars: SPEECH_MODEL_FAMILY[request.model] === 'drama' ? 60 : 300,
          },
        })
      },
    },
    {
      kind: 'exact', path: VOICE_API.submit,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const request = parseSpeechRequest(body)
        if (request === undefined) { json(res, { ok: false, code: 'bad-request', message: '缺少模型或文本' }); return }
        const invalid = validateSpeechRequestShape(request)
        if (invalid !== undefined) { json(res, { ok: false, code: 'invalid-request', message: invalid }); return }
        const runtime = deps.runtime
        if (runtime === undefined) { json(res, { ok: false, code: 'voice-unavailable', message: '当前宿主未挂载生成运行时' }); return }
        try {
          const models = await runtime.speechModels(request.channelId)
          if (!models.some(model => model.id === request.model && model.available)) {
            json(res, { ok: false, code: 'voice-model-unavailable', message: `网关当前没有可用的 ${request.model}` })
            return
          }
        } catch {
          // Availability is a convenience check, not a second payment gate. A
          // model-list outage must not stop a model the direct endpoint may serve.
        }
        const chunks = chunkSpeechText(request.text, SPEECH_MODEL_FAMILY[request.model])
        const candidates = Math.max(1, Math.min(4, Math.round(request.candidates ?? 3)))
        const ready: SpeechGenerateRequest = { ...request, candidates, priceCny: estimateSpeechPrice(request.model, chunks.length, candidates) }
        json(res, { ok: true, task: runtime.speechQueue.submit(ready) })
      },
    },
    {
      kind: 'exact', path: VOICE_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        if (deps.runtime !== undefined) await deps.runtime.speechQueue.restorePending()
        json(res, { ok: true, tasks: deps.runtime?.speechQueue.summaries() ?? [] })
      },
    },
    {
      kind: 'exact', path: VOICE_API.get,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const task = typeof body?.id === 'string' ? deps.runtime?.speechQueue.get(body.id) : undefined
        if (task === undefined) { json(res, { ok: false, code: 'not-found', message: 'task not found' }); return }
        json(res, { ok: true, task })
      },
    },
    {
      kind: 'exact', path: VOICE_API.cancel,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const task = typeof body?.id === 'string' ? deps.runtime?.speechQueue.cancel(body.id) : undefined
        if (task === undefined) { json(res, { ok: false, code: 'not-found', message: 'task not found' }); return }
        json(res, { ok: true, task })
      },
    },
    {
      kind: 'exact', path: VOICE_API.retry,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const task = typeof body?.id === 'string' ? deps.runtime?.speechQueue.retry(body.id) : undefined
        if (task === undefined) { json(res, { ok: false, code: 'not-found', message: '结果未知的任务不会自动重新提交；如需重试请重新发起' }); return }
        json(res, { ok: true, task })
      },
    },
    {
      kind: 'exact', path: VOICE_API.historyList,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        try { json(res, { ok: true, entries: await listSpeechHistory() }) } catch (error) { json(res, { ok: false, code: 'voice-history-failed', message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact', path: VOICE_API.historyRemove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        if (typeof body?.id !== 'string') { json(res, { ok: false, code: 'bad-request', message: 'id is required' }); return }
        const entries = await removeSpeechHistory(body.id)
        if (entries === undefined) { json(res, { ok: false, code: 'not-found', message: 'entry not found' }); return }
        json(res, { ok: true, entries })
      },
    },
    {
      kind: 'exact', path: VOICE_API.historyClear,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        json(res, { ok: true, entries: await clearSpeechHistory() })
      },
    },
    {
      kind: 'prefix', path: VOICE_API.file,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET', deps.bindHost)) return
        const file = fileFromUrl(req.url, VOICE_API.file)
        const found = file === undefined ? undefined : await readSpeechFile(file)
        if (found === undefined) { writeJson(res, 404, { ok: false, code: 'not-found', message: 'not found' }); return }
        await serveFile(req, res, found)
      },
    },
    {
      kind: 'exact', path: VOICE_API.voicesList,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        json(res, { ok: true, voices: await listVoices() })
      },
    },
    {
      kind: 'exact', path: VOICE_API.voicesCreate,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const mode = body?.mode === 'take' ? 'take' : body?.mode === 'project-auto' ? 'project-auto' : 'upload'
        try {
          if (mode === 'project-auto') {
            const projectId = typeof body?.projectId === 'string' ? body.projectId : ''
            const role = typeof body?.role === 'string' ? body.role : ''
            const locked = projectId === '' || role === '' ? undefined : await readProjectAutoVoice(projectId, role)
            if (locked === undefined) { json(res, { ok: false, code: 'voice-auto-missing', message: '这个角色还没有自动锁定的参考音频' }); return }
            const voice = await createVoice({
              name: typeof body?.name === 'string' ? body.name : '未命名音色',
              tags: parseTags(body?.tags),
              source: 'take',
              refText: locked.autoVoice.refText,
              sourceFile: locked.path,
              trimStart: 0,
            })
            json(res, { ok: true, voice, voices: await listVoices() })
            return
          }
          if (mode === 'take') {
            const takeId = typeof body?.takeId === 'string' ? body.takeId : ''
            const found = await resolveTake(takeId)
            if (found === undefined) { json(res, { ok: false, code: 'voice-take-missing', message: '这条音频已不在本地，无法保存为音色' }); return }
            const voice = await createVoice({
              name: typeof body?.name === 'string' ? body.name : '未命名音色',
              tags: parseTags(body?.tags),
              source: body?.source === 'design' ? 'design' : 'take',
              refText: typeof body?.refText === 'string' ? body.refText : '',
              sourceFile: found.file.path,
              trimStart: 0,
              ...typeof body?.designInstruction === 'string' ? { designInstruction: body.designInstruction } : {},
            })
            json(res, { ok: true, voice, voices: await listVoices() })
            return
          }
          const voice = await createVoice({
            name: typeof body?.name === 'string' ? body.name : '未命名音色',
            tags: parseTags(body?.tags),
            source: 'clone',
            refText: typeof body?.refText === 'string' ? body.refText : '',
            ...typeof body?.audioDataUrl === 'string' ? { audioDataUrl: body.audioDataUrl } : {},
            ...typeof body?.trimStart === 'number' ? { trimStart: body.trimStart } : {},
            ...typeof body?.trimEnd === 'number' ? { trimEnd: body.trimEnd } : {},
          })
          json(res, { ok: true, voice, voices: await listVoices() })
        } catch (error) { json(res, { ok: false, code: 'voice-save-failed', message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact', path: VOICE_API.voicesUpdate,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        if (typeof body?.id !== 'string') { json(res, { ok: false, code: 'bad-request', message: 'id is required' }); return }
        const updated = await updateVoice(body.id, {
          ...typeof body.name === 'string' ? { name: body.name } : {},
          ...Array.isArray(body.tags) ? { tags: parseTags(body.tags) } : {},
          ...typeof body.refText === 'string' ? { refText: body.refText } : {},
          ...Array.isArray(body.presets) ? { presets: parsePresets(body.presets) } : {},
        })
        if (updated === undefined) { json(res, { ok: false, code: 'not-found', message: '内置音色只读，或音色不存在' }); return }
        json(res, { ok: true, voices: await listVoices() })
      },
    },
    {
      kind: 'exact', path: VOICE_API.voicesRemove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        if (typeof body?.id !== 'string') { json(res, { ok: false, code: 'bad-request', message: 'id is required' }); return }
        const updated = await removeVoice(body.id)
        if (updated === undefined) { json(res, { ok: false, code: 'not-found', message: '内置音色不可删除，或音色不存在' }); return }
        json(res, { ok: true, voices: await listVoices() })
      },
    },
    {
      kind: 'prefix', path: VOICE_API.voiceFile,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET', deps.bindHost)) return
        const id = fileFromUrl(req.url, VOICE_API.voiceFile)
        const found = id === undefined ? undefined : await readVoiceAudio(id)
        if (found === undefined) { writeJson(res, 404, { ok: false, code: 'not-found', message: 'not found' }); return }
        await serveFile(req, res, found)
      },
    },
    {
      kind: 'exact', path: VOICE_API.projectsList,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        json(res, { ok: true, projects: await listVoiceProjects() })
      },
    },
    {
      kind: 'exact', path: VOICE_API.projectsSave,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const id = typeof body?.id === 'string' && body.id.trim() !== '' ? body.id.trim() : crypto.randomUUID()
        const existing = (await listVoiceProjects()).find(project => project.id === id)
        const project: VoiceDramaProject = {
          id,
          name: typeof body?.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 120) : '未命名对白',
          script: typeof body?.script === 'string' ? body.script : '',
          lines: parseDramaLines(body?.lines),
          createdAt: existing?.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        }
        json(res, { ok: true, project, projects: await saveVoiceProject(project) })
      },
    },
    {
      kind: 'exact', path: VOICE_API.projectReanchor,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const projectId = typeof body?.projectId === 'string' ? body.projectId : ''
        const role = typeof body?.role === 'string' ? body.role : ''
        const takeId = typeof body?.takeId === 'string' ? body.takeId : ''
        const [entryId, candidateText] = takeId.split(':')
        const candidate = Number(candidateText)
        if (projectId === '' || role === '' || entryId === '' || !Number.isFinite(candidate)) {
          json(res, { ok: false, code: 'voice-reanchor-invalid', message: '缺少项目、角色或候选信息' })
          return
        }
        const project = (await listVoiceProjects()).find(row => row.id === projectId)
        const autoVoice = project?.autoVoices?.[role]
        if (project === undefined || autoVoice === undefined) {
          json(res, { ok: false, code: 'voice-reanchor-missing', message: '该角色还没有自动锁定的音色' })
          return
        }
        const entry = (await listSpeechHistory()).find(row => row.id === entryId)
        const audio = entry?.audios.find(row => row.candidate === candidate)
        if (entry === undefined || audio === undefined) {
          json(res, { ok: false, code: 'voice-reanchor-take-missing', message: '锁定的候选已不在本地，无法重新锚定音色' })
          return
        }
        if (audio.chunks > 1) {
          // Only the joined take is persisted; its gaps and normalisation make
          // it unusable as a clone reference, and the per-chunk files are gone.
          json(res, { ok: false, code: 'voice-reanchor-multichunk', message: '该候选是多段拼接而成，无法取首段重新锚定音色；后续行仍使用首候选的声音，如需换音色请重新生成锚点行并锁定单段候选' })
          return
        }
        if (audio.duration !== undefined && audio.duration > 15) {
          json(res, { ok: false, code: 'voice-reanchor-too-long', message: '锁定的候选超过 15 秒，不能作为克隆参考；后续行仍使用首候选的声音' })
          return
        }
        const fileName = audio.url.split('/').pop() ?? ''
        const file = await readSpeechFile(fileName)
        if (file === undefined) {
          json(res, { ok: false, code: 'voice-reanchor-take-missing', message: '锁定的候选音频文件已不在本地，无法重新锚定音色' })
          return
        }
        const bytes = await fs.readFile(file.path)
        const family = SPEECH_MODEL_FAMILY[entry.model] ?? 'drama'
        const refText = shapeSpeechChunk(entry.text, family, entry.instructions).input
        const merged = await reanchorProjectAutoVoice(projectId, role, {
          refText,
          bytes,
          duration: audio.duration ?? 0,
          candidate,
        })
        if (merged === undefined) { json(res, { ok: false, code: 'voice-reanchor-missing', message: '该角色还没有自动锁定的音色' }); return }
        json(res, { ok: true, project: merged })
      },
    },
    {
      kind: 'exact', path: VOICE_API.projectsRemove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        if (typeof body?.id !== 'string') { json(res, { ok: false, code: 'bad-request', message: 'id is required' }); return }
        const projects = await removeVoiceProject(body.id)
        if (projects === undefined) { json(res, { ok: false, code: 'not-found', message: 'project not found' }); return }
        json(res, { ok: true, projects })
      },
    },
    {
      kind: 'exact', path: VOICE_API.canvasImport,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        if (canvas?.putFile === undefined) { json(res, { ok: false, code: 'canvas-files-unsupported', message: '当前画布后端不支持文件资产' }); return }
        const body = await readJsonBody(req)
        const takeId = typeof body?.takeId === 'string' ? body.takeId : ''
        const found = await resolveTake(takeId)
        if (found === undefined) { json(res, { ok: false, code: 'voice-take-missing', message: '这条音频已不在本地' }); return }
        try {
          const data = await fs.readFile(found.file.path)
          const asset = await canvas.putFile({ data, mime: found.file.mime, name: `配音-${takeId}.wav`, origin: 'generated', originId: found.entryId })
          json(res, { ok: true, asset })
        } catch (error) { json(res, { ok: false, code: 'canvas-file-failed', message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact', path: VOICE_API.mixMusic,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const takeId = typeof body?.takeId === 'string' ? body.takeId : ''
        const musicEntryId = typeof body?.musicEntryId === 'string' ? body.musicEntryId : ''
        if (takeId === '' || musicEntryId === '') {
          json(res, { ok: false, code: 'bad-request', message: '缺少配音或音乐' })
          return
        }
        const take = await resolveTake(takeId)
        if (take === undefined) {
          json(res, { ok: false, code: 'voice-take-missing', message: '这条配音已不在本地' })
          return
        }
        const source = (await listSpeechHistory()).find(row => row.id === take.entryId)
        if (source === undefined) {
          json(res, { ok: false, code: 'voice-take-missing', message: '这条配音已不在本地' })
          return
        }
        const music = (await listMusicHistory()).find(row => row.id === musicEntryId)
        const musicAudio = music?.audios[0]
        const musicName = fileFromUrl(musicAudio?.url, MUSIC_API.file)
        const musicFile = musicName === undefined ? undefined : await readMusicFile(musicName)
        if (music === undefined || musicFile === undefined) {
          json(res, { ok: false, code: 'music-missing', message: '所选音乐已不在本地历史里' })
          return
        }
        const requested = typeof body?.musicVolume === 'number' && Number.isFinite(body.musicVolume) ? body.musicVolume : 0.25
        const musicVolume = Math.min(1, Math.max(0, requested))
        const dir = await voiceTempDir()
        try {
          const output = path.join(dir, 'voice-bgm.wav')
          const duration = await probeAudioDuration(take.file.path)
          await mixVoiceWithMusic(take.file.path, musicFile.path, output, musicVolume, duration)
          const bytes = await fs.readFile(output)
          const actual = await probeAudioDuration(output)
          const saved = await appendSpeechHistory(
            {
              purpose: 'speech-bgm',
              model: 'tts3',
              text: source.text,
              candidates: 1,
              ...source.voiceId === undefined ? {} : { voiceId: source.voiceId },
            },
            [{
              bytes,
              mime: 'audio/wav',
              candidate: 1,
              chunks: 1,
              ...actual === undefined ? {} : { duration: actual },
            }],
            {
              title: `${source.title} · 配乐`,
              ...source.roles === undefined ? {} : { roles: source.roles },
            },
          )
          const entry = saved[0]
          json(res, { ok: true, entryId: entry?.id, entry })
        } catch (error) {
          json(res, { ok: false, code: 'voice-music-mix-failed', message: messageOf(error) })
        } finally {
          await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
        }
      },
    },
    {
      kind: 'exact', path: VOICE_API.mixVideo,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const takeId = typeof body?.takeId === 'string' ? body.takeId : ''
        const audioAssetId = typeof body?.audioAssetId === 'string' ? body.audioAssetId.trim() : ''
        const mode = body?.mode === 'replace' ? 'replace' as const : body?.mode === 'mix' ? 'mix' as const : undefined
        const target = parseVideoTarget(body?.video)
        if ((takeId === '' && audioAssetId === '') || mode === undefined || target === undefined) { json(res, { ok: false, code: 'bad-request', message: '缺少音频、视频或合成方式' }); return }
        let audioPath: string | undefined
        let tempDir: string | undefined
        if (takeId !== '') {
          const take = await resolveTake(takeId)
          if (take === undefined) { json(res, { ok: false, code: 'voice-take-missing', message: '这条配音已不在本地' }); return }
          audioPath = take.file.path
        } else {
          const asset = canvas?.readAsset === undefined ? undefined : await canvas.readAsset(audioAssetId)
          if (asset === undefined || !asset.mime.toLowerCase().startsWith('audio/')) {
            json(res, { ok: false, code: 'audio-asset-missing', message: '这段画布音频已经不可用，无法配到视频' })
            return
          }
          tempDir = await voiceTempDir()
          const extension = asset.mime.includes('wav') ? '.wav' : asset.mime.includes('mpeg') ? '.mp3' : asset.mime.includes('mp4') ? '.m4a' : '.audio'
          audioPath = path.join(tempDir, `canvas-audio${extension}`)
          await fs.writeFile(audioPath, asset.data)
        }
        try {
          const source = await bgm.probe(target.url)
          const speechSeconds = await bgm.probeAudioSeconds(audioPath)
          const plan = bgmDurationPlan({ videoSeconds: source.probe.durationSeconds, videoHasAudio: source.probe.hasAudio, musicSeconds: speechSeconds, mode })
          const rendered = await bgm.render({ videoPath: source.path, musicPath: audioPath, plan })
          if (!rendered.hasAudio) throw new ClipBgmError('bgm-encode-failed', '合成结果没有音轨，已放弃写入视频历史')
          const published = await publishVideoBytes({
            prompt: '配音合成',
            bytes: rendered.bytes,
            mime: rendered.mime,
            ...rendered.duration === undefined ? {} : { duration: rendered.duration },
            aspectRatio: aspectRatioOf(source.probe.displayWidth, source.probe.displayHeight),
            resolution: `${source.probe.displayWidth}x${source.probe.displayHeight}`,
            ...target.canvasId === undefined ? {} : { canvasId: target.canvasId },
          })
          json(res, { ok: true, entryId: published.entryId, video: { url: published.url, mime: published.mime, ...published.duration === undefined ? {} : { duration: published.duration } } })
        } catch (error) {
          if (error instanceof ClipBgmError) json(res, { ok: false, code: error.code, message: error.message })
          else json(res, { ok: false, code: 'voice-video-mix-failed', message: messageOf(error) })
        } finally {
          if (tempDir !== undefined) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
        }
      },
    },
    {
      kind: 'exact', path: VOICE_API.dramaPreview,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const lines = parseDramaLines(body?.lines)
        if (lines.length === 0) { json(res, { ok: false, code: 'bad-request', message: '请先准备至少一行已生成台词' }); return }
        try {
          const { resolved, timeline } = await prepareDramaRender(lines)
          if (timeline.rows.length === 0) { json(res, { ok: false, code: 'voice-takes-missing', message: '没有可试听的已生成台词；请为每行选择候选音频' }); return }
          const dir = await voiceTempDir()
          try {
            const mediaLines = timeline.rows.map(row => ({
              role: row.line.role,
              text: row.line.text,
              file: resolved.get(row.line.id)!.file.path,
              start: row.start,
              duration: row.duration,
              ...row.line.takeId === undefined ? {} : { takeId: row.line.takeId },
            }))
            const mixPath = `${dir}/preview.wav`
            await renderDramaMix(mediaLines, mixPath)
            const bytes = await fs.readFile(mixPath)
            res.writeHead(200, {
              'content-type': 'audio/wav',
              'content-length': bytes.byteLength,
              'cache-control': 'no-store',
            })
            res.end(bytes)
          } finally {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
          }
        } catch (error) {
          json(res, { ok: false, code: 'voice-preview-failed', message: messageOf(error) })
        }
      },
    },
    {
      kind: 'exact', path: VOICE_API.dramaExport,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', deps.bindHost)) return
        const body = await readJsonBody(req)
        const name = typeof body?.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 120) : '多角色对白'
        const lines = parseDramaLines(body?.lines)
        if (lines.length === 0) { json(res, { ok: false, code: 'bad-request', message: '请先准备至少一行已生成台词' }); return }
        try {
          const { resolved, timeline } = await prepareDramaRender(lines)
          if (timeline.rows.length === 0) { json(res, { ok: false, code: 'voice-takes-missing', message: '没有可导出的已生成台词；请为每行选择候选音频' }); return }
          const dir = await voiceTempDir()
          try {
            const mediaLines = timeline.rows.map(row => ({
              role: row.line.role,
              text: row.line.text,
              file: resolved.get(row.line.id)!.file.path,
              start: row.start,
              duration: row.duration,
              ...row.line.takeId === undefined ? {} : { takeId: row.line.takeId },
            }))
            const mixPath = `${dir}/mixdown.wav`
            await renderDramaMix(mediaLines, mixPath)
            const roles = [...new Set(timeline.rows.map(row => row.line.role))]
            const entries = [{ name: 'mixdown.wav', data: await fs.readFile(mixPath) }]
            for (const role of roles) {
              const stemPath = `${dir}/stem-${role}.wav`
              await renderDramaMix(mediaLines, stemPath, role)
              entries.push({ name: dramaRoleFileName(role), data: await fs.readFile(stemPath) })
            }
            entries.push({ name: 'subtitles.srt', data: Buffer.from(dramaSrt(timeline.rows.map(row => ({ text: row.line.text, role: row.line.role, start: row.start, end: row.end }))), 'utf8') })
            const manifest: VoiceDramaManifest = {
              version: 1,
              project: name,
              exportedAt: Date.now(),
              timelineSeconds: Math.max(0, ...timeline.rows.map(row => row.end)),
              lines: timeline.rows.map(row => ({
                id: row.line.id,
                role: row.line.role,
                text: row.line.text,
                start: row.start,
                end: row.end,
                ...row.line.takeId === undefined ? {} : { takeId: row.line.takeId },
                ...row.line.model === undefined ? {} : { model: row.line.model },
              })),
              roles,
            }
            entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify({ ...manifest, warnings: timeline.warnings }, null, 2), 'utf8') })
            // A finished drama is a real artifact, not just a download. Keep the
            // mixdown in the same history as dubbing takes so the shared rail,
            // canvas import and "use as" actions can reach it later. A history
            // write failure must not cost the user the ZIP they just exported.
            let historyEntryId: string | undefined
            try {
              const mixBytes = await fs.readFile(mixPath)
              const duration = await probeAudioDuration(mixPath).catch(() => undefined)
              const saved = await appendSpeechHistory({
                purpose: 'drama-final',
                model: 'tts3',
                text: timeline.rows.map(row => `${row.line.role}：${row.line.text}`).join('\n'),
                candidates: 1,
                ...typeof body?.projectId === 'string' && body.projectId.trim() !== '' ? { projectId: body.projectId.trim().slice(0, 120) } : {},
              }, [{
                bytes: mixBytes,
                mime: 'audio/wav',
                candidate: 1,
                chunks: 1,
                ...duration === undefined ? {} : { duration },
              }], {
                title: name,
                roles: manifest.roles,
                takeIds: timeline.rows.flatMap(row => row.line.takeId === undefined ? [] : [row.line.takeId]),
                warnings: timeline.warnings,
              })
              historyEntryId = saved[0]?.id
            } catch {
              // The ZIP is still valid; the history entry can be re-created by exporting again.
            }
            const zip = writeZipBuffer(entries)
            res.writeHead(200, {
              'content-type': 'application/zip',
              'content-length': zip.byteLength,
              'content-disposition': `attachment; filename="voice-drama-${Date.now()}.zip"`,
              'cache-control': 'no-store',
              ...historyEntryId === undefined ? {} : { 'x-voice-history-id': historyEntryId },
            })
            res.end(zip)
          } finally {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
          }
        } catch (error) {
          json(res, { ok: false, code: 'voice-export-failed', message: messageOf(error) })
        }
      },
    },
  ]
}
