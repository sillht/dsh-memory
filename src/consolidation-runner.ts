/** Manual consolidation orchestration across preparation, worker, receipt, and commit. */

import { ConsolidationProposalError } from './consolidation-proposal.ts'
import {
  ConsolidationCommitCoordinator,
  createFailedConsolidationReceipt,
  createMarkerConsolidationReceipt,
  type ConsolidationCommitResult,
  type ConsolidationReceipt,
  type ConsolidationReceiptState,
  type ConsolidationReceiptStore,
  type InChatConsolidationStore,
} from './consolidation-receipt.ts'
import type { ConsolidationPlanReplay } from './consolidation-replay.ts'
import {
  ConsolidationEvidenceTooLargeError,
  ConsolidationProviderError,
  ConsolidationTimeoutError,
  ConsolidationWorkerError,
  ConsolidationWorkerRuntimeError,
  type ConsolidationWorkerConfig,
  type ConsolidationWorkerResult,
} from './consolidation-worker.ts'
import { workerSessionIdOf } from './consolidation-identity.ts'
import { SessionConsolidationError, type SessionConsolidator } from './session-consolidator.ts'
import type { MarkdownMemoryStore } from './memory-store.ts'
import type { ConsolidationDebugStore } from './consolidation-debug.ts'

export type ConsolidationRunOutcome = ConsolidationCommitResult['outcome']
  | 'skipped'
  | 'in-chat-committed'
  | 'cancelled'
  | 'timeout'
  | 'source-changed'
  | 'invalid-proposal'
  | 'provider-failed'
  | 'evidence-too-large'
  | 'internal-error'

export interface ConsolidationRunResult {
  readonly outcome: ConsolidationRunOutcome
  readonly recovered: boolean
  readonly receipt: ConsolidationReceipt
}

export interface ConsolidationWorkerDriver {
  readonly config: ConsolidationWorkerConfig
  run(input: Parameters<SessionConsolidator['planProposal']>[0], attempt: number, signal?: AbortSignal): Promise<ConsolidationWorkerResult>
}

/** Keep the review lock across the worker run and final commit barrier. */
export class SessionConsolidationRunner {
  constructor(
    private readonly consolidator: SessionConsolidator,
    private readonly worker: ConsolidationWorkerDriver,
    private readonly receipts: ConsolidationReceiptStore,
    private readonly commits: ConsolidationCommitCoordinator,
    private readonly replay: ConsolidationPlanReplay,
    private readonly memory: MarkdownMemoryStore,
    private readonly debug?: ConsolidationDebugStore,
    private readonly inChatStore?: InChatConsolidationStore,
  ) {}

