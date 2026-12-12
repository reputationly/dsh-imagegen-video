/** Host-resident offline speech queue: concurrency 2, cancellable, browser-polled. */

import { randomUUID } from 'node:crypto'
import type { SpeechGenerateRequest, SpeechGenerateResult, SpeechTask, SpeechTaskSummary } from './protocol.ts'

const MAX_TERMINAL_TASKS = 100

export class SpeechTaskQueue {
  private readonly tasks: SpeechTask[] = []
  private readonly controllers = new Map<string, AbortController>()
  private running = 0

  constructor(
    private readonly run: (request: SpeechGenerateRequest, signal: AbortSignal) => Promise<SpeechGenerateResult>,
    private readonly concurrency = 2,
  ) {}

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
      task.error = '已请求取消；语音请求可能已发送到网关，结果未知，可能已扣费'
      task.finishedAt = Date.now()
      this.controllers.get(id)?.abort()
    }
    this.trimTerminal()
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
      const result = await this.run(task.request, controller.signal)
      if (task.status === 'running') {
        task.status = 'completed'
        task.result = result
        task.finishedAt = Date.now()
      }
    } catch (error) {
      if (task.status === 'running') {
        const unknown = error !== null && typeof error === 'object' && (error as { unknownOutcome?: unknown }).unknownOutcome === true
        task.status = unknown ? 'unknown' : 'failed'
        task.error = unknown
          ? `结果未知，可能已扣费：${error instanceof Error ? error.message : String(error)}`
          : error instanceof Error ? error.message : String(error)
        task.finishedAt = Date.now()
      }
    } finally {
      this.controllers.delete(task.id)
      this.trimTerminal()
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
