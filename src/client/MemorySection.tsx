/** Settings section for Workspace Memory, Session Consolidation, Global Memory, and preferences. */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ConsolidationQueue, type ConsolidationEnqueueOptions } from './consolidation-queue.ts'
import { ensureMemoryStyles, memorySectionCss } from './styles.ts'
import type {
  GlobalMemoryView,
  GlobalReplaceResponse,
  MemoryRevision,
  MemoryStatus,
  SessionIneligibleReason,
  SessionConsolidateResponse,
  SessionUnskipResponse,
  SessionListResponse,
  SessionReceiptState,
  SessionSummary,
  ConsolidationModelCatalogResponse,
  ConsolidationModelSelectResponse,
  WorkspaceId,
  WorkspaceCommitChange,
  WorkspaceCommitPayload,
  WorkspaceCommitResponse,
  WorkspaceListResponse,
  WorkspaceRecordView,
  WorkspaceReadResponse,
} from '../protocol.ts'
import type { MemoryLocaleKey, MemoryTranslate } from './locales.ts'

/** Host operations used by the Settings component. */
export interface MemoryApi {
  status(signal?: AbortSignal): Promise<MemoryStatus>
  readGlobal(signal?: AbortSignal): Promise<GlobalMemoryView>
  replaceGlobal(input: { expectedRevision: MemoryRevision; content: string }, signal?: AbortSignal): Promise<GlobalReplaceResponse>
  listWorkspaces(signal?: AbortSignal): Promise<WorkspaceListResponse>
  readWorkspace(workspaceId: WorkspaceId, signal?: AbortSignal): Promise<WorkspaceReadResponse>
  commitWorkspace(input: WorkspaceCommitPayload, signal?: AbortSignal): Promise<WorkspaceCommitResponse>
  listSessions(signal?: AbortSignal): Promise<SessionListResponse>
  consolidateSession(
    sessionId: string,
    signal?: AbortSignal,
    options?: ConsolidationEnqueueOptions,
  ): Promise<SessionConsolidateResponse>
  skipSession(sessionId: string, signal?: AbortSignal): Promise<SessionConsolidateResponse>
  unskipSession(sessionId: string, signal?: AbortSignal): Promise<SessionUnskipResponse>
  readModels(signal?: AbortSignal): Promise<ConsolidationModelCatalogResponse>
  selectModel(input: {
    expectedRevision: MemoryRevision
    provider: string
    model: string
    debugEnabled: boolean
    persistWorkerSessions?: boolean
  }, signal?: AbortSignal): Promise<ConsolidationModelSelectResponse>
}

/** Settings slot injection assembled by the Browser Cordis entry. */
export interface MemorySectionInjected {
  readonly api: MemoryApi
  readonly loopback: boolean
  readonly t: MemoryTranslate
  readonly queue?: ConsolidationQueue
}

export type MemoryTab = 'workspaces' | 'sessions' | 'global' | 'settings'
type Tab = MemoryTab
type ErrorState =
  | { readonly kind: 'global-conflict' }
  | { readonly kind: 'workspace-conflict' }
  | { readonly kind: 'settings-conflict' }
  | { readonly kind: 'message'; readonly value: string }

/** Whether the active tab has unsaved edits that a Refresh action would overwrite. */
export function isCurrentTabDirty(
  tab: MemoryTab,
  dirty: { readonly workspaces: boolean; readonly global: boolean; readonly settings: boolean },
): boolean {
  if (tab === 'workspaces') return dirty.workspaces
  if (tab === 'global') return dirty.global
  if (tab === 'settings') return dirty.settings
  return false
}

/** Return the local debug log path only when an actual attempt log file exists. */
export function resolveDebugLogPath(
  cardResult: SessionConsolidateResponse | undefined,
  statusRoot?: string,
): string | undefined {
  if (cardResult === undefined || !cardResult.debugLoggingEnabled) return undefined
  if (cardResult.debugLogPath !== undefined && cardResult.debugLogPath !== '') {
    return cardResult.debugLogPath
  }
  if (cardResult.attempt < 1) return undefined
  const root = statusRoot ?? '$DSH_HOME/memory'
  const sep = root.includes('\\') ? '\\' : '/'
  return `${root}${sep}debug${sep}${cardResult.reviewId}${sep}attempt-${cardResult.attempt}.jsonl`
}

export interface WorkspaceDraftRecord extends WorkspaceRecordView {
  readonly draftId: string
  readonly originalName?: string
}

export type WorkspaceDraftIssue = 'name' | 'duplicate-name' | 'description' | 'content'

export interface SessionWorkspaceGroup {
  readonly key: string
  readonly workspaceId: WorkspaceId | null
  readonly workspaceName: string | null
  readonly sessions: SessionSummary[]
}

const CJK_CHAR_PATTERN = /[\u3400-\u9FFF\uF900-\uFAFF]/gu

/** Estimate approximate LLM token count without bundling model-specific tokenizers. */
export function estimateTokens(text: string): number {
  const trimmed = text.trim()
  if (trimmed === '') return 0
  const cjkMatches = trimmed.match(CJK_CHAR_PATTERN)
  const cjkCount = cjkMatches === null ? 0 : cjkMatches.length
  const otherCount = trimmed.length - cjkCount
  return cjkCount + Math.ceil(otherCount / 4)
}

/** Format an approximate token count compactly (e.g. 520 or 1.4k). */
export function formatApproxTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens)
  return `${(tokens / 1000).toFixed(1)}k`
}

