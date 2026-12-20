/** Host-resident offline speech queue: concurrency 2, cancellable, browser-polled. */

import { randomUUID } from 'node:crypto'
import type { SpeechGenerateRequest, SpeechGenerateResult, SpeechTask, SpeechTaskSummary } from './protocol.ts'
import type { PendingSpeechTask } from './voice-store.ts'

const MAX_TERMINAL_TASKS = 100

export interface SpeechQueueHooks {
  readPending: () => Promise<PendingSpeechTask[]>
  writePending: (entry: PendingSpeechTask) => Promise<void>
  removePending: (localTaskId: string) => Promise<void>
  recordFailure?: (input: { taskId: string; message: string; code: string }) => void
}

export class SpeechTaskQueue {
  private readonly tasks: SpeechTask[] = []
  private readonly controllers = new Map<string, AbortController>()
  private running = 0

  private restoreOnce: Promise<{ restored: number; error?: string }> | undefined

  constructor(
    private readonly run: (request: SpeechGenerateRequest, signal: AbortSignal) => Promise<SpeechGenerateResult>,
    private readonly concurrency = 2,
    private readonly hooks?: SpeechQueueHooks,
  ) {}

  /**
   * Restore tasks whose host process exited while their synchronous speech POST
   * was in flight. There is no remote id to resume, so they become explicit
   * possibly-charged unknown rows rather than disappearing or being repaid.
   */
  restorePending(): Promise<{ restored: number; error?: string }> {
    this.restoreOnce ??= this.restorePendingOnce()
    return this.restoreOnce
  }

  private async restorePendingOnce(): Promise<{ restored: number; error?: string }> {
    if (this.hooks === undefined) return { restored: 0 }
    let rows: PendingSpeechTask[]
    try {
      rows = await this.hooks.readPending()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.hooks.recordFailure?.({ taskId: '', message, code: 'speech-pending-read-failed' })
      return { restored: 0, error: message }
    }
    let restored = 0
    const cleanupIds: string[] = []
    for (const row of rows) {
      const existing = this.tasks.find(task => task.id === row.localTaskId)
      // The first browser poll often happens while this very process still owns
      // the task. That row is a live crash sentinel, not an orphan: deleting it
      // here would silently remove the exact restart protection it represents.
      if (existing !== undefined && (existing.status === 'queued' || existing.status === 'running')) continue
      if (existing === undefined) {
        this.tasks.unshift({
          id: row.localTaskId,
          request: { ...row.request },
          status: 'unknown',
          createdAt: row.createdAt,
          finishedAt: Date.now(),
          error: '宿主在语音合成进行中退出；结果未知，请先查看历史，以免重复生成',
        })
        restored += 1
      }
      cleanupIds.push(row.localTaskId)
    }
    for (const localTaskId of cleanupIds) {
      try { await this.hooks.removePending(localTaskId) } catch (error) {
        this.hooks.recordFailure?.({ taskId: localTaskId, message: error instanceof Error ? error.message : String(error), code: 'speech-pending-cleanup-failed' })
      }
    }
    return { restored }
  }

  submit(request: SpeechGenerateRequest): SpeechTask {
    const task: SpeechTask = { id: randomUUID(), request: { ...request }, status: 'queued', createdAt: Date.now() }
    this.tasks.unshift(task)
    this.drain()
    return this.snapshot(task)
  }

  list(): SpeechTask[] { return this.tasks.map(task => this.snapshot(task)) }

  summaries(limit = 100): SpeechTaskSummary[] {
    const active = this.tasks.filter(task => task.status === 'queued' || task.status === 'running')
    const terminal = this.tasks.filter(task => task.status !== 'queued' && task.status !== 'running').slice(0, limit)
    return [...active, ...terminal].map(task => this.summary(task))
  }

  get(id: string): SpeechTask | undefined {
    const task = this.tasks.find(row => row.id === id)
    return task === undefined ? undefined : this.snapshot(task)
  }

