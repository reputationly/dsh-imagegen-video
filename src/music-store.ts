/**
 * Host-persisted music history and in-flight task records.
 *
 * Audio is never trusted from the browser. The runtime writes provider bytes
 * itself under `~/.dsh/dsh-imagegen/music/files/`; the index contains only
 * metadata plus the served file names. Pending rows are separate so retention
 * of finished history can never throw away a paid in-flight render.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { MusicAudioAsset, MusicGenerateRequest, MusicHistoryEntry, MusicLyricTiming, MusicPlay, MusicVideoTarget } from './protocol.ts'
import { MUSIC_API } from './protocol.ts'
import { imageDataRoot } from './image-storage-path.ts'

export const MUSIC_HISTORY_MAX = 30

function musicRoot(): string {
  return path.join(imageDataRoot() ?? path.join(os.homedir(), '.dsh', 'dsh-imagegen'), 'music')
}
function filesRoot(): string { return path.join(musicRoot(), 'files') }
function indexPath(): string { return path.join(musicRoot(), 'index.json') }
function pendingPath(): string { return path.join(musicRoot(), 'pending-tasks.json') }

let mutation: Promise<void> = Promise.resolve()
function mutate<T>(operation: () => Promise<T>): Promise<T> {
  const next = mutation.then(operation, operation)
  mutation = next.then(() => undefined, () => undefined)
  return next
}

function extensionOf(mime: string): string {
  if (mime.includes('wav')) return '.wav'
  if (mime.includes('flac')) return '.flac'
  if (mime.includes('ogg')) return '.ogg'
  if (mime.includes('aac')) return '.aac'
  return '.mp3'
}

function isEntry(value: unknown): value is MusicHistoryEntry {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string' && typeof row.prompt === 'string' && typeof row.createdAt === 'number' && Array.isArray(row.audios)
}

async function readIndex(): Promise<MusicHistoryEntry[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(indexPath(), 'utf8')) as { entries?: unknown }
    return Array.isArray(parsed.entries) ? parsed.entries.filter(isEntry) : []
  } catch {
    return []
  }
}

async function writeIndex(entries: MusicHistoryEntry[]): Promise<void> {
  await fs.mkdir(musicRoot(), { recursive: true })
  const tmp = `${indexPath()}.tmp-${process.pid}`
  await fs.writeFile(tmp, JSON.stringify({ version: 1, entries }, null, 2), 'utf8')
  await fs.rename(tmp, indexPath())
}

async function removeEntryFiles(entry: MusicHistoryEntry): Promise<void> {
  for (const audio of entry.audios) {
    const file = audio.url.startsWith(`${MUSIC_API.file}/`) ? audio.url.slice(`${MUSIC_API.file}/`.length) : ''
    if (file === '' || file.includes('/') || file.includes('..')) continue
    await fs.rm(path.join(filesRoot(), file), { force: true }).catch(() => {})
  }
}

/** Persist provider audio bytes and prepend one history entry. */
export async function appendMusicHistory(
  request: MusicGenerateRequest,
  audios: Array<{ bytes: Buffer; mime: string; sourceUrl?: string; duration?: number }>,
  extra: { scoreAbc?: string; upstreamTaskId?: string; title?: string } = {},
): Promise<MusicHistoryEntry[]> {
  return mutate(async () => {
    const id = randomUUID()
    await fs.mkdir(filesRoot(), { recursive: true })
    const stored: MusicAudioAsset[] = []
    for (const [index, audio] of audios.entries()) {
      const file = `${id}-${index}${extensionOf(audio.mime)}`
      await fs.writeFile(path.join(filesRoot(), file), audio.bytes)
      stored.push({
        url: `${MUSIC_API.file}/${file}`,
        mime: audio.mime,
        bytes: audio.bytes.byteLength,
        ...audio.sourceUrl === undefined ? {} : { sourceUrl: audio.sourceUrl },
        ...audio.duration === undefined ? {} : { duration: audio.duration },
      })
    }
    const firstLine = (request.lyrics ?? '').split('\n').map(line => line.trim()).find(line => line !== '' && !line.startsWith('[')) ?? ''
    // The chain is resolved against the index as it is now, before the new row
    // is prepended: a source that the 30-entry cap already evicted is simply
    // "no source" rather than an error, because the audio the user paid for is
    // still worth keeping.
    const previous = (await readIndex()).filter(row => row.id !== id)
    const source = request.sourceEntryId === undefined ? undefined : previous.find(row => row.id === request.sourceEntryId)
    const entry: MusicHistoryEntry = {
      id,
      createdAt: Date.now(),
      title: extra.title?.trim() || firstLine || request.prompt.trim().slice(0, 32) || '未命名音乐',
      play: request.play,
      ...request.tier === undefined ? {} : { tier: request.tier },
      prompt: request.prompt,
      ...(request.lyrics ?? '').trim() === '' ? {} : { lyrics: request.lyrics },
      ...request.instrumental === true ? { instrumental: true } : {},
      ...request.durationSeconds === undefined ? {} : { durationSeconds: request.durationSeconds },
      ...request.durationMode === undefined ? {} : { durationMode: request.durationMode },
      ...request.bpm === undefined ? {} : { bpm: request.bpm },
      ...(request.keyScale ?? '').trim() === '' ? {} : { keyScale: request.keyScale?.trim() },
      ...(request.vocalLanguage ?? '').trim() === '' ? {} : { vocalLanguage: request.vocalLanguage?.trim() },
      ...request.seed === undefined ? {} : { seed: request.seed },
      ...(request.referenceAudioName ?? '').trim() === '' ? {} : { referenceAudioName: request.referenceAudioName?.trim() },
      ...request.coverMode === undefined ? {} : { coverMode: request.coverMode },
      ...request.coverStrength === undefined ? {} : { coverStrength: request.coverStrength },
      ...(request.abc ?? '').trim() === '' ? {} : { abc: request.abc },
      ...(request.channel ?? '').trim() === '' ? {} : { channel: request.channel },
      ...(request.upstream ?? '').trim() === '' ? {} : { model: request.upstream },
      ...request.priceCny === undefined ? {} : { priceCny: request.priceCny },
      // The clip a video score was written for. Small, and the only thing that
      // lets the still-unpaid-for mix run after a restart.
      ...request.targetVideo === undefined ? {} : { targetVideo: request.targetVideo },
      audios: stored,
      ...source === undefined ? {} : {
        parentId: source.id,
        rootId: source.rootId ?? source.id,
        generation: (source.generation ?? 1) + 1,
      },
      ...extra.scoreAbc === undefined ? {} : { scoreAbc: extra.scoreAbc },
      ...extra.upstreamTaskId === undefined ? {} : { upstreamTaskId: extra.upstreamTaskId },
    }
    const entries = [entry, ...previous]
    const evicted = entries.splice(MUSIC_HISTORY_MAX)
    await writeIndex(entries)
    for (const row of evicted) await removeEntryFiles(row)
    return entries
  })
}

