/**
 * Host-resident music task queue.
 *
 * The browser owns no polling truth: it submits once, then reads queue
 * snapshots. The queue keeps renders alive across page closure, persists the
 * remote task id as soon as submit lands, and reattaches after a host restart
 * rather than charging the user for a duplicate render.
 */

import { randomUUID } from 'node:crypto'
import type { MusicGenerateRequest, MusicGenerateResult, MusicTask, MusicTaskSummary } from './protocol.ts'
import { onMusicSubmitted, cancelRemoteMusic, type MusicUpstreamConfig } from './music-engine.ts'
import { alternateMusicRequest } from './music-model-catalog.ts'
import type { PendingMusicTask } from './music-store.ts'

export type MusicRunFn = (request: MusicGenerateRequest, signal: AbortSignal) => Promise<MusicGenerateResult>
export type MusicCancelResult = 'cancelled' | 'not-cancellable' | 'already-done' | 'not-found' | 'abandon-upstream-unsupported' | 'abandon-unconfirmed'

interface MusicQueueHooks {
  readPending: () => Promise<{ tasks: PendingMusicTask[]; corrupt?: string }>
  writePending: (entry: PendingMusicTask) => Promise<void>
  removePending: (localTaskId: string) => Promise<void>
  recordFailure: (input: { taskId: string; model: string; mode: string; message: string; code: string }) => void
}

const MAX_TERMINAL_TASKS = 30

export class MusicTaskQueue {
  private tasks: MusicTask[] = []
  private readonly controllers = new Map<string, AbortController>()
  private readonly signalTasks = new Map<AbortSignal, string>()
  private readonly remoteOf = new Map<string, { upstream: MusicUpstreamConfig; remoteTaskId: string }>()
  private running = 0
  private restoreOnce?: Promise<{ restored: number; error?: string }>
  private readonly listeners = new Set<(task: MusicTask) => void>()
  private readonly unsubscribeSubmit: () => void

  constructor(
    private readonly run: MusicRunFn,
    private readonly concurrency = 1,
    private readonly hooks: MusicQueueHooks,
  ) {
    this.unsubscribeSubmit = onMusicSubmitted(event => {
      const localTaskId = this.signalTasks.get(event.signal)
      if (localTaskId === undefined) return
      const task = this.tasks.find(row => row.id === localTaskId)
      if (task === undefined) return
      task.remoteTaskId = event.taskId
      this.remoteOf.set(localTaskId, { upstream: event.upstream, remoteTaskId: event.taskId })
      this.publish(task)
      const request = task.request
      void this.hooks.writePending({
        localTaskId,
        remoteTaskId: event.taskId,
        submittedAt: event.submittedAt,
        ...request.channelId === undefined ? {} : { channelId: request.channelId },
        channelName: request.channel?.trim() || event.upstream.channelName?.trim() || '默认渠道',
        upstream: event.request.upstream ?? request.upstream ?? '',
        request: {
          play: request.play,
          ...request.tier === undefined ? {} : { tier: request.tier },
          prompt: request.prompt,
          ...(request.lyrics ?? '').trim() === '' ? {} : { lyrics: request.lyrics },
          ...request.instrumental === true ? { instrumental: true } : {},
          ...request.durationSeconds === undefined ? {} : { durationSeconds: request.durationSeconds },
          ...request.durationMode === undefined ? {} : { durationMode: request.durationMode },
          ...request.bpm === undefined ? {} : { bpm: request.bpm },
          ...(request.keyScale ?? '').trim() === '' ? {} : { keyScale: request.keyScale },
          ...(request.vocalLanguage ?? '').trim() === '' ? {} : { vocalLanguage: request.vocalLanguage },
          ...request.seed === undefined ? {} : { seed: request.seed },
          ...request.referenceAudioName === undefined ? {} : { referenceAudioName: request.referenceAudioName },
          ...request.coverMode === undefined ? {} : { coverMode: request.coverMode },
          ...request.coverStrength === undefined ? {} : { coverStrength: request.coverStrength },
          ...(request.abc ?? '').trim() === '' ? {} : { abc: request.abc },
          // The version chain must survive a restart: the new entry is written
          // when the resumed task finishes, long after the browser is gone.
          ...request.sourceEntryId === undefined ? {} : { sourceEntryId: request.sourceEntryId },
          // The video a score was written for: without it a task that finishes
          // after a restart can never be mixed, even though it was paid for.
          ...request.targetVideo === undefined ? {} : { targetVideo: request.targetVideo },
          // referenceAudio bytes are input-only and intentionally not written here:
          // pending state exists to resume polling without repaying, not to mirror
          // a multi-megabyte upload into JSON. A post-restart retry asks the user
          // to choose the source again instead of silently rendering nothing.
          ...request.priceCny === undefined ? {} : { priceCny: request.priceCny },
        },
      }).catch(error => {
        this.hooks.recordFailure({ taskId: localTaskId, model: request.upstream ?? '', mode: request.play, message: error instanceof Error ? error.message : String(error), code: 'music-pending-write-failed' })
      })
    })
  }