  async run(
    sessionId: string,
    signal?: AbortSignal,
    options?: { readonly forceInChat?: boolean },
  ): Promise<ConsolidationRunResult> {
    const pending = this.receipts.listCommittingBySourceSession(sessionId)[0]
    if (pending !== undefined) {
      const recovered = await this.recoverPending(pending, signal)
      if (recovered !== undefined) return recovered
    }
    const input = await this.consolidator.prepare(sessionId, signal)
    return this.receipts.withReviewLock(input.reviewId, async () => {
      let existing = this.receipts.read(input.reviewId)
      if (existing?.state === 'committed'
        || existing?.state === 'no-change'
        || existing?.state === 'skipped'
        || (existing?.state === 'in-chat-committed' && options?.forceInChat !== true)) {
        this.inChatStore?.clear(sessionId)
        return { outcome: existing.state, recovered: true, receipt: existing }
      }
      if (existing?.state === 'committing') {
        if (input.workspace.revision === existing.plannedAfterRevision) {
          const completed: ConsolidationReceipt = {
            ...existing,
            state: 'committed',
            completedAt: this.receipts.timestamp(),
          }
          this.receipts.write(completed)
          this.inChatStore?.clear(sessionId)
          return { outcome: 'committed', recovered: true, receipt: completed }
        }
        const attempt = existing.attempts.at(-1)
        if (attempt !== undefined && attempt.workerSessionId !== null) {
          try {
            const plan = await this.replay.loadPlan(attempt.workerSessionId, input, signal)
            const recovered = await this.commits.commitWithinReviewLock({
              input,
              plan,
              attempt: attempt.attempt,
              workerSessionId: attempt.workerSessionId,
              workerConfig: { provider: attempt.provider, model: attempt.model },
              ...(signal === undefined ? {} : { signal }),
            })
            this.inChatStore?.clear(sessionId)
            return recovered
          } catch (cause: unknown) {
            if (this.worker.config.persistWorkerSessions && !isMissingWorkerSessionError(cause)) throw cause
            this.debug?.failure({ reviewId: existing.reviewId, attempt: attempt.attempt }, 'runner-ephemeral-recovery-fallback', cause)
          }
        } else if (this.worker.config.persistWorkerSessions) {
          this.debug?.record({ reviewId: existing.reviewId, attempt: attempt?.attempt ?? 0 }, 'runner-ephemeral-recovery-fallback', {
            reason: 'missing-worker-session-id',
          })
        }
        const aborted: ConsolidationReceipt = {
          ...existing,
          state: 'internal-error',
          completedAt: this.receipts.timestamp(),
        }
        this.receipts.write(aborted)
        existing = aborted
      }

      if (input.source.evidence.length === 0) {
        const attempt = nextAttempt(existing)
        const workerConfig = { ...this.worker.config }
        this.debug?.record({ reviewId: input.reviewId, attempt }, 'runner-attempt', {
          sourceSessionId: input.source.sessionId,
          provider: workerConfig.provider,
          model: workerConfig.model,
        })
        const plan = this.consolidator.planProposal(input, { outcome: 'no-change', changes: [] })
        const committed = await this.commits.commitWithinReviewLock({
          input,
          plan,
          attempt,
          workerSessionId: null,
          workerConfig,
          ...(signal === undefined ? {} : { signal }),
        })
        this.inChatStore?.clear(sessionId)
        return committed
      }

      const maxMalformedRetries = 1
      let priorReceipt = existing
      for (let retry = 0; ; retry += 1) {
        const attempt = nextAttempt(priorReceipt)
        const workerSessionId = workerSessionIdOf(input.reviewId, attempt)
        const workerConfig = { ...this.worker.config }
        const debugIdentity = { reviewId: input.reviewId, attempt }
        this.debug?.record(debugIdentity, 'runner-attempt', {
          sourceSessionId: input.source.sessionId,
          provider: workerConfig.provider,
          model: workerConfig.model,
          ...(retry > 0 ? { autoRetry: retry } : {}),
        })
        try {
          const produced = await this.worker.run(input, attempt, signal)
          if (produced.workerSessionId !== workerSessionId) {
            throw new SessionConsolidationRunError('worker-mismatch', 'worker returned an unexpected Session id')
          }
          try {
            const committed = await this.commits.commitWithinReviewLock({
              input,
              plan: produced.plan,
              attempt,
              workerSessionId,
              workerConfig,
              ...(signal === undefined ? {} : { signal }),
            })
            this.inChatStore?.clear(sessionId)
            return committed
          } catch (error: unknown) {
            if (this.receipts.read(input.reviewId)?.state === 'committing'
              || error instanceof SessionConsolidationError) throw error
            throw new SessionConsolidationRunError('commit-failed', 'consolidation commit failed before durable intent', { cause: error })
          }
        } catch (error: unknown) {
          const current = this.receipts.read(input.reviewId)
          if (current?.state === 'committing') throw error
          const state = classifyFailure(error, signal)
          this.debug?.failure(debugIdentity, `runner-${state}`, error)
          const receipt = createFailedConsolidationReceipt({
            input,
            attempt,
            workerSessionId,
            workerConfig,
            state,
          }, this.receipts.timestamp(), current ?? priorReceipt)
          this.receipts.write(receipt)
          if (state === 'provider-failed' && retry < maxMalformedRetries && isMalformedResponseFailure(error)) {
            this.debug?.record(debugIdentity, 'runner-malformed-retry', { nextAttempt: attempt + 1 })
            priorReceipt = receipt
            continue
          }
          return { outcome: state, recovered: false, receipt }
        }
      }
    })
  }