export async function listMusicHistory(): Promise<MusicHistoryEntry[]> {
  return readIndex()
}

/** Remove one entry and its bytes. Returns the remaining list, or undefined when absent. */
export async function removeMusicHistory(id: string): Promise<MusicHistoryEntry[] | undefined> {
  return mutate(async () => {
    const entries = await readIndex()
    const entry = entries.find(row => row.id === id)
    if (entry === undefined) return undefined
    const kept = entries.filter(row => row.id !== id)
    await writeIndex(kept)
    await removeEntryFiles(entry)
    return kept
  })
}

export async function clearMusicHistory(): Promise<MusicHistoryEntry[]> {
  return mutate(async () => {
    const entries = await readIndex()
    await writeIndex([])
    for (const entry of entries) await removeEntryFiles(entry)
    return []
  })
}

/** Resolve one served file name to bytes/metadata for the Range-aware route. */
export async function readMusicFile(file: string): Promise<{ path: string; size: number; mime: string } | undefined> {
  if (file === '' || file.includes('/') || file.includes('\\') || file.includes('..')) return undefined
  const full = path.join(filesRoot(), file)
  try {
    const stat = await fs.stat(full)
    if (!stat.isFile()) return undefined
    const ext = path.extname(file).toLowerCase()
    const mime = ext === '.wav' ? 'audio/wav' : ext === '.flac' ? 'audio/flac' : ext === '.ogg' ? 'audio/ogg' : ext === '.aac' ? 'audio/aac' : 'audio/mpeg'
    return { path: full, size: stat.size, mime }
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- in-flight renders

/** One in-flight render, enough to reattach after a restart. */
export interface PendingMusicTask {
  localTaskId: string
  remoteTaskId: string
  submittedAt: number
  channelId?: string
  channelName: string
  upstream: string
  request: {
    play: MusicPlay
    tier?: MusicGenerateRequest['tier']
    prompt: string
    lyrics?: string
    instrumental?: boolean
    durationSeconds?: number
    durationMode?: 'flexible' | 'exact'
    bpm?: number
    keyScale?: string
    vocalLanguage?: string
    seed?: number
    referenceAudioName?: string
    coverMode?: 'fast' | 'scored'
    coverStrength?: number
    abc?: string
    priceCny?: number
    sourceEntryId?: string
    targetVideo?: MusicVideoTarget
  }
}

const inflightRemote = new Map<string, string>()
export function remoteMusicTaskIdOf(localTaskId: string): string | undefined { return inflightRemote.get(localTaskId) }

function isPending(value: unknown): value is PendingMusicTask {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.localTaskId === 'string' && typeof row.remoteTaskId === 'string' && typeof row.submittedAt === 'number'
    && typeof row.upstream === 'string' && row.request !== null && typeof row.request === 'object'
}

export async function readPendingMusicTasks(): Promise<{ tasks: PendingMusicTask[]; corrupt?: string }> {
  let raw: string
  try { raw = await fs.readFile(pendingPath(), 'utf8') } catch { return { tasks: [] } }
  try {
    const parsed = JSON.parse(raw) as { tasks?: unknown }
    if (!Array.isArray(parsed.tasks)) throw new Error('pending-tasks.json has no tasks array')
    return { tasks: parsed.tasks.filter(isPending) }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const quarantine = `${pendingPath()}.corrupt-${Date.now()}`
    try { await fs.rename(pendingPath(), quarantine) } catch { /* reason still travels */ }
    return { tasks: [], corrupt: `${reason}（原文件已保留为 ${path.basename(quarantine)}）` }
  }
}

export async function writePendingMusicTask(entry: PendingMusicTask): Promise<void> {
  inflightRemote.set(entry.localTaskId, entry.remoteTaskId)
  await mutate(async () => {
    await fs.mkdir(musicRoot(), { recursive: true })
    const current = await readPendingMusicTasks()
    const prompt = entry.request.prompt.length > 400 ? `${entry.request.prompt.slice(0, 400)}…` : entry.request.prompt
    const record = { ...entry, request: { ...entry.request, prompt } }
    const kept = [record, ...current.tasks.filter(row => row.localTaskId !== entry.localTaskId)]
    const tmp = `${pendingPath()}.tmp-${process.pid}`
    await fs.writeFile(tmp, JSON.stringify({ version: 1, tasks: kept }), 'utf8')
    await fs.rename(tmp, pendingPath())
  })
}

export async function removePendingMusicTask(localTaskId: string): Promise<void> {
  inflightRemote.delete(localTaskId)
  await mutate(async () => {
    const current = await readPendingMusicTasks()
    const kept = current.tasks.filter(row => row.localTaskId !== localTaskId)
    if (kept.length === current.tasks.length) return
    await fs.mkdir(musicRoot(), { recursive: true })
    const tmp = `${pendingPath()}.tmp-${process.pid}`
    await fs.writeFile(tmp, JSON.stringify({ version: 1, tasks: kept }), 'utf8')
    await fs.rename(tmp, pendingPath())
  })
}

/** Test hook: clear the in-memory remote-id map without touching user history. */
export function resetMusicInflightForTests(): void {
  inflightRemote.clear()
}

/** Patch one entry's lyric timing; returns the updated entries or undefined when missing. */
export async function updateMusicLyricTiming(id: string, timing: MusicLyricTiming): Promise<MusicHistoryEntry[] | undefined> {
  return mutate(async () => {
    const entries = await readIndex()
    const index = entries.findIndex(entry => entry.id === id)
    if (index === -1) return undefined
    entries[index] = { ...entries[index], lyricTiming: timing }
    await writeIndex(entries)
    return entries
  })
}