/** Format a Session timestamp as a compact local date and minute. */
export function formatSessionCreatedAt(createdAt: number): string {
  const date = new Date(createdAt)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Whether the current stable Session revision already has a successful terminal review. */
export function sessionIsConsolidated(session: SessionSummary): boolean {
  if (!session.eligible || session.latestReceipt?.current !== true) return false
  return session.latestReceipt.state === 'committed'
    || session.latestReceipt.state === 'no-change'
    || session.latestReceipt.state === 'in-chat-committed'
}

/** Whether the current stable Session revision was consolidated in live chat. */
export function sessionIsInChatConsolidated(session: SessionSummary): boolean {
  return session.eligible
    && session.latestReceipt?.current === true
    && session.latestReceipt.state === 'in-chat-committed'
}

/** Whether the current stable Session revision was explicitly skipped by the user. */
export function sessionIsSkipped(session: SessionSummary): boolean {
  return session.eligible
    && session.latestReceipt?.current === true
    && session.latestReceipt.state === 'skipped'
}

export type SessionFailureKind = 'too-large' | 'timeout' | 'provider-failed' | 'failed'

/** Classify a current failed consolidation receipt for badge and actionable guidance rendering. */
export function sessionFailureKind(session: SessionSummary): SessionFailureKind | undefined {
  if (!session.eligible || session.latestReceipt?.current !== true) return undefined
  switch (session.latestReceipt.state) {
    case 'evidence-too-large': return 'too-large'
    case 'timeout': return 'timeout'
    case 'provider-failed': return 'provider-failed'
    case 'invalid-proposal':
    case 'internal-error':
      return 'failed'
    default:
      return undefined
  }
}

export type SessionBadgeTone = 'accent' | 'success' | 'warn' | 'error' | 'neutral'

export interface SessionStatusBadge {
  readonly labelKey: MemoryLocaleKey
  readonly tone: SessionBadgeTone
}

/** Resolve the status badge label and tone for a Session card across all receipt states. */
export function resolveSessionStatusBadge(session: SessionSummary): SessionStatusBadge {
  if (sessionIsInChatConsolidated(session)) {
    return { labelKey: 'sessionInChatConsolidated', tone: 'neutral' }
  }
  if (sessionIsConsolidated(session)) {
    return { labelKey: 'sessionConsolidated', tone: 'success' }
  }
  if (sessionIsSkipped(session)) {
    return { labelKey: 'sessionSkipped', tone: 'neutral' }
  }
  const failureKind = sessionFailureKind(session)
  if (failureKind === 'too-large') return { labelKey: 'sessionBadgeTooLarge', tone: 'warn' }
  if (failureKind === 'timeout') return { labelKey: 'sessionBadgeTimeout', tone: 'warn' }
  if (failureKind === 'provider-failed') return { labelKey: 'sessionBadgeProviderFailed', tone: 'error' }
  if (failureKind === 'failed') return { labelKey: 'sessionBadgeFailed', tone: 'error' }
  if (session.eligible && session.latestReceipt?.current === true) {
    switch (session.latestReceipt.state) {
      case 'committing':
        return { labelKey: 'sessionStateCommitting', tone: 'warn' }
      case 'cancelled':
        return { labelKey: 'sessionStateCancelled', tone: 'neutral' }
      case 'source-changed':
        return { labelKey: 'sessionStateSourceChanged', tone: 'warn' }
      case 'target-conflict':
        return { labelKey: 'sessionStateTargetConflict', tone: 'warn' }
      default:
        break
    }
  }
  if (session.eligible) {
    return { labelKey: 'sessionEligible', tone: 'accent' }
  }
  return { labelKey: sessionReasonKey(session.reason!), tone: 'neutral' }
}

const UNASSIGNED_SESSION_WORKSPACE = 'unassigned'

let workspaceDraftSequence = 0

function draftsFrom(records: readonly WorkspaceRecordView[]): WorkspaceDraftRecord[] {
  return records.map(record => ({ ...record, draftId: `existing:${record.name}`, originalName: record.name }))
}

/** Build one deterministic delete-then-put batch from the editable Workspace draft. */
export function buildWorkspaceChanges(
  original: readonly WorkspaceRecordView[],
  drafts: readonly WorkspaceDraftRecord[],
): WorkspaceCommitChange[] {
  const originalByName = new Map(original.map(record => [record.name, record]))
  const retainedNames = new Set(drafts
    .filter(draft => draft.originalName !== undefined && draft.originalName === draft.name)
    .map(draft => draft.originalName as string))
  const deletes: WorkspaceCommitChange[] = original
    .filter(record => !retainedNames.has(record.name))
    .map(record => ({ action: 'delete' as const, name: record.name }))
    .sort((left, right) => left.action === 'delete' && right.action === 'delete'
      ? left.name.localeCompare(right.name, 'en')
      : 0)
  const puts: WorkspaceCommitChange[] = drafts
    .filter((draft) => {
      const previous = draft.originalName === undefined ? undefined : originalByName.get(draft.originalName)
      return previous === undefined
        || previous.name !== draft.name
        || previous.description !== draft.description
        || previous.type !== draft.type
        || previous.content !== draft.content
    })
    .map(({ name, description, type, content }) => ({
      action: 'put' as const,
      record: { name, description, type, content },
    }))
    .sort((left, right) => left.action === 'put' && right.action === 'put'
      ? left.record.name.localeCompare(right.record.name, 'en')
      : 0)
  return [...deletes, ...puts]
}

/** Return the first client-side issue that prevents a valid Workspace batch. */
export function workspaceDraftIssue(drafts: readonly WorkspaceDraftRecord[]): WorkspaceDraftIssue | undefined {
  const names = new Set<string>()
  for (const draft of drafts) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(draft.name)) return 'name'
    if (names.has(draft.name)) return 'duplicate-name'
    names.add(draft.name)
    if (draft.description.trim() === '' || /[\r\n]/u.test(draft.description)) return 'description'
    if (draft.content.trim() === '') return 'content'
  }
}

/** Group newest-first Session summaries by opaque Workspace identity, preserving an unassigned bucket. */
export function groupSessionsByWorkspace(sessions: readonly SessionSummary[]): SessionWorkspaceGroup[] {
  const groups = new Map<string, SessionWorkspaceGroup>()
  for (const session of sessions) {
    const key = session.workspaceId ?? UNASSIGNED_SESSION_WORKSPACE
    const current = groups.get(key)
    if (current === undefined) {
      groups.set(key, {
        key,
        workspaceId: session.workspaceId,
        workspaceName: session.workspaceName,
        sessions: [session],
      })
    } else {
      current.sessions.push(session)
    }
  }
  return [...groups.values()].sort((left, right) => {
    if (left.workspaceId === null) return right.workspaceId === null ? 0 : 1
    if (right.workspaceId === null) return -1
    const byName = left.workspaceName!.localeCompare(right.workspaceName!, 'en')
    return byName === 0 ? left.workspaceId.localeCompare(right.workspaceId, 'en') : byName
  })
}

/** Toggle expansion state for one Workspace memory draft card without mutating the input set. */
export function toggleExpandedDraftId(expanded: ReadonlySet<string>, draftId: string): Set<string> {
  const next = new Set(expanded)
  if (next.has(draftId)) next.delete(draftId)
  else next.add(draftId)
  return next
}

/** Return true only when at least one draft exists and every draft is currently expanded. */
export function areAllDraftsExpanded(
  drafts: readonly Pick<WorkspaceDraftRecord, 'draftId'>[],
  expanded: ReadonlySet<string>,
): boolean {
  return drafts.length > 0 && drafts.every(draft => expanded.has(draft.draftId))
}

