/**
 * Persistent voice-library, speech-history and drama-project stores.
 *
 * Provider bytes are written only by the host. JSON indexes carry metadata and
 * served URLs, never base64 audio; this keeps queue polls small and makes the
 * retention policy safe to apply independently of the voice library.
 */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SpeechAudioAsset, SpeechGenerateRequest, SpeechHistoryEntry, VoiceDramaProject, VoicePreset, VoiceProjectAutoVoice, VoiceRecord } from './protocol.ts'
import { VOICE_API } from './protocol.ts'
import { imageDataRoot } from './image-storage-path.ts'
import { normalizeVoiceReference, probeAudioDuration, voiceTempDir } from './voice-media.ts'

export const SPEECH_HISTORY_MAX = 100
export const VOICE_UPLOAD_MAX_BYTES = 20 * 1024 * 1024
export const VOICE_REF_MIN_SECONDS = 3
export const VOICE_REF_MAX_SECONDS = 15

function root(): string {
  return path.join(imageDataRoot() ?? path.join(os.homedir(), '.dsh', 'dsh-imagegen'))
}
function voicesRoot(): string { return path.join(root(), 'voices') }
function speechRoot(): string { return path.join(root(), 'speech') }
function speechFilesRoot(): string { return path.join(speechRoot(), 'files') }
function projectsRoot(): string { return path.join(root(), 'voice-projects') }
function voicesIndexPath(): string { return path.join(voicesRoot(), 'index.json') }
function speechIndexPath(): string { return path.join(speechRoot(), 'index.json') }
function speechPendingPath(): string { return path.join(speechRoot(), 'pending-tasks.json') }
function projectsIndexPath(): string { return path.join(projectsRoot(), 'index.json') }
function projectsFilesRoot(): string { return path.join(projectsRoot(), 'files') }
function packagedVoicesRoot(): string { return fileURLToPath(new URL('../assets/voices/', import.meta.url)) }

let mutation: Promise<void> = Promise.resolve()
function mutate<T>(operation: () => Promise<T>): Promise<T> {
  const next = mutation.then(operation, operation)
  mutation = next.then(() => undefined, () => undefined)
  return next
}

async function readJsonRows<T>(file: string, key: string, guard: (value: unknown) => value is T): Promise<T[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    return Array.isArray(parsed[key]) ? (parsed[key] as unknown[]).filter(guard) : []
  } catch { return [] }
}