  /**
   * Cancel a queued task, or abort a running one.
   *
   * Speech has no upstream task id. Once a running POST is aborted there is no
   * way to prove the gateway did not finish and charge it, so the row becomes
   * `unknown` rather than pretending cancellation is a refund.
   */
  cancel(id: string): SpeechTask | undefined {
    const task = this.tasks.find(row => row.id === id)
    if (task === undefined) return undefined
    if (task.status === 'queued') {
      task.status = 'cancelled'
      task.finishedAt = Date.now()
    } else if (task.status === 'running') {
      task.status = 'unknown'
      task.error = '已请求取消；语音请求可能已发送到网关，结果未知，请先查看历史，以免重复生成'
      task.finishedAt = Date.now()
      this.controllers.get(id)?.abort()
    }
    this.trimTerminal()
    this.forgetPending(id)
    this.drain()
    return this.snapshot(task)
  }

  retry(id: string): SpeechTask | undefined {
    const previous = this.tasks.find(row => row.id === id)
    // Unknown outcomes are deliberately never auto-resubmitted; the user may
    // only start a fresh task after reading the possibly-charged warning.
    if (previous === undefined || previous.status === 'unknown') return undefined
    return this.submit(previous.request)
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

  private async runTask(task: SpeechTask): Promise<void> {
    task.status = 'running'
    task.startedAt = Date.now()
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    try {
      // Write the crash sentinel before the first chargeable POST. Speech is a
      // synchronous endpoint with no upstream task id, so this row is the only
      // evidence a later host process can use to avoid silent money loss.
      if (this.hooks !== undefined) {
        try {
          await this.hooks.writePending({ localTaskId: task.id, createdAt: task.createdAt, request: { ...task.request } })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.hooks.recordFailure?.({ taskId: task.id, message, code: 'speech-pending-write-failed' })
          throw new Error(`语音任务保护状态写入失败，未提交网关：${message}`)
        }
      }
      const result = await this.run(task.request, controller.signal)
      if (task.status === 'running') {
        task.status = 'completed'
        task.result = result
        task.finishedAt = Date.now()
      }
      this.forgetPending(task.id)
    } catch (error) {
      if (task.status === 'running') {
        const unknown = error !== null && typeof error === 'object' && (error as { unknownOutcome?: unknown }).unknownOutcome === true
        task.status = unknown ? 'unknown' : 'failed'
        task.error = unknown
          ? `结果未知，请先查看历史，以免重复生成：${error instanceof Error ? error.message : String(error)}`
          : error instanceof Error ? error.message : String(error)
        task.finishedAt = Date.now()
      }
      this.forgetPending(task.id)
    } finally {
      this.controllers.delete(task.id)
      this.trimTerminal()
    }
  }

  private forgetPending(localTaskId: string): void {
    if (this.hooks === undefined) return
    void this.hooks.removePending(localTaskId).catch(error => {
      this.hooks?.recordFailure?.({ taskId: localTaskId, message: error instanceof Error ? error.message : String(error), code: 'speech-pending-cleanup-failed' })
    })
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

  private summary(task: SpeechTask): SpeechTaskSummary {
    return {
      id: task.id,
      request: { ...task.request },
      status: task.status,
      createdAt: task.createdAt,
      ...task.startedAt === undefined ? {} : { startedAt: task.startedAt },
      ...task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt },
      ...task.error === undefined ? {} : { error: task.error },
      resultAvailable: task.result !== undefined,
      ...task.result === undefined ? {} : { resultAudios: task.result.audios },
      ...task.result?.history?.[0]?.id === undefined ? {} : { resultEntryId: task.result.history[0].id },
      ...(task.result?.historyError ?? '') === '' ? {} : { resultHistoryError: task.result?.historyError },
    }
  }

  private snapshot(task: SpeechTask): SpeechTask {
    return { ...task, request: { ...task.request }, ...task.result === undefined ? {} : { result: task.result } }
  }
}