function ChevronIcon(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6 3.5L10.5 8L6 12.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SaveStatusBadge(props: { readonly dirty: boolean; readonly t: MemoryTranslate }): React.JSX.Element {
  return (
    <span className="dsh-mem-save-badge" data-dirty={String(props.dirty)}>
      <span className="dsh-mem-save-dot" />
      <span>{props.dirty ? props.t('unsaved') : props.t('saved')}</span>
    </span>
  )
}

/** Render status plus Workspaces, Sessions, Global, and Settings tabs aligned with DSH theme tokens. */
export function MemorySection(props: MemorySectionInjected): React.JSX.Element {
  const { t } = props
  const [tab, setTab] = useState<Tab>('workspaces')
  const [status, setStatus] = useState<MemoryStatus>()
  const [global, setGlobal] = useState<GlobalMemoryView>()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [workspaceBusy, setWorkspaceBusy] = useState(false)
  const [workspaces, setWorkspaces] = useState<WorkspaceListResponse['workspaces']>([])
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<WorkspaceId>()
  const [workspace, setWorkspace] = useState<WorkspaceReadResponse>()
  const [workspaceDrafts, setWorkspaceDrafts] = useState<WorkspaceDraftRecord[]>([])
  const [indexExpanded, setIndexExpanded] = useState(false)
  const [expandedDraftIds, setExpandedDraftIds] = useState<ReadonlySet<string>>(() => new Set())
  const [sessionBusy, setSessionBusy] = useState(false)
  const [sessions, setSessions] = useState<SessionListResponse>()
  const [selectedSessionWorkspaceKey, setSelectedSessionWorkspaceKey] = useState<string>()
  const [pendingSkipSessionId, setPendingSkipSessionId] = useState<string>()
  const [skipActionKind, setSkipActionKind] = useState<'skip' | 'unskip'>()
  const fallbackQueue = useMemo(() => new ConsolidationQueue(props.api), [props.api])
  const queue = props.queue ?? fallbackQueue
  const queueState = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot)
  const lastCompletedRef = useRef(queueState.completedCount)
  const pendingSessionsRefreshRef = useRef(false)
  const pendingWorkspacesRefreshRef = useRef(false)
  const [modelBusy, setModelBusy] = useState(false)
  const [modelCatalog, setModelCatalog] = useState<ConsolidationModelCatalogResponse>()
  const [modelProvider, setModelProvider] = useState('')
  const [modelName, setModelName] = useState('')
  const [debugEnabled, setDebugEnabled] = useState(false)
  const [persistWorkerSessions, setPersistWorkerSessions] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [error, setError] = useState<ErrorState>()

  const globalDirty = global !== undefined && draft !== global.content
  const approxGlobalTokens = useMemo(() => estimateTokens(global?.content ?? ''), [global?.content])
  const workspaceChanges = workspace === undefined ? [] : buildWorkspaceChanges(workspace.records, workspaceDrafts)
  const workspaceDirty = workspaceChanges.length > 0
  const draftIssue = workspaceDraftIssue(workspaceDrafts)
  const sessionWorkspaceGroups = groupSessionsByWorkspace(sessions?.sessions ?? [])
  const selectedSessionWorkspace = sessionWorkspaceGroups.find(group => group.key === selectedSessionWorkspaceKey)
    ?? sessionWorkspaceGroups[0]
  const selectedModelProvider = modelCatalog?.providers.find(provider => provider.id === modelProvider)
  const settingsDirty = modelCatalog !== undefined && (
    modelProvider !== modelCatalog.selection.provider
    || modelName !== modelCatalog.selection.model
    || debugEnabled !== modelCatalog.debugEnabled
    || persistWorkerSessions !== (modelCatalog.persistWorkerSessions ?? false)
  )
  const currentTabDirty = isCurrentTabDirty(tab, {
    workspaces: workspaceDirty,
    global: globalDirty,
    settings: settingsDirty,
  })

  useEffect(() => {
    ensureMemoryStyles()
    return () => {
      if (copyTimerRef.current !== undefined) {
        globalThis.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const refreshStatus = useCallback(async (signal?: AbortSignal): Promise<void> => {
    if (!props.loopback) return
    try {
      const nextStatus = await props.api.status(signal)
      setStatus(nextStatus)
    } catch {
      // Keep existing status on background refresh failures.
    }
  }, [props.api, props.loopback])

  const refresh = useCallback(async (signal?: AbortSignal, clearError = true) => {
    if (!props.loopback) return
    setBusy(true)
    if (clearError) setError(undefined)
    try {
      const [nextStatus, nextGlobal] = await Promise.all([
        props.api.status(signal),
        props.api.readGlobal(signal),
      ])
      setStatus(nextStatus)
      setGlobal(nextGlobal)
      setDraft(nextGlobal.content)
    } catch (cause: unknown) {
      if (!signal?.aborted) setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      if (!signal?.aborted) setBusy(false)
    }
  }, [props.api, props.loopback])

  const readWorkspace = async (workspaceId: WorkspaceId, signal?: AbortSignal): Promise<void> => {
    setSelectedWorkspaceId(workspaceId)
    setWorkspace(undefined)
    setIndexExpanded(false)
    setExpandedDraftIds(new Set())
    setWorkspaceBusy(true)
    setError(undefined)
    try {
      const next = await props.api.readWorkspace(workspaceId, signal)
      setWorkspace(next)
      setWorkspaceDrafts(draftsFrom(next.records))
    } catch (cause: unknown) {
      if (!signal?.aborted) setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      if (!signal?.aborted) setWorkspaceBusy(false)
    }
  }

  const refreshWorkspaces = useCallback(async (signal?: AbortSignal, preferredId?: WorkspaceId, clearError = true): Promise<void> => {
    if (!props.loopback) return
    pendingWorkspacesRefreshRef.current = false
    setWorkspaceBusy(true)
    if (clearError) setError(undefined)
    try {
      const result = await props.api.listWorkspaces(signal)
      setWorkspaces(result.workspaces)
      const target = result.workspaces.find(entry => entry.workspaceId === preferredId)
        ?? result.workspaces[0]
      if (target === undefined) {
        setSelectedWorkspaceId(undefined)
        setWorkspace(undefined)
        setWorkspaceDrafts([])
        setIndexExpanded(false)
        setExpandedDraftIds(new Set())
      } else {
        setSelectedWorkspaceId(target.workspaceId)
        setWorkspace(undefined)
        setWorkspaceDrafts([])
        setIndexExpanded(false)
        setExpandedDraftIds(new Set())
        const next = await props.api.readWorkspace(target.workspaceId, signal)
        setWorkspace(next)
        setWorkspaceDrafts(draftsFrom(next.records))
      }
    } catch (cause: unknown) {
      if (!signal?.aborted) setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      if (!signal?.aborted) setWorkspaceBusy(false)
    }
  }, [props.api, props.loopback])

  useEffect(() => {
    const controller = new AbortController()
    setError(undefined)
    void refresh(controller.signal, false)
    void refreshWorkspaces(controller.signal, undefined, false)
    return () => { controller.abort() }
  }, [refresh, refreshWorkspaces])

  const saveGlobal = async (): Promise<void> => {
    if (global === undefined || !globalDirty) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await props.api.replaceGlobal({ expectedRevision: global.revision, content: draft })
      if (result.status === 'conflict') {
        setError({ kind: 'global-conflict' })
        return
      }
      await refresh()
    } catch (cause: unknown) {
      setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setBusy(false)
    }
  }

  const refreshSessions = useCallback(async (signal?: AbortSignal, clearError = true): Promise<void> => {
    pendingSessionsRefreshRef.current = false
    setSessionBusy(true)
    if (clearError) setError(undefined)
    try {
      const next = await props.api.listSessions(signal)
      const groups = groupSessionsByWorkspace(next.sessions)
      setSessions(next)
      setSelectedSessionWorkspaceKey(current => groups.some(group => group.key === current)
        ? current
        : groups[0]?.key)
    } catch (cause: unknown) {
      if (!signal?.aborted) setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      if (!signal?.aborted) setSessionBusy(false)
    }
  }, [props.api])

  useEffect(() => {
    if (queueState.completedCount === lastCompletedRef.current) return
    lastCompletedRef.current = queueState.completedCount
    void refreshStatus()
    if (tab === 'sessions') {
      void refreshSessions()
    } else {
      pendingSessionsRefreshRef.current = true
    }
    if (tab === 'workspaces' && !workspaceDirty) {
      void refreshWorkspaces(undefined, selectedWorkspaceId, false)
    } else {
      pendingWorkspacesRefreshRef.current = true
    }
  }, [queueState.completedCount, refreshSessions, refreshStatus, refreshWorkspaces, selectedWorkspaceId, tab, workspaceDirty])

  const consolidateSession = (sessionId: string, options?: ConsolidationEnqueueOptions): void => {
    setError(undefined)
    queue.enqueue(sessionId, options)
  }

  const cancelQueuedSession = (sessionId: string): void => {
    queue.dequeue(sessionId)
  }

  const skipSession = async (sessionId: string): Promise<void> => {
    setPendingSkipSessionId(sessionId)
    setSkipActionKind('skip')
    setError(undefined)
    try {
      const result = await props.api.skipSession(sessionId)
      queue.recordResult(sessionId, result)
      await refreshSessions()
    } catch (cause: unknown) {
      setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setPendingSkipSessionId(undefined)
      setSkipActionKind(undefined)
    }
  }

  const unskipSession = async (sessionId: string): Promise<void> => {
    setPendingSkipSessionId(sessionId)
    setSkipActionKind('unskip')
    setError(undefined)
    try {
      await props.api.unskipSession(sessionId)
      queue.clearFeedback(sessionId)
      await refreshSessions()
    } catch (cause: unknown) {
      setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setPendingSkipSessionId(undefined)
      setSkipActionKind(undefined)
    }
  }

  const refreshModels = async (signal?: AbortSignal, clearError = true): Promise<void> => {
    setModelBusy(true)
    if (clearError) setError(undefined)
    try {
      const catalog = await props.api.readModels(signal)
      setModelCatalog(catalog)
      setModelProvider(catalog.selection.provider)
      setModelName(catalog.selection.model)
      setDebugEnabled(catalog.debugEnabled)
      setPersistWorkerSessions(catalog.persistWorkerSessions ?? false)
    } catch (cause: unknown) {
      if (!signal?.aborted) setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      if (!signal?.aborted) setModelBusy(false)
    }
  }

  const saveSettings = async (): Promise<void> => {
    if (modelCatalog === undefined || modelProvider === '' || modelName === '' || !settingsDirty) return
    setModelBusy(true)
    setError(undefined)
    try {
      const result = await props.api.selectModel({
        expectedRevision: modelCatalog.revision,
        provider: modelProvider,
        model: modelName,
        debugEnabled,
        persistWorkerSessions,
      })
      if (result.status === 'conflict') {
        setError({ kind: 'settings-conflict' })
        return
      }
      await refreshModels()
    } catch (cause: unknown) {
      setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setModelBusy(false)
    }
  }

  const changeTab = (next: Tab): void => {
    setTab(next)
    setError(undefined)
    if (
      next === 'workspaces'
      && tab !== 'workspaces'
      && !workspaceDirty
      && (workspaces.length === 0 || pendingWorkspacesRefreshRef.current)
    ) {
      pendingWorkspacesRefreshRef.current = false
      void refreshWorkspaces(undefined, selectedWorkspaceId)
    }
    if (
      next === 'sessions'
      && tab !== 'sessions'
      && (sessions === undefined || pendingSessionsRefreshRef.current)
    ) {
      pendingSessionsRefreshRef.current = false
      void refreshSessions()
    }
    if (next === 'settings' && tab !== 'settings' && modelCatalog === undefined) void refreshModels()
  }

  const refreshVisible = async (): Promise<void> => {
    if (currentTabDirty) return
    setError(undefined)
    if (globalDirty) {
      await refreshStatus()
    } else {
      await refresh(undefined, false)
    }
    if (tab === 'workspaces' && !workspaceDirty) await refreshWorkspaces(undefined, selectedWorkspaceId, false)
    if (tab === 'sessions') await refreshSessions(undefined, false)
    if (tab === 'settings' && !settingsDirty) await refreshModels(undefined, false)
  }

  const updateWorkspaceDraft = (
    draftId: string,
    update: Partial<Pick<WorkspaceDraftRecord, 'name' | 'description' | 'type' | 'content'>>,
  ): void => {
    setWorkspaceDrafts(current => current.map(record => record.draftId === draftId ? { ...record, ...update } : record))
  }

  const addWorkspaceRecord = (): void => {
    const names = new Set(workspaceDrafts.map(record => record.name))
    let suffix = 1
    let name = 'new-memory'
    while (names.has(name)) {
      suffix += 1
      name = `new-memory-${suffix}`
    }
    workspaceDraftSequence += 1
    const nextDraftId = `new:${workspaceDraftSequence}`
    setWorkspaceDrafts(current => [...current, {
      draftId: nextDraftId,
      name,
      description: '',
      type: 'project',
      content: '',
    }])
    setExpandedDraftIds(current => {
      const next = new Set(current)
      next.add(nextDraftId)
      return next
    })
  }

  const toggleAllWorkspaceRecords = (): void => {
    if (areAllDraftsExpanded(workspaceDrafts, expandedDraftIds)) {
      setExpandedDraftIds(new Set())
    } else {
      setExpandedDraftIds(new Set(workspaceDrafts.map(record => record.draftId)))
    }
  }

  const discardWorkspaceChanges = (): void => {
    if (workspace === undefined) return
    setWorkspaceDrafts(draftsFrom(workspace.records))
    setExpandedDraftIds(new Set())
    setError(undefined)
  }

  const saveWorkspace = async (): Promise<void> => {
    if (workspace === undefined || workspaceChanges.length === 0 || draftIssue !== undefined) return
    setWorkspaceBusy(true)
    setError(undefined)
    try {
      const result = await props.api.commitWorkspace({
        workspaceId: workspace.workspaceId,
        expectedRevision: workspace.revision,
        changes: workspaceChanges,
      })
      if (result.status === 'conflict') {
        setError({ kind: 'workspace-conflict' })
        return
      }
      await refreshWorkspaces(undefined, workspace.workspaceId)
    } catch (cause: unknown) {
      setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setWorkspaceBusy(false)
    }
  }

  const copyRootPath = async (): Promise<void> => {
    if (status?.root === undefined) return
    const clipboard = globalThis.navigator?.clipboard
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') return
    try {
      await clipboard.writeText(status.root)
      setCopiedPath(true)
      if (copyTimerRef.current !== undefined) {
        globalThis.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = globalThis.setTimeout(() => {
        copyTimerRef.current = undefined
        setCopiedPath(false)
      }, 1600)
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  }

  if (!props.loopback) {
    return (
      <section className="dsh-mem-page">
        <h2 className="dsh-mem-title">{t('title')}</h2>
        <p>{t('loopbackOnly')}</p>
      </section>
    )
  }

  const allRecordsExpanded = areAllDraftsExpanded(workspaceDrafts, expandedDraftIds)

  return (
    <section className="dsh-mem-page">
      <header className="dsh-mem-header">
        <div className="dsh-mem-header-left">
          <h2 className="dsh-mem-title">{t('title')}</h2>
          <span className="dsh-mem-status-line">
            <span className="dsh-mem-status-dot" />
            <span>{status === undefined ? t('loading') : t('enabled')}</span>
            <span>·</span>
            <span>{t('workspaceSummaryCount', { count: status?.workspaceCount ?? 0 })}</span>
            <span>·</span>
            <span>{t('globalApproxTokens', { count: formatApproxTokens(approxGlobalTokens) })}</span>
          </span>
        </div>
        <button
          type="button"
          className="dsh-mem-btn-text"
          disabled={busy || workspaceBusy || sessionBusy || modelBusy || currentTabDirty}
          onClick={() => { void refreshVisible() }}
        >
          {t('refresh')}
        </button>
      </header>

      <nav className="dsh-mem-tabs" aria-label={t('sections')}>
        {(['workspaces', 'sessions', 'global', 'settings'] as const).map(id => (
          <button
            key={id}
            type="button"
            className="dsh-mem-tab"
            data-active={String(tab === id)}
            onClick={() => { changeTab(id) }}
          >
            {t(`${id}Tab`)}
          </button>
        ))}
      </nav>

      {error === undefined ? null : (
        <p role="alert" className="dsh-mem-alert">
          {error.kind === 'global-conflict'
            ? t('conflict')
            : error.kind === 'workspace-conflict'
              ? t('workspaceConflict')
              : error.kind === 'settings-conflict'
                ? t('settingsConflict')
                : error.value}
        </p>
      )}

      {tab === 'workspaces' ? (
        <div className="dsh-mem-section">
          {workspaces.length > 0 ? (
            <div className="dsh-mem-pills" role="tablist" aria-label={t('workspaceList')}>
              {workspaces.map(entry => (
                <button
                  key={entry.workspaceId}
                  type="button"
                  role="tab"
                  aria-selected={entry.workspaceId === selectedWorkspaceId}
                  className="dsh-mem-pill"
                  data-active={String(entry.workspaceId === selectedWorkspaceId)}
                  disabled={workspaceBusy || workspaceDirty}
                  onClick={() => {
                    if (entry.workspaceId === selectedWorkspaceId) return
                    void readWorkspace(entry.workspaceId)
                  }}
                >
                  <span className="dsh-mem-pill-name">{entry.displayName}</span>
                  <span className="dsh-mem-pill-count">{entry.recordCount}</span>
                </button>
              ))}
            </div>
          ) : null}

          {workspaceDirty && draftIssue !== undefined ? (
            <p role="alert" className="dsh-mem-warn">
              {draftIssue === 'name'
                ? t('workspaceInvalidName')
                : draftIssue === 'duplicate-name'
                  ? t('workspaceDuplicateName')
                  : draftIssue === 'description'
                    ? t('workspaceInvalidDescription')
                    : t('workspaceInvalidContent')}
            </p>
          ) : null}

          {workspaceBusy && workspace === undefined ? (
            <div className="dsh-mem-box">
              <div className="dsh-mem-empty">{t('loading')}</div>
            </div>
          ) : workspace === undefined ? (
            <div className="dsh-mem-box">
              <div className="dsh-mem-empty">{t('workspaceEmpty')}</div>
            </div>
          ) : (
            <>
              <div className="dsh-mem-box">
                <div className="dsh-mem-row dsh-mem-toolbar">
                  <div className="dsh-mem-toolbar-left">
                    <button
                      type="button"
                      className="dsh-mem-btn-text"
                      data-active={String(indexExpanded)}
                      aria-expanded={indexExpanded}
                      onClick={() => { setIndexExpanded(current => !current) }}
                    >
                      {indexExpanded ? t('hideIndex') : t('viewIndex')}
                    </button>
                    {workspaceDrafts.length > 0 ? (
                      <button
                        type="button"
                        className="dsh-mem-btn-text"
                        disabled={workspaceBusy}
                        onClick={toggleAllWorkspaceRecords}
                      >
                        {allRecordsExpanded ? t('collapseAll') : t('expandAll')}
                      </button>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="dsh-mem-btn"
                    disabled={workspaceBusy}
                    onClick={addWorkspaceRecord}
                  >
                    {t('addRecord')}
                  </button>
                </div>

                {indexExpanded ? (
                  <div className="dsh-mem-row dsh-mem-index-drawer">
                    <div className="dsh-mem-index-heading">{t('workspaceIndex')} (MEMORY.md)</div>
                    {workspace.index.trim() === '' ? '—' : workspace.index}
                  </div>
                ) : null}

                {workspaceDrafts.length === 0 ? (
                  <div className="dsh-mem-empty">{t('workspaceNoRecords')}</div>
                ) : (
                  workspaceDrafts.map(record => {
                    const isExpanded = expandedDraftIds.has(record.draftId)
                    return (
                      <div key={record.draftId} className="dsh-mem-row">
                        <div className="dsh-mem-record-head">
                          <button
                            type="button"
                            className="dsh-mem-record-toggle"
                            aria-expanded={isExpanded}
                            onClick={() => { setExpandedDraftIds(current => toggleExpandedDraftId(current, record.draftId)) }}
                          >
                            <span className="dsh-mem-record-name">{record.name || t('newRecord')}</span>
                            {!isExpanded && record.description.trim() !== '' ? (
                              <span className="dsh-mem-record-desc">{record.description}</span>
                            ) : null}
                          </button>
                          <div className="dsh-mem-record-right">
                            <span className="dsh-mem-tag">{record.type}</span>
                            {isExpanded ? (
                              <button
                                type="button"
                                className="dsh-mem-btn-danger"
                                disabled={workspaceBusy}
                                onClick={() => {
                                  setWorkspaceDrafts(current => current.filter(item => item.draftId !== record.draftId))
                                  setExpandedDraftIds(current => {
                                    const next = new Set(current)
                                    next.delete(record.draftId)
                                    return next
                                  })
                                }}
                              >
                                {t('deleteRecord')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="dsh-mem-chevron-btn"
                              data-expanded={String(isExpanded)}
                              aria-expanded={isExpanded}
                              aria-label={record.name || t('newRecord')}
                              onClick={() => { setExpandedDraftIds(current => toggleExpandedDraftId(current, record.draftId)) }}
                            >
                              <ChevronIcon />
                            </button>
                          </div>
                        </div>

                        {isExpanded ? (
                          <div className="dsh-mem-record-body">
                            <div className="dsh-mem-field-grid">
                              <label className="dsh-mem-field">
                                <span className="dsh-mem-field-label">{t('recordName')}</span>
                                <input
                                  className="dsh-mem-input dsh-mem-input-mono"
                                  disabled={workspaceBusy}
                                  value={record.name}
                                  onChange={event => { updateWorkspaceDraft(record.draftId, { name: event.target.value }) }}
                                />
                              </label>
                              <label className="dsh-mem-field">
                                <span className="dsh-mem-field-label">{t('recordType')}</span>
                                <select
                                  className="dsh-mem-input"
                                  disabled={workspaceBusy}
                                  value={record.type}
                                  onChange={event => {
                                    updateWorkspaceDraft(record.draftId, { type: event.target.value as WorkspaceDraftRecord['type'] })
                                  }}
                                >
                                  <option value="project">project</option>
                                  <option value="feedback">feedback</option>
                                  <option value="reference">reference</option>
                                </select>
                              </label>
                            </div>
                            <label className="dsh-mem-field">
                              <span className="dsh-mem-field-label">{t('recordDescription')}</span>
                              <input
                                className="dsh-mem-input"
                                disabled={workspaceBusy}
                                value={record.description}
                                onChange={event => { updateWorkspaceDraft(record.draftId, { description: event.target.value }) }}
                              />
                            </label>
                            <label className="dsh-mem-field">
                              <span className="dsh-mem-field-label">{t('recordContent')}</span>
                              <textarea
                                className="dsh-mem-textarea"
                                spellCheck={false}
                                disabled={workspaceBusy}
                                value={record.content}
                                onChange={event => { updateWorkspaceDraft(record.draftId, { content: event.target.value }) }}
                              />
                            </label>
                          </div>
                        ) : null}
                      </div>
                    )
                  })
                )}
              </div>

              <div className="dsh-mem-footer" data-dirty={String(workspaceDirty)}>
                <SaveStatusBadge dirty={workspaceDirty} t={t} />
                <div className="dsh-mem-footer-actions">
                  {workspaceDirty ? (
                    <button
                      type="button"
                      className="dsh-mem-btn-text"
                      disabled={workspaceBusy}
                      onClick={discardWorkspaceChanges}
                    >
                      {t('discardChanges')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="dsh-mem-btn-accent"
                    disabled={workspaceBusy || !workspaceDirty || draftIssue !== undefined}
                    onClick={() => { void saveWorkspace() }}
                  >
                    {t('saveWorkspace')}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      ) : tab === 'sessions' ? (
        <div className="dsh-mem-section">
          {sessionWorkspaceGroups.length > 0 ? (
            <div className="dsh-mem-pills" role="tablist" aria-label={t('sessionWorkspaceList')}>
              {sessionWorkspaceGroups.map(group => (
                <button
                  key={group.key}
                  type="button"
                  role="tab"
                  aria-selected={group.key === selectedSessionWorkspace?.key}
                  className="dsh-mem-pill"
                  data-active={String(group.key === selectedSessionWorkspace?.key)}
                  onClick={() => { setSelectedSessionWorkspaceKey(group.key) }}
                >
                  <span className="dsh-mem-pill-name">{group.workspaceName ?? t('sessionWorkspaceUnassigned')}</span>
                  <span className="dsh-mem-pill-count">{group.sessions.length}</span>
                </button>
              ))}
            </div>
          ) : null}

          {sessionBusy && sessions === undefined ? (
            <div className="dsh-mem-box">
              <div className="dsh-mem-empty">{t('loading')}</div>
            </div>
          ) : sessions?.available === false ? (
            <p className="dsh-mem-warn">{t('sessionUnavailable')}</p>
          ) : selectedSessionWorkspace === undefined ? (
            <div className="dsh-mem-box">
              <div className="dsh-mem-empty">{t('sessionEmpty')}</div>
            </div>
          ) : (
            <div className="dsh-mem-box">
              <div className="dsh-mem-row dsh-mem-toolbar">
                <span className="dsh-mem-setting-label">
                  {t('sessionCandidates')}
                  <span className="dsh-mem-setting-help dsh-mem-setting-help-inline">
                    {t('sessionCandidateHelp')}
                  </span>
                </span>
                {queueState.queuedSessionIds.length > 0 ? (
                  <button
                    type="button"
                    className="dsh-mem-btn-text"
                    onClick={() => { queue.clearQueued() }}
                  >
                    {t('sessionQueueClear', { count: queueState.queuedSessionIds.length })}
                  </button>
                ) : null}
              </div>

              {selectedSessionWorkspace.sessions.map(session => {
                const isConsolidating = queueState.activeSessionId === session.sessionId
                const queueIndex = queueState.queuedSessionIds.indexOf(session.sessionId)
                const queuePosition = queueIndex >= 0 ? queueIndex + 1 : 0
                const isSkipBusy = pendingSkipSessionId === session.sessionId
                const cardResult = queueState.results[session.sessionId]
                const cardError = queueState.errors[session.sessionId]

                const isInChat = sessionIsInChatConsolidated(session)
                const isConsolidated = sessionIsConsolidated(session)
                const isSkipped = sessionIsSkipped(session)
                const failureKind = sessionFailureKind(session)

                const statusBadge = resolveSessionStatusBadge(session)
                const statusLabel = t(statusBadge.labelKey)
                const statusTone = statusBadge.tone
                const debugLogPath = resolveDebugLogPath(cardResult, status?.root)

                const guidanceText = failureKind === 'too-large'
                  ? t('sessionGuideTooLarge')
                  : failureKind === 'timeout'
                    ? t('sessionGuideTimeout')
                    : failureKind === 'provider-failed'
                      ? t('sessionGuideProviderFailed')
                      : failureKind === 'failed'
                        ? t('sessionGuideFailed')
                        : undefined
                const guidanceTone = failureKind === 'too-large' || failureKind === 'timeout' ? 'warn' : 'error'

                const receiptSummary = session.latestReceipt === null
                  ? t('sessionNoReceipt')
                  : session.latestReceipt.current
                    ? t('sessionReceiptCurrent', { state: t(sessionReceiptStateKey(session.latestReceipt.state)) })
                    : t('sessionReceiptOlder', { state: t(sessionReceiptStateKey(session.latestReceipt.state)) })

                const liveResultText = cardResult === undefined
                  || (session.latestReceipt !== null && !session.latestReceipt.current)
                  ? undefined
                  : cardResult.recovered
                    ? t('sessionConsolidationRecovered', { state: t(sessionReceiptStateKey(cardResult.status)) })
                    : cardResult.status === 'committed'
                      ? t('sessionConsolidationCommitted', { count: cardResult.changeCount })
                      : cardResult.status === 'no-change'
                        ? t('sessionConsolidationNoChange')
                        : t('sessionConsolidationResult', { state: t(sessionReceiptStateKey(cardResult.status)) })

                return (
                  <article key={session.sessionId} className="dsh-mem-row dsh-mem-session-row">
                    <div className="dsh-mem-session-main">
                      <div className="dsh-mem-session-title-row">
                        <span className="dsh-mem-session-title" title={session.sessionId}>
                          {session.title ?? t('sessionUntitled')}
                        </span>
                        {session.forked === true ? <span className="dsh-mem-tag">{t('sessionForked')}</span> : null}
                        <span className="dsh-mem-tag" data-tone={statusTone}>{statusLabel}</span>
                      </div>
                      <div className="dsh-mem-session-meta">
                        <span>{formatSessionCreatedAt(session.createdAt)}</span>
                        <span>·</span>
                        <span>{liveResultText ?? receiptSummary}</span>
                        {debugLogPath !== undefined ? (
                          <span className="dsh-mem-mono">
                            {t('sessionDebugLog', { path: debugLogPath })}
                          </span>
                        ) : null}
                      </div>
                      {guidanceText !== undefined ? (
                        <p className="dsh-mem-session-guidance" data-tone={guidanceTone}>{guidanceText}</p>
                      ) : null}
                      {cardError !== undefined ? <p role="alert" className="dsh-mem-alert">{cardError}</p> : null}
                    </div>

                    {session.eligible && (!isConsolidated || isInChat) ? (
                      <div className="dsh-mem-session-actions">
                        {isInChat ? (
                          queuePosition > 0 ? (
                            <button
                              type="button"
                              className="dsh-mem-btn"
                              onClick={() => { cancelQueuedSession(session.sessionId) }}
                            >
                              {t('sessionQueuedCancel', { position: queuePosition })}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="dsh-mem-btn"
                              disabled={isConsolidating || isSkipBusy}
                              onClick={() => { consolidateSession(session.sessionId, { forceInChat: true }) }}
                            >
                              {isConsolidating ? t('sessionConsolidating') : t('sessionReconsolidate')}
                            </button>
                          )
                        ) : isSkipped ? (
                          <button
                            type="button"
                            className="dsh-mem-btn"
                            disabled={isSkipBusy}
                            onClick={() => { void unskipSession(session.sessionId) }}
                          >
                            {isSkipBusy && skipActionKind === 'unskip' ? t('sessionUnskipping') : t('sessionUnskip')}
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={failureKind === 'too-large' ? 'dsh-mem-btn' : 'dsh-mem-btn-text'}
                              disabled={isConsolidating || queuePosition > 0 || isSkipBusy}
                              onClick={() => { void skipSession(session.sessionId) }}
                            >
                              {isSkipBusy && skipActionKind === 'skip' ? t('sessionSkipping') : t('sessionSkip')}
                            </button>
                            {queuePosition > 0 ? (
                              <button
                                type="button"
                                className="dsh-mem-btn"
                                onClick={() => { cancelQueuedSession(session.sessionId) }}
                              >
                                {t('sessionQueuedCancel', { position: queuePosition })}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className={failureKind === 'too-large' ? 'dsh-mem-btn-text' : 'dsh-mem-btn-accent'}
                                disabled={isConsolidating || isSkipBusy}
                                onClick={() => { consolidateSession(session.sessionId) }}
                              >
                                {isConsolidating
                                  ? t('sessionConsolidating')
                                  : failureKind !== undefined
                                    ? t('sessionRetry')
                                    : t('sessionConsolidate')}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </div>
          )}
        </div>
      ) : tab === 'global' ? (
        <div className="dsh-mem-section">
          <div className="dsh-mem-box">
            <div className="dsh-mem-row dsh-mem-setting-row">
              <div className="dsh-mem-setting-text">
                <label htmlFor="dsh-memory-global" className="dsh-mem-setting-label">GLOBAL.md</label>
                <span className="dsh-mem-setting-help">{t('globalHelp')}</span>
              </div>
            </div>
            <textarea
              id="dsh-memory-global"
              className="dsh-mem-global-editor"
              spellCheck={false}
              disabled={busy}
              value={draft}
              onChange={event => { setDraft(event.target.value) }}
            />
          </div>
          <div className="dsh-mem-footer" data-dirty={String(globalDirty)}>
            <SaveStatusBadge dirty={globalDirty} t={t} />
            <button
              type="button"
              className="dsh-mem-btn-accent"
              disabled={busy || global === undefined || !globalDirty}
              onClick={() => { void saveGlobal() }}
            >
              {t('saveGlobal')}
            </button>
          </div>
        </div>
      ) : (
        <div className="dsh-mem-section">
          {modelCatalog?.available === false ? <p className="dsh-mem-warn">{t('modelCatalogUnavailable')}</p> : null}
          {modelCatalog?.available === true && modelCatalog.providers.length === 0 ? (
            <p className="dsh-mem-warn">{t('modelCatalogEmpty')}</p>
          ) : null}
          {modelCatalog?.failures.map(failure => (
            <p key={failure.provider} className="dsh-mem-warn">
              {t('modelCatalogFailure', { provider: failure.provider, message: failure.message })}
            </p>
          ))}

          {modelBusy && modelCatalog === undefined ? (
            <div className="dsh-mem-box">
              <div className="dsh-mem-empty">{t('loading')}</div>
            </div>
          ) : (
          <div className="dsh-mem-box">
            <div className="dsh-mem-row dsh-mem-setting-row">
              <label htmlFor="dsh-memory-provider" className="dsh-mem-setting-label">{t('modelProvider')}</label>
              <select
                id="dsh-memory-provider"
                className="dsh-mem-select-borderless"
                value={modelProvider}
                disabled={modelBusy || modelCatalog?.available !== true}
                onChange={(event) => {
                  const provider = event.target.value
                  setModelProvider(provider)
                  setModelName(modelCatalog?.providers.find(entry => entry.id === provider)?.models[0]?.id ?? '')
                }}
              >
                {!modelCatalog?.providers.some(provider => provider.id === modelProvider) ? (
                  <option value={modelProvider}>{modelProvider || '—'}</option>
                ) : null}
                {modelCatalog?.providers.map(provider => (
                  <option key={provider.id} value={provider.id}>{provider.name} ({provider.id})</option>
                ))}
              </select>
            </div>

            <div className="dsh-mem-row dsh-mem-setting-row">
              <label htmlFor="dsh-memory-model" className="dsh-mem-setting-label">{t('modelName')}</label>
              <select
                id="dsh-memory-model"
                className="dsh-mem-select-borderless"
                value={modelName}
                disabled={modelBusy || modelCatalog?.available !== true}
                onChange={event => { setModelName(event.target.value) }}
              >
                {!selectedModelProvider?.models.some(model => model.id === modelName) ? (
                  <option value={modelName}>{modelName || '—'}</option>
                ) : null}
                {selectedModelProvider?.models.map(model => (
                  <option key={model.id} value={model.id}>{model.name} ({model.id})</option>
                ))}
              </select>
            </div>

            <div className="dsh-mem-row dsh-mem-setting-row">
              <div className="dsh-mem-setting-text">
                <span className="dsh-mem-setting-label">{t('debugEnabled')}</span>
                <span className="dsh-mem-setting-help">{t('debugHelp')}</span>
                {debugEnabled ? (
                  <span className="dsh-mem-setting-help dsh-mem-mono">
                    {t('debugLocation', {
                      path: status === undefined
                        ? '$DSH_HOME/memory/debug'
                        : `${status.root}${status.root.includes('\\') ? '\\' : '/'}debug`,
                    })}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={debugEnabled}
                aria-label={t('debugEnabled')}
                className="dsh-mem-switch"
                data-checked={String(debugEnabled)}
                disabled={modelBusy || modelCatalog === undefined}
                onClick={() => { setDebugEnabled(current => !current) }}
              />
            </div>

            <div className="dsh-mem-row dsh-mem-setting-row">
              <div className="dsh-mem-setting-text">
                <span className="dsh-mem-setting-label">{t('persistWorkerSessionsEnabled')}</span>
                <span className="dsh-mem-setting-help">{t('persistWorkerSessionsHelp')}</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={persistWorkerSessions}
                aria-label={t('persistWorkerSessionsEnabled')}
                className="dsh-mem-switch"
                data-checked={String(persistWorkerSessions)}
                disabled={modelBusy || modelCatalog === undefined}
                onClick={() => { setPersistWorkerSessions(current => !current) }}
              />
            </div>

            <div className="dsh-mem-row dsh-mem-setting-row">
              <div className="dsh-mem-setting-text">
                <span className="dsh-mem-setting-label">{t('root')}</span>
                <span className="dsh-mem-setting-help dsh-mem-mono">{status?.root ?? '—'}</span>
              </div>
              <button
                type="button"
                className="dsh-mem-btn"
                disabled={status?.root === undefined}
                onClick={() => { void copyRootPath() }}
              >
                {copiedPath ? t('copiedPath') : t('copyPath')}
              </button>
            </div>
          </div>
          )}

          <div className="dsh-mem-footer" data-dirty={String(settingsDirty)}>
            <SaveStatusBadge dirty={settingsDirty} t={t} />
            <button
              type="button"
              className="dsh-mem-btn-accent"
              disabled={modelBusy || !settingsDirty || modelProvider === '' || modelName === ''}
              onClick={() => { void saveSettings() }}
            >
              {t('saveSettings')}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

export { memorySectionCss }

function sessionReasonKey(reason: SessionIneligibleReason): MemoryLocaleKey {
  switch (reason) {
    case 'live': return 'sessionReasonLive'
    case 'missing-cwd': return 'sessionReasonMissingCwd'
    case 'workspace-unavailable': return 'sessionReasonWorkspaceUnavailable'
    case 'unstable': return 'sessionReasonUnstable'
  }
}

function sessionReceiptStateKey(state: SessionReceiptState): MemoryLocaleKey {
  switch (state) {
    case 'committing': return 'sessionStateCommitting'
    case 'committed': return 'sessionStateCommitted'
    case 'no-change': return 'sessionStateNoChange'
    case 'skipped': return 'sessionStateSkipped'
    case 'in-chat-committed': return 'sessionStateInChatCommitted'
    case 'cancelled': return 'sessionStateCancelled'
    case 'timeout': return 'sessionStateTimeout'
    case 'source-changed': return 'sessionStateSourceChanged'
    case 'target-conflict': return 'sessionStateTargetConflict'
    case 'invalid-proposal': return 'sessionStateInvalidProposal'
    case 'provider-failed': return 'sessionStateProviderFailed'
    case 'evidence-too-large': return 'sessionStateEvidenceTooLarge'
    case 'internal-error': return 'sessionStateInternalError'
  }
}
