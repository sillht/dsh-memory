/** Read-only Session eligibility projection for the Memory settings page. */

import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { MarkdownMemoryStore } from './memory-store.ts'
import {
  createMarkerConsolidationReceipt,
  type ConsolidationReceipt,
  type ConsolidationReceiptStore,
  type InChatConsolidationStore,
} from './consolidation-receipt.ts'
import { CONSOLIDATOR_VERSION, reviewIdOf } from './session-consolidator.ts'
import type {
  MemoryAgentRegistry,
  MemorySessionData,
  MemorySessionProjections,
  MemorySessionSnapshot,
  MemorySessionSnapshotPersistence,
} from './host-contracts.ts'
import type { SessionListResponse, SessionSummary } from './protocol.ts'
import { isConsolidationWorkerSessionId } from './consolidation-identity.ts'

export interface SessionCatalogPersistence extends MemorySessionSnapshotPersistence {
  inspect?(id: string, signal?: AbortSignal): Promise<{ readonly events: readonly unknown[] }>
}

/** Builds a stable candidate list without loading complete Session event logs. */
export class SessionCatalog {
  private readonly warnedTitleErrors = new Set<string>()

  constructor(
    private readonly store: MarkdownMemoryStore,
    private readonly persistence: SessionCatalogPersistence,
    private readonly agents: MemoryAgentRegistry,
    private readonly receipts?: ConsolidationReceiptStore,
    private readonly getProjections: () => {
      readonly live?: MemorySessionProjections
      readonly cached?: MemorySessionData
    } = () => ({}),
    private readonly excludeCwd: (cwd: string | undefined) => boolean = () => false,
    private readonly isArchived: (sessionId: string) => boolean = () => false,
    private readonly inChatStore?: InChatConsolidationStore,
    private readonly consolidatorVersion = CONSOLIDATOR_VERSION,
    private readonly warn?: (message: string) => void,
  ) {}

  /** Observe each snapshot twice and classify only unchanged, non-live Sessions as eligible. */
  async list(signal?: AbortSignal): Promise<SessionListResponse> {
    const first = await this.persistence.listSnapshots(signal)
    signal?.throwIfAborted()
    const second = await this.persistence.listSnapshots(signal)
    signal?.throwIfAborted()

    const secondById = groupById(second)
    const duplicateFirstIds = duplicateIds(first)
    const unique = uniqueById(first).filter(snapshot => !isConsolidationWorkerSessionId(snapshot.header.id)
      && snapshot.header.origin === undefined
      && !this.excludeCwd(snapshot.header.cwd)
      && !this.isArchived(snapshot.header.id))
    await this.promoteInChatMarkersIfReady(unique, secondById, duplicateFirstIds, signal)
    const latestReceipts = this.receipts?.latestBySourceSessions(new Map(
      unique.map(snapshot => [snapshot.header.id, snapshot.revision]),
    ))
    const workspaceRefs = new Map<string, ReturnType<MarkdownMemoryStore['workspaceReferenceForCwd']> | undefined>()
    const sessions = unique
      .map(snapshot => this.classify(
        snapshot,
        secondById,
        duplicateFirstIds,
        workspaceRefs,
        latestReceipts?.get(snapshot.header.id),
        this.readTitle(snapshot),
      ))
      .sort((left, right) => right.createdAt - left.createdAt || left.sessionId.localeCompare(right.sessionId, 'en'))
    return { available: true, sessions }
  }

  private classify(
    snapshot: MemorySessionSnapshot,
    secondById: ReadonlyMap<string, readonly MemorySessionSnapshot[]>,
    duplicateFirstIds: ReadonlySet<string>,
    workspaceRefs: Map<string, ReturnType<MarkdownMemoryStore['workspaceReferenceForCwd']> | undefined>,
    latestReceipt?: ConsolidationReceipt,
    title: string | null = null,
  ): SessionSummary {
    const workspace = cachedWorkspaceReference(this.store, snapshot.header.cwd, workspaceRefs)
    const base = {
      sessionId: snapshot.header.id,
      title,
      createdAt: snapshot.header.createdAt,
      workspaceId: workspace?.workspaceId ?? null,
      workspaceName: workspace?.displayName ?? null,
      latestReceipt: this.receiptSummary(snapshot, latestReceipt),
      ...(snapshot.header.isSeeded === true ? { forked: true } : {}),
    } as const
    if (this.agents.get(snapshot.header.id) !== undefined) {
      return { ...base, eligible: false, reason: 'live' }
    }
    if (snapshot.header.cwd === undefined) {
      return { ...base, eligible: false, reason: 'missing-cwd' }
    }

    if (workspace === undefined) return { ...base, eligible: false, reason: 'workspace-unavailable' }

    const matching = secondById.get(snapshot.header.id)
    if (duplicateFirstIds.has(snapshot.header.id)
      || matching?.length !== 1
      || matching[0]?.revision !== snapshot.revision) {
      return { ...base, eligible: false, reason: 'unstable' }
    }
    return { ...base, eligible: true, reason: null }
  }