  /** Mark a stable Session as skipped for its current source revision without calling any model. */
  async skip(sessionId: string, signal?: AbortSignal): Promise<ConsolidationRunResult> {
    const pending = this.receipts.listCommittingBySourceSession(sessionId)[0]
    if (pending !== undefined) {
      throw new SessionConsolidationRunError('pending-recovery', 'cannot skip while a committing receipt is pending')
    }
    const input = await this.consolidator.prepare(sessionId, signal)
    return this.receipts.withReviewLock(input.reviewId, async () => {
      const existing = this.receipts.read(input.reviewId)
      if (existing?.state === 'committed'
        || existing?.state === 'no-change'
        || existing?.state === 'in-chat-committed'
        || existing?.state === 'skipped') {
        this.inChatStore?.clear(sessionId)
        return { outcome: existing.state, recovered: true, receipt: existing }
      }
      if (existing?.state === 'committing') {
        throw new SessionConsolidationRunError('pending-recovery', 'cannot skip while a committing receipt is pending')
      }
      const receipt = createMarkerConsolidationReceipt({
        reviewId: input.reviewId,
        consolidatorVersion: input.consolidatorVersion,
        sourceSessionId: input.source.sessionId,
        sourceRevision: input.source.revision,
        workspaceKey: input.workspace.scope.key,
        workspaceRevision: input.workspace.revision,
        state: 'skipped',
      }, this.receipts.timestamp())
      this.receipts.write(receipt)
      this.inChatStore?.clear(sessionId)
      return { outcome: 'skipped', recovered: false, receipt }
    })
  }

  /** Remove a pure skipped receipt for the Session's current revision so it can be consolidated again. */
  async unskip(sessionId: string, signal?: AbortSignal): Promise<{ readonly unskipped: boolean; readonly reviewId: string | null }> {
    const pending = this.receipts.listCommittingBySourceSession(sessionId)[0]
    if (pending !== undefined) {
      throw new SessionConsolidationRunError('pending-recovery', 'cannot unskip while a committing receipt is pending')
    }
    const input = await this.consolidator.prepare(sessionId, signal)
    return this.receipts.withReviewLock(input.reviewId, async () => {
      this.inChatStore?.clear(sessionId)
      const deleted = this.receipts.deleteSkipped(input.reviewId)
      return { unskipped: deleted, reviewId: deleted ? input.reviewId : null }
    })
  }

  private recoverPending(
    pending: ConsolidationReceipt,
    signal?: AbortSignal,
  ): Promise<ConsolidationRunResult | undefined> {
    return this.receipts.withReviewLock(pending.reviewId, async () => {
      signal?.throwIfAborted()
      const receipt = this.receipts.read(pending.reviewId)
      if (receipt === undefined) throw new SessionConsolidationRunError('pending-recovery', 'pending receipt disappeared')
      if (receipt.state === 'committed' || receipt.state === 'no-change' || receipt.state === 'target-conflict') {
        this.inChatStore?.clear(receipt.sourceSessionId)
        return { outcome: receipt.state, recovered: true, receipt }
      }
      if (receipt.state !== 'committing') {
        throw new SessionConsolidationRunError('pending-recovery', 'pending receipt changed to a non-recoverable state')
      }
      const target = this.memory.workspaceTargetForKey(receipt.workspaceKey)
      const workspace = await this.memory.readWorkspace(target)
      if (workspace.revision === receipt.plannedAfterRevision) {
        const completed: ConsolidationReceipt = {
          ...receipt,
          state: 'committed',
          completedAt: this.receipts.timestamp(),
        }
        this.receipts.write(completed)
        this.inChatStore?.clear(receipt.sourceSessionId)
        return { outcome: 'committed', recovered: true, receipt: completed }
      }
      const attempt = receipt.attempts.at(-1)
      if (attempt?.workerSessionId === undefined || attempt.workerSessionId === null) {
        this.debug?.record({ reviewId: receipt.reviewId, attempt: attempt?.attempt ?? 0 }, 'runner-ephemeral-recovery-fallback', {
          reason: 'missing-worker-session-id',
        })
        this.receipts.write({ ...receipt, state: 'internal-error', completedAt: this.receipts.timestamp() })
        return undefined
      }
      try {
        const plan = await this.replay.loadRecoveryPlan(attempt.workerSessionId, receipt, workspace, signal)
        const recovered = await this.commits.recoverReceiptWithinReviewLock(receipt, target, plan)
        this.inChatStore?.clear(receipt.sourceSessionId)
        return recovered
      } catch (cause: unknown) {
        if (this.worker.config.persistWorkerSessions && !isMissingWorkerSessionError(cause)) throw cause
        this.debug?.failure({ reviewId: receipt.reviewId, attempt: attempt.attempt }, 'runner-ephemeral-recovery-fallback', cause)
        this.receipts.write({ ...receipt, state: 'internal-error', completedAt: this.receipts.timestamp() })
        return undefined
      }
    })
  }
}

