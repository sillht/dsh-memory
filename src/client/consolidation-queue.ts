/** Plugin-scoped serial queue for Session consolidation so closing Settings does not interrupt queued runs. */

import type { SessionConsolidateResponse } from '../protocol.ts'

export interface ConsolidationEnqueueOptions {
  readonly forceInChat?: boolean
}

export interface ConsolidationQueueRunner {
  consolidateSession(
    sessionId: string,
    signal?: AbortSignal,
    options?: ConsolidationEnqueueOptions,
  ): Promise<SessionConsolidateResponse>
}

export interface ConsolidationQueueSnapshot {
  readonly activeSessionId: string | undefined
  readonly queuedSessionIds: readonly string[]
  readonly results: Readonly<Record<string, SessionConsolidateResponse>>
  readonly errors: Readonly<Record<string, string>>
  readonly completedCount: number
}

/** In-memory serial consolidation queue living at Browser plugin scope. */
export class ConsolidationQueue {
  private activeSessionId: string | undefined
  private queuedSessionIds: string[] = []
  private readonly queuedOptions = new Map<string, ConsolidationEnqueueOptions>()
  private results: Record<string, SessionConsolidateResponse> = {}
  private errors: Record<string, string> = {}
  private completedCount = 0
  private draining = false
  private readonly listeners = new Set<() => void>()
  private snapshot: ConsolidationQueueSnapshot

  constructor(private readonly runner: ConsolidationQueueRunner) {
    this.snapshot = this.buildSnapshot()
  }

  getSnapshot = (): ConsolidationQueueSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  enqueue(sessionId: string, options?: ConsolidationEnqueueOptions): boolean {
    if (this.activeSessionId === sessionId || this.queuedSessionIds.includes(sessionId)) {
      return false
    }
    if (sessionId in this.results) {
      const nextResults = { ...this.results }
      delete nextResults[sessionId]
      this.results = nextResults
    }
    if (sessionId in this.errors) {
      const nextErrors = { ...this.errors }
      delete nextErrors[sessionId]
      this.errors = nextErrors
    }
    if (options !== undefined) this.queuedOptions.set(sessionId, options)
    else this.queuedOptions.delete(sessionId)
    this.queuedSessionIds = [...this.queuedSessionIds, sessionId]
    this.emit()
    if (!this.draining) {
      void this.drain()
    }
    return true
  }

  dequeue(sessionId: string): boolean {
    const index = this.queuedSessionIds.indexOf(sessionId)
    if (index === -1) return false
    this.queuedOptions.delete(sessionId)
    this.queuedSessionIds = [
      ...this.queuedSessionIds.slice(0, index),
      ...this.queuedSessionIds.slice(index + 1),
    ]
    this.emit()
    return true
  }

  clearQueued(): void {
    if (this.queuedSessionIds.length === 0) return
    this.queuedOptions.clear()
    this.queuedSessionIds = []
    this.emit()
  }

  recordResult(sessionId: string, result: SessionConsolidateResponse): void {
    if (sessionId in this.errors) {
      const nextErrors = { ...this.errors }
      delete nextErrors[sessionId]
      this.errors = nextErrors
    }
    this.results = { ...this.results, [sessionId]: result }
    this.emit()
  }

  clearFeedback(sessionId: string): void {
    if (!(sessionId in this.results) && !(sessionId in this.errors)) return
    const nextResults = { ...this.results }
    const nextErrors = { ...this.errors }
    delete nextResults[sessionId]
    delete nextErrors[sessionId]
    this.results = nextResults
    this.errors = nextErrors
    this.emit()
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queuedSessionIds.length > 0) {
        const [nextSessionId, ...rest] = this.queuedSessionIds
        if (nextSessionId === undefined) break
        const nextOptions = this.queuedOptions.get(nextSessionId)
        this.queuedOptions.delete(nextSessionId)
        this.queuedSessionIds = rest
        this.activeSessionId = nextSessionId
        this.emit()
        try {
          const result = await this.runner.consolidateSession(nextSessionId, undefined, nextOptions)
          this.results = { ...this.results, [nextSessionId]: result }
        } catch (cause: unknown) {
          this.errors = {
            ...this.errors,
            [nextSessionId]: cause instanceof Error ? cause.message : String(cause),
          }
        } finally {
          this.activeSessionId = undefined
          this.completedCount += 1
          this.emit()
        }
      }
    } finally {
      this.draining = false
      if (this.queuedSessionIds.length > 0) {
        void this.drain()
      }
    }
  }

  private buildSnapshot(): ConsolidationQueueSnapshot {
    return {
      activeSessionId: this.activeSessionId,
      queuedSessionIds: this.queuedSessionIds,
      results: this.results,
      errors: this.errors,
      completedCount: this.completedCount,
    }
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot()
    for (const listener of this.listeners) {
      listener()
    }
  }
}