  private readTitle(snapshot: MemorySessionSnapshot): string | null {
    const liveSession = this.agents.get(snapshot.header.id)?.session
    try {
      const projections = this.getProjections()
      let title: unknown
      if (liveSession !== undefined) {
        if (projections.live !== undefined && typeof projections.live.snapshot !== 'function') {
          this.warnOnce(
            'live-snapshot-missing',
            'dsh-memory: host sessionProjections.snapshot is unavailable; live Session titles cannot be read',
          )
          return null
        }
        title = projections.live?.snapshot(liveSession)?.values.title
      } else {
        if (projections.cached !== undefined && typeof projections.cached.getStatesFromCache !== 'function') {
          this.warnOnce(
            'cached-states-missing',
            'dsh-memory: host sessionData.getStatesFromCache is unavailable; cold Session titles cannot be read',
          )
          return null
        }
        title = projections.cached?.getStatesFromCache(
          snapshot.header,
          ['title'],
          { acceptLowerFormatVersion: true },
        )?.states.title
      }
      return typeof title === 'string' && title.trim() !== '' && !/[\r\n]/u.test(title) ? title : null
    } catch (error: unknown) {
      const source = liveSession !== undefined ? 'live' : 'cached'
      const detail = error instanceof Error ? error.message : String(error)
      this.warnOnce(
        `${source}-title-error`,
        `dsh-memory: failed to read ${source} Session title: ${detail}`,
      )
      return null
    }
  }

  private warnOnce(key: string, message: string): void {
    if (this.warnedTitleErrors.has(key)) return
    this.warnedTitleErrors.add(key)
    this.warn?.(message)
  }

  private receiptSummary(
    snapshot: MemorySessionSnapshot,
    receipt?: ConsolidationReceipt,
  ): SessionSummary['latestReceipt'] {
    if (receipt === undefined) return null
    return {
      reviewId: receipt.reviewId,
      state: receipt.state,
      attempt: receipt.attempts.at(-1)?.attempt ?? 0,
      current: receipt.sourceRevision === snapshot.revision,
      completedAt: receipt.completedAt ?? null,
    }
  }

  private async promoteInChatMarkersIfReady(
    unique: readonly MemorySessionSnapshot[],
    secondById: ReadonlyMap<string, readonly MemorySessionSnapshot[]>,
    duplicateFirstIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.inChatStore === undefined || this.receipts === undefined) return
    const markers = this.inChatStore.list()
    if (markers.size === 0) return

    for (const snapshot of unique) {
      signal?.throwIfAborted()
      const marker = markers.get(snapshot.header.id)
      if (marker === undefined) continue
      if (this.agents.get(snapshot.header.id) !== undefined) continue
      if (snapshot.header.cwd === undefined) continue
      const matching = secondById.get(snapshot.header.id)
      if (duplicateFirstIds.has(snapshot.header.id)
        || matching?.length !== 1
        || matching[0]?.revision !== snapshot.revision) {
        continue
      }
      let scope: ReturnType<MarkdownMemoryStore['scopeForCwd']>
      try {
        scope = this.store.scopeForCwd(snapshot.header.cwd)
      } catch {
        continue
      }
      if (scope.key !== marker.workspaceKey) {
        this.inChatStore.clear(snapshot.header.id, marker.recordedAt)
        continue
      }
      if (this.persistence.inspect !== undefined) {
        let hasSubsequentUserMessages = false
        try {
          const inspected = await this.persistence.inspect(snapshot.header.id, signal)
          hasSubsequentUserMessages = hasUserMessagesAfterLastMemoryUpdate(inspected.events, marker.recordedAt)
        } catch {
          // Leave marker intact on transient read errors so the next refresh can re-check.
          continue
        }
        if (hasSubsequentUserMessages) {
          if (this.agents.get(snapshot.header.id) === undefined) {
            this.inChatStore.clear(snapshot.header.id, marker.recordedAt)
          }
          continue
        }
      }
      const reviewId = reviewIdOf(this.consolidatorVersion, snapshot, scope.key)
      await this.receipts.withReviewLock(reviewId, async () => {
        if (this.receipts!.read(reviewId) !== undefined) {
          this.inChatStore!.clear(snapshot.header.id, marker.recordedAt)
          return
        }
        let workspace: Awaited<ReturnType<MarkdownMemoryStore['readWorkspace']>>
        try {
          workspace = await this.store.readWorkspace(scope)
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn?.(
            `dsh-memory: skipped in-chat promotion for Session ${snapshot.header.id} (unreadable Workspace ${scope.key}): ${message}`,
          )
          return
        }
        const receipt = createMarkerConsolidationReceipt({
          reviewId,
          consolidatorVersion: this.consolidatorVersion,
          sourceSessionId: snapshot.header.id,
          sourceRevision: snapshot.revision,
          workspaceKey: scope.key,
          workspaceRevision: workspace.revision,
          state: 'in-chat-committed',
        }, this.receipts!.timestamp())
        this.receipts!.write(receipt)
        this.inChatStore!.clear(snapshot.header.id, marker.recordedAt)
      })
    }
  }
}