async function writeJsonRows(file: string, key: string, rows: unknown[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await fs.writeFile(tmp, JSON.stringify({ version: 1, [key]: rows }, null, 2), 'utf8')
  await fs.rename(tmp, file)
}

function isVoice(value: unknown): value is VoiceRecord {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string' && typeof row.name === 'string' && typeof row.refText === 'string' && typeof row.file === 'string' && Array.isArray(row.tags) && Array.isArray(row.presets)
}

function isSpeechEntry(value: unknown): value is SpeechHistoryEntry {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string' && typeof row.text === 'string' && typeof row.createdAt === 'number' && Array.isArray(row.audios)
}

function isProject(value: unknown): value is VoiceDramaProject {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string' && typeof row.name === 'string' && Array.isArray(row.lines)
}


/** One speech task that had entered the paid synchronous gateway call when written. */
export interface PendingSpeechTask {
  localTaskId: string
  createdAt: number
  request: SpeechGenerateRequest
}

function isPendingSpeechTask(value: unknown): value is PendingSpeechTask {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.localTaskId === 'string' && typeof row.createdAt === 'number' && row.request !== null && typeof row.request === 'object'
}

/** Rows left behind by a host process that exited during a paid speech request. */
export async function readPendingSpeechTasks(): Promise<PendingSpeechTask[]> {
  return readJsonRows(speechPendingPath(), 'tasks', isPendingSpeechTask)
}

export async function writePendingSpeechTask(entry: PendingSpeechTask): Promise<void> {
  await mutate(async () => {
    const current = await readPendingSpeechTasks()
    await writeJsonRows(speechPendingPath(), 'tasks', [entry, ...current.filter(row => row.localTaskId !== entry.localTaskId)])
  })
}

export async function removePendingSpeechTask(localTaskId: string): Promise<void> {
  await mutate(async () => {
    const current = await readPendingSpeechTasks()
    const kept = current.filter(row => row.localTaskId !== localTaskId)
    if (kept.length !== current.length) await writeJsonRows(speechPendingPath(), 'tasks', kept)
  })
}

interface BuiltinManifestRow {
  id: string
  name: string
  tags?: string[]
  refText: string
  duration: number
  sampleRate?: number
  origin: { repo: string; url?: string; commit?: string; license: string; path?: string; assetUrl?: string; designInstruction?: string }
  presets?: VoicePreset[]
}

/** Read packaged read-only reference voices. Missing assets simply mean none shipped. */
export async function listBuiltinVoices(): Promise<VoiceRecord[]> {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(packagedVoicesRoot(), 'manifest.json'), 'utf8')) as { voices?: BuiltinManifestRow[] }
    const rows = Array.isArray(manifest.voices) ? manifest.voices : []
    const voices: VoiceRecord[] = []
    for (const row of rows) {
      if (typeof row.id !== 'string' || typeof row.refText !== 'string') continue
      const file = path.join(packagedVoicesRoot(), row.id, 'prompt.wav')
      try { await fs.access(file) } catch { continue }
      voices.push({
        id: row.id,
        name: row.name,
        tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string') : [],
        source: 'builtin',
        refText: row.refText,
        file: `${row.id}.wav`,
        url: `${VOICE_API.voiceFile}/${encodeURIComponent(row.id)}`,
        duration: row.duration,
        sampleRate: row.sampleRate ?? 24_000,
        origin: row.origin,
        presets: Array.isArray(row.presets) ? row.presets : [],
        createdAt: 0,
        updatedAt: 0,
      })
    }
    return voices
  } catch { return [] }
}

export async function listUserVoices(): Promise<VoiceRecord[]> {
  return await readJsonRows(voicesIndexPath(), 'voices', isVoice)
}

/** Combined voice library, user voices first and read-only builtins after them. */
export async function listVoices(): Promise<VoiceRecord[]> {
  const [user, builtin] = await Promise.all([listUserVoices(), listBuiltinVoices()])
  const used = new Set(user.map(voice => voice.id))
  return [...user, ...builtin.filter(voice => !used.has(voice.id))]
}

async function writeUserVoices(voices: VoiceRecord[]): Promise<void> {
  await writeJsonRows(voicesIndexPath(), 'voices', voices)
}

function voiceAudioPath(voice: VoiceRecord): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(voice.id)) return undefined
  if (voice.source === 'builtin') return path.join(packagedVoicesRoot(), voice.id, 'prompt.wav')
  return path.join(voicesRoot(), 'files', `${voice.id}.wav`)
}

/** Read one library voice's normalized wav. */
export async function readVoiceAudio(id: string): Promise<{ path: string; size: number; mime: string; voice: VoiceRecord } | undefined> {
  const voice = (await listVoices()).find(row => row.id === id)
  if (voice === undefined) return undefined
  const file = voiceAudioPath(voice)
  if (file === undefined) return undefined
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile()) return undefined
    return { path: file, size: stat.size, mime: 'audio/wav', voice }
  } catch { return undefined }
}

/** Read a voice as the data URI accepted by the gateway. */
export async function voiceReferenceDataUri(id: string): Promise<{ dataUri: string; voice: VoiceRecord } | undefined> {
  const found = await readVoiceAudio(id)
  if (found === undefined) return undefined
  const bytes = await fs.readFile(found.path)
  return { dataUri: `data:audio/wav;base64,${bytes.toString('base64')}`, voice: found.voice }
}