export type SessionConsolidationRunErrorCode = 'pending-recovery' | 'worker-mismatch' | 'commit-failed'

export class SessionConsolidationRunError extends Error {
  constructor(readonly code: SessionConsolidationRunErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SessionConsolidationRunError'
  }
}

function nextAttempt(receipt: ConsolidationReceipt | undefined): number {
  const latest = receipt?.attempts.at(-1)?.attempt ?? 0
  if (!Number.isSafeInteger(latest) || latest < 0 || latest >= Number.MAX_SAFE_INTEGER) {
    throw new SessionConsolidationRunError('worker-mismatch', 'receipt attempt history is invalid')
  }
  return latest + 1
}

function classifyFailure(
  error: unknown,
  signal: AbortSignal | undefined,
): Exclude<ConsolidationReceiptState, 'committing' | 'committed' | 'no-change' | 'skipped' | 'in-chat-committed' | 'target-conflict'> {
  if (signal?.aborted) return 'cancelled'
  if (error instanceof ConsolidationTimeoutError
    || (error instanceof DOMException && error.name === 'TimeoutError')
    || (error instanceof Error && error.name === 'TimeoutError')) {
    return 'timeout'
  }
  if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'
  if (error instanceof ConsolidationProposalError || error instanceof ConsolidationWorkerError) {
    return 'invalid-proposal'
  }
  if (error instanceof SessionConsolidationError) return 'source-changed'
  if (error instanceof SessionConsolidationRunError || error instanceof ConsolidationWorkerRuntimeError) return 'internal-error'
  if (error instanceof ConsolidationProviderError) return 'provider-failed'
  if (error instanceof ConsolidationEvidenceTooLargeError) return 'evidence-too-large'
  return 'internal-error'
}

const MALFORMED_JSON_PATTERN = /MALFORMED_RESPONSE|Expected .* in JSON|after property value in JSON|Unterminated string in JSON|Unexpected token .* in JSON/iu

const MISSING_WORKER_SESSION_PATTERN = /\bENOENT\b|not[- ]found|does not exist|no such file|unknown session/iu

function isMissingWorkerSessionError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 4) return false
  if (error instanceof SessionConsolidationError && error.code === 'not-found') return true
  if (typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (code === 'ENOENT' || code === 'not-found' || code === 'ERR_SESSION_NOT_FOUND') return true
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && MISSING_WORKER_SESSION_PATTERN.test(message)) return true
    if ('cause' in error) return isMissingWorkerSessionError((error as { cause?: unknown }).cause, depth + 1)
  }
  return typeof error === 'string' && MISSING_WORKER_SESSION_PATTERN.test(error)
}

function isMalformedResponseFailure(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 4) return false
  if (typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (code === 'MALFORMED_RESPONSE') return true
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && MALFORMED_JSON_PATTERN.test(message)) return true
    if ('cause' in error) return isMalformedResponseFailure((error as { cause?: unknown }).cause, depth + 1)
  }
  return typeof error === 'string' && MALFORMED_JSON_PATTERN.test(error)
}