function cachedWorkspaceReference(
  store: MarkdownMemoryStore,
  cwd: string | undefined,
  cache: Map<string, ReturnType<MarkdownMemoryStore['workspaceReferenceForCwd']> | undefined>,
): ReturnType<MarkdownMemoryStore['workspaceReferenceForCwd']> | undefined {
  if (cwd === undefined) return
  if (cache.has(cwd)) return cache.get(cwd)
  const resolved = workspaceReference(store, cwd)
  cache.set(cwd, resolved)
  return resolved
}

function workspaceReference(
  store: MarkdownMemoryStore,
  cwd?: string,
): ReturnType<MarkdownMemoryStore['workspaceReferenceForCwd']> | undefined {
  if (cwd === undefined) return
  try {
    const reference = store.workspaceReferenceForCwd(cwd)
    store.syncWorkspaceMetadata(cwd)
    return reference
  } catch {
    return
  }
}

function groupById(snapshots: readonly MemorySessionSnapshot[]): Map<string, MemorySessionSnapshot[]> {
  const grouped = new Map<string, MemorySessionSnapshot[]>()
  for (const snapshot of snapshots) {
    const values = grouped.get(snapshot.header.id) ?? []
    values.push(snapshot)
    grouped.set(snapshot.header.id, values)
  }
  return grouped
}

function duplicateIds(snapshots: readonly MemorySessionSnapshot[]): Set<string> {
  return new Set([...groupById(snapshots)].filter(([, values]) => values.length !== 1).map(([id]) => id))
}

/**
 * Determine whether the user continued sending messages after the latest successful
 * in-chat workspace `memory_update` call. Agent closing replies, `replace_global` calls,
 * failed tool calls, and system/compaction events are handled accurately.
 */