function audioDataUrl(value: string): { bytes: Buffer; mime: string } | undefined {
  const match = /^data:(audio\/(?:wav|x-wav|mpeg|mp3|mp4|x-m4a|m4a|flac|x-flac));base64,([A-Za-z0-9+/=\s]+)$/u.exec(value.trim())
  if (match === null) return undefined
  const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > VOICE_UPLOAD_MAX_BYTES) return undefined
  return { bytes, mime: match[1] }
}

function extensionOf(mime: string): string {
  if (mime.includes('wav')) return '.wav'
  if (mime.includes('flac')) return '.flac'
  if (mime.includes('mp4') || mime.includes('m4a')) return '.m4a'
  return '.mp3'
}

/** Create a cloned/uploaded voice. The reference transcript is mandatory because the gateway has no ASR. */
export async function createVoice(input: {
  name: string
  tags?: string[]
  source: 'clone' | 'design' | 'take'
  refText: string
  audioDataUrl?: string
  sourceFile?: string
  trimStart?: number
  trimEnd?: number
  designInstruction?: string
  presets?: VoicePreset[]
}): Promise<VoiceRecord> {
  const name = input.name.trim().slice(0, 80)
  const refText = input.refText.trim()
  if (name === '') throw new Error('请先给音色起名')
  if (refText === '') throw new Error('请填写参考音频的逐字稿；网关没有自动转写')
  const start = Math.max(0, input.trimStart ?? 0)
  const end = input.trimEnd
  if (end !== undefined && end <= start) throw new Error('裁剪结束必须晚于开始')
  const id = randomUUID()
  const dir = await voiceTempDir()
  try {
    let sourceFile = input.sourceFile
    if (sourceFile === undefined) {
      const decoded = input.audioDataUrl === undefined ? undefined : audioDataUrl(input.audioDataUrl)
      if (decoded === undefined) throw new Error('请上传 wav / mp3 / m4a / flac 音频，且不超过 20 MB')
      sourceFile = path.join(dir, `upload${extensionOf(decoded.mime)}`)
      await fs.writeFile(sourceFile, decoded.bytes)
    }
    await fs.mkdir(path.join(voicesRoot(), 'files'), { recursive: true })
    const target = path.join(voicesRoot(), 'files', `${id}.wav`)
    await normalizeVoiceReference(sourceFile, target, start, end)
    const duration = await probeAudioDuration(target)
    if (duration === undefined) throw new Error('无法读取裁剪后的参考音频')
    if (duration < VOICE_REF_MIN_SECONDS || duration > VOICE_REF_MAX_SECONDS) {
      await fs.rm(target, { force: true }).catch(() => {})
      throw new Error(`参考音频裁剪后必须为 ${VOICE_REF_MIN_SECONDS}–${VOICE_REF_MAX_SECONDS} 秒，当前 ${duration.toFixed(1)} 秒`)
    }
    const now = Date.now()
    const voice: VoiceRecord = {
      id,
      name,
      tags: [...new Set((input.tags ?? []).map(tag => tag.trim()).filter(tag => tag !== ''))].slice(0, 12),
      source: input.source,
      refText,
      file: `${id}.wav`,
      url: `${VOICE_API.voiceFile}/${encodeURIComponent(id)}`,
      duration: Number(duration.toFixed(3)),
      sampleRate: 24_000,
      ...input.designInstruction?.trim() === '' || input.designInstruction === undefined ? {} : { designInstruction: input.designInstruction.trim() },
      presets: input.presets ?? [],
      createdAt: now,
      updatedAt: now,
    }
    await mutate(async () => {
      const voices = await listUserVoices()
      await writeUserVoices([voice, ...voices])
    })
    return voice
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Rename, retag, replace transcript, or update presets of a non-builtin voice. */
export async function updateVoice(id: string, patch: { name?: string; tags?: string[]; refText?: string; presets?: VoicePreset[] }): Promise<VoiceRecord[] | undefined> {
  return await mutate(async () => {
    const voices = await listUserVoices()
    const index = voices.findIndex(voice => voice.id === id)
    if (index < 0) return undefined
    const current = voices[index]
    const next: VoiceRecord = {
      ...current,
      ...patch.name === undefined ? {} : { name: patch.name.trim().slice(0, 80) || current.name },
      ...patch.tags === undefined ? {} : { tags: [...new Set(patch.tags.map(tag => tag.trim()).filter(tag => tag !== ''))].slice(0, 12) },
      ...patch.refText === undefined ? {} : { refText: patch.refText.trim() },
      ...patch.presets === undefined ? {} : { presets: patch.presets.slice(0, 30) },
      updatedAt: Date.now(),
    }
    voices[index] = next
    await writeUserVoices(voices)
    return voices
  })
}

/** Delete one non-builtin voice and its wav. */
export async function removeVoice(id: string): Promise<VoiceRecord[] | undefined> {
  return await mutate(async () => {
    const voices = await listUserVoices()
    const found = voices.find(voice => voice.id === id)
    if (found === undefined) return undefined
    await writeUserVoices(voices.filter(voice => voice.id !== id))
    await fs.rm(path.join(voicesRoot(), 'files', `${id}.wav`), { force: true }).catch(() => {})
    return await listUserVoices()
  })
}

function extensionForSpeech(mime: string): string {
  return mime.includes('wav') ? '.wav' : '.bin'
}

/** Persist one finished speech render and prepend its history entry. */
export async function appendSpeechHistory(
  request: SpeechGenerateRequest,
  takes: Array<{ bytes: Buffer; mime: string; duration?: number; candidate: number; seed?: number; chunks: number; attempts?: number; meanVolumeDb?: number; suspectedCollapse?: boolean }>,
  extra: { warnings?: string[]; title?: string; roles?: string[]; takeIds?: string[] } = {},
): Promise<SpeechHistoryEntry[]> {
  return await mutate(async () => {
    const id = randomUUID()
    await fs.mkdir(speechFilesRoot(), { recursive: true })
    const audios: SpeechAudioAsset[] = []
    for (const take of takes) {
      const file = `${id}-${take.candidate}${extensionForSpeech(take.mime)}`
      await fs.writeFile(path.join(speechFilesRoot(), file), take.bytes)
      audios.push({
        url: `${VOICE_API.file}/${file}`,
        mime: take.mime,
        bytes: take.bytes.byteLength,
        ...take.duration === undefined ? {} : { duration: take.duration },
        candidate: take.candidate,
        ...take.seed === undefined ? {} : { seed: take.seed },
        chunks: take.chunks,
        ...take.attempts === undefined ? {} : { attempts: take.attempts },
        ...take.meanVolumeDb === undefined ? {} : { meanVolumeDb: take.meanVolumeDb },
        ...take.suspectedCollapse === true ? { suspectedCollapse: true } : {},
      })
    }
    const entry: SpeechHistoryEntry = {
      id,
      createdAt: Date.now(),
      title: extra.title?.trim().slice(0, 120) || request.text.trim().replace(/\s+/g, ' ').slice(0, 32) || '未命名配音',
      purpose: request.purpose,
      model: request.model,
      text: request.text,
      ...(request.instructions ?? '').trim() === '' ? {} : { instructions: request.instructions?.trim() },
      ...request.voiceId === undefined ? {} : { voiceId: request.voiceId },
      ...(request.channel ?? '').trim() === '' ? {} : { channel: request.channel },
      ...request.priceCny === undefined ? {} : { priceCny: request.priceCny },
      ...request.seed === undefined ? {} : { seed: request.seed },
      chunkCount: Math.max(1, ...takes.map(take => take.chunks)),
      candidates: takes.length,
      audios,
      ...request.projectId === undefined ? {} : { projectId: request.projectId },
      ...request.lineId === undefined ? {} : { lineId: request.lineId },
      ...(request.role ?? '').trim() === '' ? {} : { role: request.role?.trim() },
      ...extra.roles === undefined || extra.roles.length === 0 ? {} : { roles: extra.roles },
      ...extra.takeIds === undefined || extra.takeIds.length === 0 ? {} : { takeIds: extra.takeIds },
      ...extra.warnings === undefined || extra.warnings.length === 0 ? {} : { warnings: extra.warnings },
    }
    const previous = (await readJsonRows(speechIndexPath(), 'entries', isSpeechEntry)).filter(row => row.id !== id)
    const entries = [entry, ...previous].slice(0, SPEECH_HISTORY_MAX)
    for (const dropped of previous.slice(SPEECH_HISTORY_MAX - 1)) {
      for (const audio of dropped.audios) {
        const file = audio.url.split('/').pop()
        if (file !== undefined && !file.includes('..')) await fs.rm(path.join(speechFilesRoot(), file), { force: true }).catch(() => {})
      }
    }
    await writeJsonRows(speechIndexPath(), 'entries', entries)
    return entries
  })
}

export async function listSpeechHistory(): Promise<SpeechHistoryEntry[]> {
  return await readJsonRows(speechIndexPath(), 'entries', isSpeechEntry)
}

export async function removeSpeechHistory(id: string): Promise<SpeechHistoryEntry[] | undefined> {
  return await mutate(async () => {
    const entries = await listSpeechHistory()
    const found = entries.find(entry => entry.id === id)
    if (found === undefined) return undefined
    const next = entries.filter(entry => entry.id !== id)
    for (const audio of found.audios) {
      const file = audio.url.split('/').pop()
      if (file !== undefined && !file.includes('..')) await fs.rm(path.join(speechFilesRoot(), file), { force: true }).catch(() => {})
    }
    await writeJsonRows(speechIndexPath(), 'entries', next)
    return next
  })
}

export async function clearSpeechHistory(): Promise<SpeechHistoryEntry[]> {
  return await mutate(async () => {
    const entries = await listSpeechHistory()
    for (const entry of entries) {
      for (const audio of entry.audios) {
        const file = audio.url.split('/').pop()
        if (file !== undefined && !file.includes('..')) await fs.rm(path.join(speechFilesRoot(), file), { force: true }).catch(() => {})
      }
    }
    await writeJsonRows(speechIndexPath(), 'entries', [])
    return []
  })
}

/** Read one generated speech file by bare file name. */
export async function readSpeechFile(file: string): Promise<{ path: string; size: number; mime: string } | undefined> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/.test(file) || file.includes('..')) return undefined
  const target = path.join(speechFilesRoot(), file)
  try {
    const stat = await fs.stat(target)
    if (!stat.isFile()) return undefined
    return { path: target, size: stat.size, mime: file.endsWith('.wav') ? 'audio/wav' : 'application/octet-stream' }
  } catch { return undefined }
}