  dispose(): void {
    this.unsubscribeSubmit()
    for (const controller of this.controllers.values()) controller.abort()
    this.controllers.clear()
  }

  subscribe(listener: (task: MusicTask) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  summaries(): MusicTaskSummary[] { return this.tasks.map(task => this.summary(task)) }
  get(id: string): MusicTaskSummary | undefined {
    const task = this.tasks.find(row => row.id === id)
    return task === undefined ? undefined : this.summary(task)
  }

  submit(request: MusicGenerateRequest): MusicTask {
    const task: MusicTask = { id: randomUUID(), request: { ...request }, status: 'queued', createdAt: Date.now() }
    this.tasks.unshift(task)
    this.publish(task)
    this.drain()
    return { ...task, request: { ...task.request } }
  }

  /**
   * Stop a queued/running local task. Local state always becomes cancelled;
   * the return value says what could be proven about the upstream render.
   */
  cancel(id: string): MusicCancelResult {
    const task = this.tasks.find(row => row.id === id)
    if (task === undefined) return 'not-found'
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') return 'already-done'
    const wasQueued = task.status === 'queued'
    task.status = 'cancelled'
    task.finishedAt = Date.now()
    const controller = this.controllers.get(id)
    controller?.abort()
    this.controllers.delete(id)
    this.publish(task)
    const remote = this.remoteOf.get(id)
    this.forgetPending(id)
    if (remote === undefined) return wasQueued ? 'cancelled' : 'abandon-upstream-unsupported'
    void cancelRemoteMusic(remote.upstream, remote.remoteTaskId).then(result => {
      if (result !== 'stopped') {
        this.hooks.recordFailure({ taskId: id, model: task.request.upstream ?? '', mode: task.request.play, message: result === 'unsupported' ? '上游任务已离开队列，无法取消' : '未能确认上游任务已取消', code: 'music-remote-cancel-unconfirmed' })
      }
    }).catch(() => {})
    return 'cancelled'
  }

  /**
   * Reattach rows left in the pending index by an earlier host process.
   *
   * Idempotent and safe to call from every list poll: the disk read happens once,
   * and restored rows carry `resume` so the engine polls the paid remote task
   * instead of submitting — and charging — again.
   */
  restorePending(): Promise<{ restored: number; error?: string }> {
    this.restoreOnce ??= this.restorePendingOnce()
    return this.restoreOnce
  }

  private async restorePendingOnce(): Promise<{ restored: number; error?: string }> {
    let read: { tasks: PendingMusicTask[]; corrupt?: string }
    try {
      read = await this.hooks.readPending()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.hooks.recordFailure({ taskId: '', model: '', mode: '', message, code: 'music-resume-failed' })
      return { restored: 0, error: message }
    }
    if (read.corrupt !== undefined) this.hooks.recordFailure({ taskId: '', model: '', mode: '', message: read.corrupt, code: 'music-resume-failed' })
    let restored = 0
    for (const entry of read.tasks) {
      if (this.tasks.some(task => task.id === entry.localTaskId)) continue
      const task: MusicTask = {
        id: entry.localTaskId,
        request: {
          play: entry.request.play,
          ...entry.request.tier === undefined ? {} : { tier: entry.request.tier },
          prompt: entry.request.prompt,
          ...(entry.request.lyrics ?? '').trim() === '' ? {} : { lyrics: entry.request.lyrics },
          ...entry.request.instrumental === true ? { instrumental: true } : {},
          ...entry.request.durationSeconds === undefined ? {} : { durationSeconds: entry.request.durationSeconds },
          ...entry.request.durationMode === undefined ? {} : { durationMode: entry.request.durationMode },
          ...entry.request.bpm === undefined ? {} : { bpm: entry.request.bpm },
          ...(entry.request.keyScale ?? '').trim() === '' ? {} : { keyScale: entry.request.keyScale },
          ...(entry.request.vocalLanguage ?? '').trim() === '' ? {} : { vocalLanguage: entry.request.vocalLanguage },
          ...entry.request.seed === undefined ? {} : { seed: entry.request.seed },
          ...entry.request.referenceAudioName === undefined ? {} : { referenceAudioName: entry.request.referenceAudioName },
          ...entry.request.coverMode === undefined ? {} : { coverMode: entry.request.coverMode },
          ...entry.request.coverStrength === undefined ? {} : { coverStrength: entry.request.coverStrength },
          ...(entry.request.abc ?? '').trim() === '' ? {} : { abc: entry.request.abc },
          ...entry.request.sourceEntryId === undefined ? {} : { sourceEntryId: entry.request.sourceEntryId },
          ...entry.request.targetVideo === undefined ? {} : { targetVideo: entry.request.targetVideo },
          ...entry.request.priceCny === undefined ? {} : { priceCny: entry.request.priceCny },
          ...entry.channelId === undefined ? {} : { channelId: entry.channelId },
          channel: entry.channelName,
          upstream: entry.upstream,
          resume: { taskId: entry.remoteTaskId, submittedAt: entry.submittedAt },
        },
        status: 'queued',
        createdAt: entry.submittedAt,
        remoteTaskId: entry.remoteTaskId,
        resumedAt: Date.now(),
      }
      this.tasks.unshift(task)
      this.publish(task)
      restored += 1
    }
    if (restored > 0) this.drain()
    return read.corrupt === undefined ? { restored } : { restored, error: read.corrupt }
  }

  /**
   * Re-submit one finished task's request.
   *
   * `prepared` lets the caller hand in a request it has already re-validated
   * against the world as it is now (the routes re-measure a video score before a
   * second charge). Without it the previous request is reused verbatim, which is
   * what a plain "try that again" wants.
   */
  retry(id: string, alternate = false, prepared?: MusicGenerateRequest): MusicTask | undefined {
    const previous = this.tasks.find(row => row.id === id)
    if (previous === undefined) return undefined
    const base = prepared ?? (alternate ? alternateMusicRequest(previous.request) : { ...previous.request })
    if (base === undefined) return undefined
    const request = { ...base }
    delete request.resume
    if (!alternate && previous.remoteTaskId !== undefined && previous.errorCode !== 'upstream-failed' && previous.errorCode !== 'missing-result-url') {
      request.resume = { taskId: previous.remoteTaskId, submittedAt: previous.createdAt }
    }
    return this.submit(request)
  }

  private drain(): void {
    while (this.running < Math.max(1, this.concurrency)) {
      const task = this.tasks.find(row => row.status === 'queued')
      if (task === undefined) return
      this.running += 1
      void this.runTask(task).finally(() => {
        this.running -= 1
        this.drain()
      })
    }
  }

  private async runTask(task: MusicTask): Promise<void> {
    task.status = 'running'
    task.startedAt = Date.now()
    this.publish(task)
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    this.signalTasks.set(controller.signal, task.id)
    try {
      const result = await this.run(task.request, controller.signal)
      if (this.tasks.find(row => row.id === task.id)?.status !== 'cancelled') {
        task.status = 'completed'
        task.result = result
        task.finishedAt = Date.now()
        this.publish(task)
        this.forgetPending(task.id)
        this.trimTerminal()
      }
    } catch (error) {
      if (this.tasks.find(row => row.id === task.id)?.status !== 'cancelled') {
        task.status = 'failed'
        task.error = error instanceof Error ? error.message : String(error)
        const code = error instanceof Error && 'code' in error ? (error as { code?: unknown }).code : undefined
        if (typeof code === 'string') task.errorCode = code
        task.finishedAt = Date.now()
        this.publish(task)
        this.forgetPending(task.id)
        this.trimTerminal()
      }
    } finally {
      this.signalTasks.delete(controller.signal)
      this.controllers.delete(task.id)
    }
  }

  private trimTerminal(): void {
    let seen = 0
    for (let index = 0; index < this.tasks.length;) {
      const task = this.tasks[index]
      if (task.status === 'queued' || task.status === 'running') { index += 1; continue }
      seen += 1
      if (seen <= MAX_TERMINAL_TASKS) { index += 1; continue }
      this.tasks.splice(index, 1)
    }
  }

  private forgetPending(localTaskId: string): void {
    this.remoteOf.delete(localTaskId)
    void this.hooks.removePending(localTaskId).catch(error => {
      this.hooks.recordFailure({ taskId: localTaskId, model: '', mode: '', message: error instanceof Error ? error.message : String(error), code: 'music-resume-cleanup-failed' })
    })
  }

  private publish(task: MusicTask): void {
    const snapshot = { ...task, request: { ...task.request } }
    for (const listener of this.listeners) {
      try { listener(snapshot) } catch { /* observers must not interrupt the pump */ }
    }
  }

  private summary(task: MusicTask): MusicTaskSummary {
    const audio = task.result?.audios?.[0]
    const entryId = task.result?.history?.[0]?.id
    const request = { ...task.request }
    delete request.referenceAudio
    return {
      id: task.id,
      request,
      status: task.status,
      createdAt: task.createdAt,
      ...task.startedAt === undefined ? {} : { startedAt: task.startedAt },
      ...task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt },
      ...task.error === undefined ? {} : { error: task.error },
      ...task.remoteTaskId === undefined ? {} : { remoteTaskId: task.remoteTaskId },
      ...task.resumedAt === undefined ? {} : { resumedAt: task.resumedAt },
      resultAvailable: task.result !== undefined,
      ...audio === undefined || audio.url === '' ? {} : { resultUrl: audio.url },
      ...audio === undefined ? {} : { resultAudio: audio },
      ...entryId === undefined ? {} : { resultEntryId: entryId },
      ...(task.result?.scoreAbc ?? '') === '' ? {} : { resultScoreAbc: task.result?.scoreAbc },
      ...(task.result?.historyError ?? '') === '' ? {} : { resultHistoryError: task.result?.historyError },
    }
  }
}