export function hasUserMessagesAfterLastMemoryUpdate(
  events: readonly unknown[],
  recordedAt?: string,
): boolean {
  const records: Record<string, unknown>[] = []
  for (const raw of events) {
    if (raw !== null && typeof raw === 'object') {
      records.push(raw as Record<string, unknown>)
    }
  }

  // Respect surfaceOp folding/rewind when present, matching consolidation-evidence.ts.
  const surfaceMessageEvents = records.filter(e =>
    (e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'tool/result')
    && typeof e.seq === 'number' && Number.isSafeInteger(e.seq))
  let effectiveSeqs: Set<number> | undefined
  if (surfaceMessageEvents.some(e => e.surfaceOp !== undefined)) {
    try {
      const folded = foldSurface(records as never[])
      effectiveSeqs = new Set(folded.nodes)
    } catch {
      effectiveSeqs = undefined
    }
  }

  const toolCalls = new Map<string, { readonly name: string; readonly scope?: 'workspace' | 'global' | undefined }>()
  let lastMemoryUpdateSeq: number | undefined
  const userMessageEvents: Array<{ readonly seq: number; readonly timestampMs?: number }> = []

  for (const event of records) {
    const seq = typeof event.seq === 'number' && Number.isSafeInteger(event.seq) ? event.seq : undefined
    const type = event.type
    const data = (event.data !== null && typeof event.data === 'object')
      ? event.data as Record<string, unknown>
      : undefined

    // 1. DSH persisted tool/call events (canonical format in real DSH logs).
    if (type === 'tool/call') {
      const callId = typeof data?.callId === 'string' ? data.callId : undefined
      const name = typeof data?.name === 'string' ? data.name : undefined
      if (callId !== undefined && name !== undefined) {
        toolCalls.set(callId, { name, scope: inferMemoryUpdateScopeFromArgs(data?.arguments) })
      }
      continue
    }

    // 2. Assistant message embedded tool-call blocks (fallback / synthetic logs).
    if (type === 'assistant/message') {
      const message = (data?.message !== null && typeof data?.message === 'object')
        ? data.message as Record<string, unknown>
        : undefined
      const content = Array.isArray(message?.content) ? message.content : []
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        const rec = block as Record<string, unknown>
        if (rec.type === 'tool-call' && typeof rec.id === 'string' && typeof rec.name === 'string') {
          toolCalls.set(rec.id, { name: rec.name, scope: inferMemoryUpdateScopeFromArgs(rec.arguments) })
        }
      }
      continue
    }

    if (type === 'tool/result' && seq !== undefined) {
      if (effectiveSeqs !== undefined && !effectiveSeqs.has(seq)) continue
      const message = (data?.message !== null && typeof data?.message === 'object')
        ? data.message as Record<string, unknown>
        : undefined
      if (data?.error !== undefined || message?.isError === true) continue
      const source = (message?.source !== null && typeof message?.source === 'object')
        ? message.source as Record<string, unknown>
        : undefined
      const callId = typeof source?.callId === 'string'
        ? source.callId
        : typeof message?.toolCallId === 'string'
          ? message.toolCallId
          : undefined
      const callInfo = callId === undefined ? undefined : toolCalls.get(callId)
      if (callInfo?.name === 'memory_update') {
        const resultScope = callInfo.scope ?? inferMemoryUpdateScopeFromResult(message?.content)
        if (resultScope === 'global') continue
        if (lastMemoryUpdateSeq === undefined || seq > lastMemoryUpdateSeq) {
          lastMemoryUpdateSeq = seq
        }
      }
      continue
    }

    if (type === 'user/message' && seq !== undefined) {
      if (effectiveSeqs !== undefined && !effectiveSeqs.has(seq)) continue
      const source = (data?.source !== null && typeof data?.source === 'object')
        ? data.source as Record<string, unknown>
        : undefined
      if (source?.kind === 'user') {
        const timestampMs = normalizeTimestampMs(event.timestamp)
        userMessageEvents.push(timestampMs === undefined ? { seq } : { seq, timestampMs })
      }
    }
  }

  if (lastMemoryUpdateSeq !== undefined) {
    return userMessageEvents.some(entry => entry.seq > lastMemoryUpdateSeq)
  }

  if (recordedAt !== undefined) {
    const recordedMs = Date.parse(recordedAt)
    if (Number.isFinite(recordedMs)) {
      return userMessageEvents.some(entry => entry.timestampMs !== undefined && entry.timestampMs > recordedMs)
    }
  }

  return false
}

function inferMemoryUpdateScopeFromArgs(rawArgs: unknown): 'workspace' | 'global' | undefined {
  let parsed: unknown = rawArgs
  if (typeof rawArgs === 'string') {
    try {
      parsed = JSON.parse(rawArgs)
    } catch {
      return undefined
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const change = (parsed as Record<string, unknown>).change
  if (change === null || typeof change !== 'object' || Array.isArray(change)) return undefined
  const action = (change as Record<string, unknown>).action
  if (action === 'update_workspace') return 'workspace'
  if (action === 'replace_global') return 'global'
  return undefined
}

function inferMemoryUpdateScopeFromResult(content: unknown): 'workspace' | 'global' | undefined {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const text = (block as Record<string, unknown>).text
    if (typeof text !== 'string') continue
    if (text.includes('"scope":"global"') || text.includes('"scope": "global"')) return 'global'
    if (text.includes('"scope":"workspace"') || text.includes('"scope": "workspace"')) return 'workspace'
  }
  return undefined
}

function normalizeTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function uniqueById(snapshots: readonly MemorySessionSnapshot[]): MemorySessionSnapshot[] {
  const unique = new Map<string, MemorySessionSnapshot>()
  for (const snapshot of snapshots) if (!unique.has(snapshot.header.id)) unique.set(snapshot.header.id, snapshot)
  return [...unique.values()]
}
