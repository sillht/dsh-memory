/** Read-only Session eligibility projection for the Memory settings page. */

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

/** Builds a stable candidate list without loading complete Session event logs. */
export class SessionCatalog {
  private readonly warnedTitleErrors = new Set<string>()

  constructor(
    private readonly store: MarkdownMemoryStore,
    private readonly persistence: MemorySessionSnapshotPersistence,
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
        this.inChatStore.clear(snapshot.header.id)
        continue
      }
      const reviewId = reviewIdOf(this.consolidatorVersion, snapshot, scope.key)
      await this.receipts.withReviewLock(reviewId, async () => {
        if (this.receipts!.read(reviewId) !== undefined) {
          this.inChatStore!.clear(snapshot.header.id)
          return
        }
        const workspace = await this.store.readWorkspace(scope)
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
        this.inChatStore!.clear(snapshot.header.id)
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

function uniqueById(snapshots: readonly MemorySessionSnapshot[]): MemorySessionSnapshot[] {
  const unique = new Map<string, MemorySessionSnapshot>()
  for (const snapshot of snapshots) if (!unique.has(snapshot.header.id)) unique.set(snapshot.header.id, snapshot)
  return [...unique.values()]
}