export async function listVoiceProjects(): Promise<VoiceDramaProject[]> {
  return await readJsonRows(projectsIndexPath(), 'projects', isProject)
}

/** Insert or replace one project. */
export async function saveVoiceProject(project: VoiceDramaProject): Promise<VoiceDramaProject[]> {
  return await mutate(async () => {
    const projects = await listVoiceProjects()
    const existing = projects.find(row => row.id === project.id)
    const autoVoices = { ...existing?.autoVoices, ...project.autoVoices }
    const merged: VoiceDramaProject = {
      ...project,
      ...Object.keys(autoVoices).length === 0 ? {} : { autoVoices },
      updatedAt: Date.now(),
    }
    const next = [merged, ...projects.filter(row => row.id !== project.id)]
    await writeJsonRows(projectsIndexPath(), 'projects', next)
    return next
  })
}

function autoVoiceFileName(projectId: string, role: string): string {
  let hash = 0
  for (const char of `${projectId}:${role}`) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return `${projectId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60) || 'project'}-${hash.toString(36)}.wav`
}

/**
 * Lock an uncast drama role to the voice of its first generated line. The
 * audio is copied into the project store rather than borrowed from speech
 * history, because history retention must never break a locked role.
 */
export async function saveProjectAutoVoice(projectId: string, role: string, input: {
  lineId: string
  lineNumber: number
  refText: string
  bytes: Buffer
  duration: number
}): Promise<VoiceDramaProject | undefined> {
  return await mutate(async () => {
    const projects = await listVoiceProjects()
    const existing = projects.find(row => row.id === projectId)
    if (existing?.autoVoices?.[role] !== undefined) return existing
    await fs.mkdir(projectsFilesRoot(), { recursive: true })
    const file = autoVoiceFileName(projectId, role)
    await fs.writeFile(path.join(projectsFilesRoot(), file), input.bytes)
    const autoVoice: VoiceProjectAutoVoice = {
      lineId: input.lineId,
      lineNumber: Math.max(1, Math.round(input.lineNumber)),
      refText: input.refText,
      file,
      duration: input.duration,
      createdAt: Date.now(),
    }
    const base: VoiceDramaProject = existing ?? {
      id: projectId,
      name: '未命名对白项目',
      script: '',
      lines: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    const merged: VoiceDramaProject = { ...base, autoVoices: { ...base.autoVoices, [role]: autoVoice }, updatedAt: Date.now() }
    await writeJsonRows(projectsIndexPath(), 'projects', [merged, ...projects.filter(row => row.id !== projectId)])
    return merged
  })
}

/** Read a locked project auto voice as the gateway reference shape. */
/**
 * Re-anchor a role's auto voice to the candidate the user actually locked on
 * the anchor line. Unlike saveProjectAutoVoice this overwrites deliberately:
 * the whole point is that later lines must clone the take the user picked,
 * not whichever candidate happened to be generated first.
 */
export async function reanchorProjectAutoVoice(projectId: string, role: string, input: {
  refText: string
  bytes: Buffer
  duration: number
  candidate: number
}): Promise<VoiceDramaProject | undefined> {
  return await mutate(async () => {
    const projects = await listVoiceProjects()
    const existing = projects.find(row => row.id === projectId)
    const current = existing?.autoVoices?.[role]
    if (existing === undefined || current === undefined) return undefined
    const file = current.file
    await fs.writeFile(path.join(projectsFilesRoot(), file), input.bytes)
    const autoVoice: VoiceProjectAutoVoice = {
      ...current,
      refText: input.refText,
      duration: input.duration,
      candidate: Math.max(1, Math.round(input.candidate)),
      reanchoredAt: Date.now(),
    }
    const merged: VoiceDramaProject = {
      ...existing,
      autoVoices: { ...existing.autoVoices, [role]: autoVoice },
      updatedAt: Date.now(),
    }
    const next = [merged, ...projects.filter(row => row.id !== projectId)]
    await writeJsonRows(projectsIndexPath(), 'projects', next)
    return merged
  })
}

export async function readProjectAutoVoice(projectId: string, role: string): Promise<{ dataUri: string; autoVoice: VoiceProjectAutoVoice; path: string; size: number } | undefined> {
  const project = (await listVoiceProjects()).find(row => row.id === projectId)
  const autoVoice = project?.autoVoices?.[role]
  if (autoVoice === undefined) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,100}\.wav$/.test(autoVoice.file)) return undefined
  const file = path.join(projectsFilesRoot(), autoVoice.file)
  try {
    const bytes = await fs.readFile(file)
    return { dataUri: `data:audio/wav;base64,${bytes.toString('base64')}`, autoVoice, path: file, size: bytes.byteLength }
  } catch { return undefined }
}


export async function removeVoiceProject(id: string): Promise<VoiceDramaProject[] | undefined> {
  return await mutate(async () => {
    const projects = await listVoiceProjects()
    const removed = projects.find(project => project.id === id)
    if (removed === undefined) return undefined
    const next = projects.filter(project => project.id !== id)
    await writeJsonRows(projectsIndexPath(), 'projects', next)
    for (const autoVoice of Object.values(removed.autoVoices ?? {})) {
      if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,100}\.wav$/.test(autoVoice.file)) {
        await fs.rm(path.join(projectsFilesRoot(), autoVoice.file), { force: true }).catch(() => {})
      }
    }
    return next
  })
}
