/** Settings section for Global Memory, Workspace Memory, Session Consolidation, and preferences. */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ConsolidationQueue } from './consolidation-queue.ts'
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
  consolidateSession(sessionId: string, signal?: AbortSignal): Promise<SessionConsolidateResponse>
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

type Tab = 'global' | 'workspaces' | 'sessions' | 'settings'
type MemoryButtonVariant = 'default' | 'primary' | 'danger' | 'tab' | 'workspace'
type ErrorState =
  | { readonly kind: 'global-conflict' }
  | { readonly kind: 'workspace-conflict' }
  | { readonly kind: 'settings-conflict' }
  | { readonly kind: 'message'; readonly value: string }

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

const UNASSIGNED_SESSION_WORKSPACE = 'unassigned'

let workspaceDraftSequence = 0

interface MemoryButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: MemoryButtonVariant
}

/** Button wrapper that keeps hover/press feedback in inline styles. */
function MemoryButton({
  variant = 'default',
  style,
  disabled,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onBlur,
  ...props
}: MemoryButtonProps): React.JSX.Element {
  const [hovered, setHovered] = useState(false)
  const [pressed, setPressed] = useState(false)
  return (
    <button
      {...props}
      disabled={disabled}
      style={{
        ...style,
        ...(hovered && !disabled ? memoryButtonHoverStyles[variant] : {}),
        ...(pressed && !disabled ? memoryButtonPressedStyle : {}),
        ...(disabled ? memoryButtonDisabledStyle : {}),
      }}
      onPointerEnter={(event) => { setHovered(true); onPointerEnter?.(event) }}
      onPointerLeave={(event) => { setHovered(false); setPressed(false); onPointerLeave?.(event) }}
      onPointerDown={(event) => { setPressed(true); onPointerDown?.(event) }}
      onPointerUp={(event) => { setPressed(false); onPointerUp?.(event) }}
      onPointerCancel={(event) => { setPressed(false); onPointerCancel?.(event) }}
      onBlur={(event) => { setHovered(false); setPressed(false); onBlur?.(event) }}
    />
  )
}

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

/** Render status plus Global, Workspaces, and Sessions tabs. */
export function MemorySection(props: MemorySectionInjected): React.JSX.Element {
  const { t } = props
  const [tab, setTab] = useState<Tab>('global')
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
  const [modelBusy, setModelBusy] = useState(false)
  const [modelCatalog, setModelCatalog] = useState<ConsolidationModelCatalogResponse>()
  const [modelProvider, setModelProvider] = useState('')
  const [modelName, setModelName] = useState('')
  const [debugEnabled, setDebugEnabled] = useState(false)
  const [persistWorkerSessions, setPersistWorkerSessions] = useState(false)
  const [error, setError] = useState<ErrorState>()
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

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!props.loopback) return
    setBusy(true)
    setError(undefined)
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

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => { controller.abort() }
  }, [refresh])

  const save = async (): Promise<void> => {
    if (global === undefined) return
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

  const refreshWorkspaces = async (signal?: AbortSignal): Promise<void> => {
    setWorkspaceBusy(true)
    setError(undefined)
    try {
      const result = await props.api.listWorkspaces(signal)
      setWorkspaces(result.workspaces)
      const target = result.workspaces.find(entry => entry.workspaceId === selectedWorkspaceId)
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
  }

  const refreshSessions = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setSessionBusy(true)
    setError(undefined)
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
    if (tab === 'sessions') {
      void refreshSessions()
    }
  }, [queueState.completedCount, refreshSessions, tab])

  const consolidateSession = (sessionId: string): void => {
    setError(undefined)
    queue.enqueue(sessionId)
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

  const refreshModels = async (signal?: AbortSignal): Promise<void> => {
    setModelBusy(true)
    setError(undefined)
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
    if (modelCatalog === undefined || modelProvider === '' || modelName === '') return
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
    if (next === 'workspaces' && tab !== 'workspaces' && workspaces.length === 0) void refreshWorkspaces()
    if (next === 'sessions' && tab !== 'sessions' && sessions === undefined) void refreshSessions()
    if (next === 'settings' && tab !== 'settings' && modelCatalog === undefined) void refreshModels()
  }

  const refreshVisible = async (): Promise<void> => {
    await refresh()
    if (tab === 'workspaces') await refreshWorkspaces()
    if (tab === 'sessions') await refreshSessions()
    if (tab === 'settings') await refreshModels()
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
      await refreshWorkspaces()
    } catch (cause: unknown) {
      setError({ kind: 'message', value: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setWorkspaceBusy(false)
    }
  }

  if (!props.loopback) {
    return <section style={memorySectionStyles.page}><h2>{t('title')}</h2><p>{t('loopbackOnly')}</p></section>
  }

  return (
    <section style={memorySectionStyles.page}>
      <header style={memorySectionStyles.header}>
        <div style={memorySectionStyles.heading}>
          <h2 style={memorySectionStyles.title}>{t('title')}</h2>
          <p style={memorySectionStyles.subtitle}>{t('subtitle')}</p>
        </div>
        <MemoryButton
          type="button"
          style={memorySectionStyles.button}
          disabled={busy || workspaceBusy || sessionBusy || modelBusy || (tab === 'workspaces' && workspaceDirty)}
          onClick={() => { void refreshVisible() }}
        >
          {t('refresh')}
        </MemoryButton>
      </header>

      <div style={memorySectionStyles.status}>
        <span><strong>{t('status')}</strong> {status === undefined ? t('loading') : t('enabled')}</span>
        <span><strong>{t('global')}</strong> {t('bytes', { count: status?.globalBytes ?? 0 })}</span>
        <span><strong>{t('workspaces')}</strong> {status?.workspaceCount ?? 0}</span>
        <span style={memorySectionStyles.path}><strong>{t('root')}</strong> {status?.root ?? '—'}</span>
      </div>

      <nav style={memorySectionStyles.tabs} aria-label={t('sections')}>
        {(['global', 'workspaces', 'sessions', 'settings'] as const).map(id => (
          <MemoryButton
            key={id}
            type="button"
            variant="tab"
            style={{ ...memorySectionStyles.tab, ...(tab === id ? memorySectionStyles.activeTab : {}) }}
            onClick={() => { changeTab(id) }}
          >
            {t(`${id}Tab`)}
          </MemoryButton>
        ))}
      </nav>

      {error === undefined ? null : (
        <p role="alert" style={memorySectionStyles.error}>
          {error.kind === 'global-conflict'
            ? t('conflict')
            : error.kind === 'workspace-conflict'
              ? t('workspaceConflict')
              : error.kind === 'settings-conflict'
                ? t('settingsConflict')
              : error.value}
        </p>
      )}

      {tab === 'global' ? (
        <div style={memorySectionStyles.panel}>
          <p style={memorySectionStyles.subtitle}>{t('globalHelp')}</p>
          <label htmlFor="dsh-memory-global"><strong>GLOBAL.md</strong></label>
          <textarea
            id="dsh-memory-global"
            style={memorySectionStyles.editor}
            spellCheck={false}
            value={draft}
            onChange={event => { setDraft(event.target.value) }}
          />
          <div style={memorySectionStyles.actions}>
            <MemoryButton variant="primary" type="button" style={memorySectionStyles.primaryButton} disabled={busy || global === undefined} onClick={() => { void save() }}>
              {t('saveGlobal')}
            </MemoryButton>
          </div>
        </div>
      ) : tab === 'workspaces' ? (
        <div style={memorySectionStyles.panel}>
          <p style={memorySectionStyles.subtitle}>{t('workspaceHelp')}</p>
          <div style={memorySectionStyles.workspaceLayout}>
          <aside style={memorySectionStyles.workspaceList} aria-label={t('workspaceList')}>
            <strong>{t('workspaceList')}</strong>
            {workspaceBusy && workspaces.length === 0 ? <p>{t('loading')}</p> : null}
            {!workspaceBusy && workspaces.length === 0 ? <p style={memorySectionStyles.muted}>{t('workspaceEmpty')}</p> : null}
            {workspaces.map(entry => (
              <MemoryButton
                key={entry.workspaceId}
                type="button"
                variant="workspace"
                style={{
                  ...memorySectionStyles.workspaceButton,
                  ...(selectedWorkspaceId === entry.workspaceId ? memorySectionStyles.activeWorkspaceButton : {}),
                }}
                disabled={workspaceBusy || workspaceDirty}
                onClick={() => { void readWorkspace(entry.workspaceId) }}
              >
                <span>{entry.displayName}</span>
                <small style={memorySectionStyles.muted}>{t('recordCount', { count: entry.recordCount })}</small>
              </MemoryButton>
            ))}
          </aside>

          <div style={memorySectionStyles.workspaceDetail}>
            {workspace === undefined ? null : (
              <>
                <header style={memorySectionStyles.workspaceHeading}>
                  <h3 style={memorySectionStyles.workspaceTitle}>{workspace.displayName}</h3>
                  <span style={memorySectionStyles.muted}>{t('recordCount', { count: workspaceDrafts.length })}</span>
                </header>
                <section style={memorySectionStyles.collapsibleSection}>
                  <button
                    type="button"
                    aria-expanded={indexExpanded}
                    style={memorySectionStyles.collapseToggle}
                    onClick={() => { setIndexExpanded(current => !current) }}
                  >
                    <span aria-hidden="true" style={memorySectionStyles.collapseChevron}>{indexExpanded ? '▾' : '▸'}</span>
                    <strong style={memorySectionStyles.collapseTitle}>{t('workspaceIndex')}</strong>
                  </button>
                  {indexExpanded ? <pre style={memorySectionStyles.workspaceIndex}>{workspace.index}</pre> : null}
                </section>
                <section>
                  <header style={memorySectionStyles.recordSectionHeading}>
                    <h4 style={memorySectionStyles.recordSectionTitle}>{t('workspaceRecords')}</h4>
                    <div style={memorySectionStyles.actions}>
                      {workspaceDrafts.length > 0 ? (
                        <MemoryButton
                          type="button"
                          style={memorySectionStyles.button}
                          disabled={workspaceBusy}
                          onClick={toggleAllWorkspaceRecords}
                        >
                          {areAllDraftsExpanded(workspaceDrafts, expandedDraftIds) ? t('collapseAll') : t('expandAll')}
                        </MemoryButton>
                      ) : null}
                      <MemoryButton type="button" style={memorySectionStyles.button} disabled={workspaceBusy} onClick={addWorkspaceRecord}>
                        {t('addRecord')}
                      </MemoryButton>
                    </div>
                  </header>
                  {draftIssue === undefined ? null : (
                    <p role="alert" style={memorySectionStyles.validation}>
                      {t(draftIssue === 'name'
                        ? 'workspaceInvalidName'
                        : draftIssue === 'duplicate-name'
                          ? 'workspaceDuplicateName'
                          : draftIssue === 'description'
                            ? 'workspaceInvalidDescription'
                            : 'workspaceInvalidContent')}
                    </p>
                  )}
                  {workspaceDrafts.length === 0 ? <p style={memorySectionStyles.muted}>{t('workspaceNoRecords')}</p> : null}
                  <div style={memorySectionStyles.recordList}>
                    {workspaceDrafts.map((record) => {
                      const isExpanded = expandedDraftIds.has(record.draftId)
                      return (
                      <article key={record.draftId} style={isExpanded ? memorySectionStyles.recordCard : memorySectionStyles.recordCardCollapsed}>
                        <header style={memorySectionStyles.recordHeading}>
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            style={memorySectionStyles.recordToggle}
                            onClick={() => { setExpandedDraftIds(current => toggleExpandedDraftId(current, record.draftId)) }}
                          >
                            <span aria-hidden="true" style={memorySectionStyles.collapseChevron}>{isExpanded ? '▾' : '▸'}</span>
                            <div style={memorySectionStyles.recordSummary}>
                              <div style={memorySectionStyles.sessionTitleRow}>
                                <strong style={memorySectionStyles.sessionTitle}>{record.name || t('newRecord')}</strong>
                                <span style={memorySectionStyles.recordTypeBadge}>{record.type}</span>
                              </div>
                              {!isExpanded && record.description.trim() !== '' ? (
                                <span style={memorySectionStyles.recordSummaryDescription}>{record.description}</span>
                              ) : null}
                            </div>
                          </button>
                          {isExpanded ? (
                            <MemoryButton
                              type="button"
                              variant="danger"
                              style={memorySectionStyles.dangerButton}
                              disabled={workspaceBusy}
                              onClick={() => {
                                setWorkspaceDrafts(current => current.filter(candidate => candidate.draftId !== record.draftId))
                                setExpandedDraftIds(current => {
                                  if (!current.has(record.draftId)) return current
                                  const next = new Set(current)
                                  next.delete(record.draftId)
                                  return next
                                })
                              }}
                            >
                              {t('deleteRecord')}
                            </MemoryButton>
                          ) : null}
                        </header>
                        {isExpanded ? (
                          <>
                            <div style={memorySectionStyles.recordFields}>
                              <label style={memorySectionStyles.field}>
                                <span>{t('recordName')}</span>
                                <input
                                  style={memorySectionStyles.input}
                                  value={record.name}
                                  disabled={workspaceBusy}
                                  onChange={event => { updateWorkspaceDraft(record.draftId, { name: event.target.value }) }}
                                />
                              </label>
                              <label style={memorySectionStyles.field}>
                                <span>{t('recordType')}</span>
                                <select
                                  style={memorySectionStyles.input}
                                  value={record.type}
                                  disabled={workspaceBusy}
                                  onChange={event => { updateWorkspaceDraft(record.draftId, { type: event.target.value as WorkspaceRecordView['type'] }) }}
                                >
                                  <option value="feedback">feedback</option>
                                  <option value="project">project</option>
                                  <option value="reference">reference</option>
                                </select>
                              </label>
                            </div>
                            <label style={memorySectionStyles.field}>
                              <span>{t('recordDescription')}</span>
                              <input
                                style={memorySectionStyles.input}
                                value={record.description}
                                disabled={workspaceBusy}
                                onChange={event => { updateWorkspaceDraft(record.draftId, { description: event.target.value }) }}
                              />
                            </label>
                            <label style={memorySectionStyles.field}>
                              <span>{t('recordContent')}</span>
                              <textarea
                                style={memorySectionStyles.recordEditor}
                                value={record.content}
                                disabled={workspaceBusy}
                                spellCheck={false}
                                onChange={event => { updateWorkspaceDraft(record.draftId, { content: event.target.value }) }}
                              />
                            </label>
                          </>
                        ) : null}
                      </article>
                      )
                    })}
                  </div>
                  <div style={{ ...memorySectionStyles.actions, ...memorySectionStyles.workspaceActions }}>
                    <MemoryButton type="button" style={memorySectionStyles.button} disabled={workspaceBusy || !workspaceDirty} onClick={discardWorkspaceChanges}>
                      {t('discardChanges')}
                    </MemoryButton>
                    <MemoryButton
                      type="button"
                      variant="primary"
                      style={memorySectionStyles.primaryButton}
                      disabled={workspaceBusy || !workspaceDirty || draftIssue !== undefined}
                      onClick={() => { void saveWorkspace() }}
                    >
                      {t('saveWorkspace')}
                    </MemoryButton>
                  </div>
                </section>
              </>
            )}
          </div>
          </div>
        </div>
      ) : tab === 'sessions' ? (
        <div style={memorySectionStyles.sessionPanel}>
          <header style={memorySectionStyles.workspaceHeading}>
            <div>
              <h3 style={memorySectionStyles.workspaceTitle}>{t('sessionCandidates')}</h3>
              <p style={memorySectionStyles.subtitle}>{t('sessionCandidateHelp')}</p>
            </div>
            <div style={memorySectionStyles.actions}>
              <span style={memorySectionStyles.muted}>{t('sessionCount', { count: sessions?.sessions.length ?? 0 })}</span>
              {queueState.queuedSessionIds.length > 0 ? (
                <MemoryButton
                  type="button"
                  style={memorySectionStyles.button}
                  onClick={() => { queue.clearQueued() }}
                >
                  {t('sessionQueueClear', { count: queueState.queuedSessionIds.length })}
                </MemoryButton>
              ) : null}
            </div>
          </header>
          {sessionBusy && sessions === undefined ? <p>{t('loading')}</p> : null}
          {sessions?.available === false ? <p style={memorySectionStyles.validation}>{t('sessionUnavailable')}</p> : null}
          {sessions?.available === true && sessions.sessions.length === 0
            ? <p style={memorySectionStyles.muted}>{t('sessionEmpty')}</p>
            : null}
          <div style={memorySectionStyles.workspaceLayout}>
            <aside style={memorySectionStyles.workspaceList} aria-label={t('sessionWorkspaceList')}>
              <strong>{t('sessionWorkspaceList')}</strong>
              {sessionWorkspaceGroups.map(group => (
                <MemoryButton
                  key={group.key}
                  type="button"
                  variant="workspace"
                  style={{
                    ...memorySectionStyles.workspaceButton,
                    ...(selectedSessionWorkspace?.key === group.key ? memorySectionStyles.activeWorkspaceButton : {}),
                  }}
                  disabled={sessionBusy}
                  onClick={() => { setSelectedSessionWorkspaceKey(group.key) }}
                >
                  <span>{group.workspaceName ?? t('sessionWorkspaceUnassigned')}</span>
                  <small style={memorySectionStyles.muted}>{t('sessionCount', { count: group.sessions.length })}</small>
                </MemoryButton>
              ))}
            </aside>
            <div style={memorySectionStyles.workspaceDetail}>
              {selectedSessionWorkspace === undefined ? null : (
                <>
                  <header style={memorySectionStyles.workspaceHeading}>
                    <h3 style={memorySectionStyles.workspaceTitle}>
                      {selectedSessionWorkspace.workspaceName ?? t('sessionWorkspaceUnassigned')}
                    </h3>
                    <span style={memorySectionStyles.muted}>
                      {t('sessionCount', { count: selectedSessionWorkspace.sessions.length })}
                    </span>
                  </header>
                  <div style={memorySectionStyles.sessionList}>
                    {selectedSessionWorkspace.sessions.map((session) => {
                      const isConsolidating = queueState.activeSessionId === session.sessionId
                      const queuePosition = queueState.queuedSessionIds.indexOf(session.sessionId) + 1
                      const isSkipBusy = pendingSkipSessionId === session.sessionId
                      const cardResult = queueState.results[session.sessionId]
                      const cardError = queueState.errors[session.sessionId]
                      return (
                      <article key={session.sessionId} style={memorySectionStyles.sessionCard}>
                        <header style={memorySectionStyles.recordHeading}>
                          <div style={memorySectionStyles.sessionIdentity}>
                            <div style={memorySectionStyles.sessionTitleRow}>
                              <strong style={memorySectionStyles.sessionTitle}>{session.title ?? t('sessionUntitled')}</strong>
                              {session.forked === true
                                ? <span style={memorySectionStyles.forkedBadge}>{t('sessionForked')}</span>
                                : null}
                            </div>
                            <small style={{ ...memorySectionStyles.sessionId, ...memorySectionStyles.muted }}>{session.sessionId}</small>
                          </div>
                          <span style={sessionIsConsolidated(session)
                            ? memorySectionStyles.consolidatedBadge
                            : sessionIsSkipped(session)
                              ? memorySectionStyles.ineligibleBadge
                              : session.eligible
                                ? memorySectionStyles.eligibleBadge
                                : memorySectionStyles.ineligibleBadge}>
                            {sessionIsInChatConsolidated(session)
                              ? t('sessionInChatConsolidated')
                              : sessionIsConsolidated(session)
                                ? t('sessionConsolidated')
                                : sessionIsSkipped(session)
                                  ? t('sessionSkipped')
                                  : session.eligible
                                    ? t('sessionEligible')
                                    : t(sessionReasonKey(session.reason))}
                          </span>
                        </header>
                        <div style={memorySectionStyles.sessionMeta}>
                          <span>{t('sessionCreatedAt', { value: formatSessionCreatedAt(session.createdAt) })}</span>
                          <span>{session.latestReceipt === null
                            ? t('sessionNoReceipt')
                            : t(session.latestReceipt.current ? 'sessionReceiptCurrent' : 'sessionReceiptOlder', {
                              state: t(sessionReceiptStateKey(session.latestReceipt.state)),
                            })}</span>
                        </div>
                        {cardResult !== undefined
                          ? <>
                              <p style={memorySectionStyles.sessionResult}>{cardResult.recovered
                                ? t('sessionConsolidationRecovered', {
                                  state: t(sessionReceiptStateKey(cardResult.status)),
                                })
                                : cardResult.status === 'committed'
                                  ? t('sessionConsolidationCommitted', { count: cardResult.changeCount })
                                  : cardResult.status === 'no-change'
                                    ? t('sessionConsolidationNoChange')
                                    : t('sessionConsolidationResult', {
                                      state: t(sessionReceiptStateKey(cardResult.status)),
                                    })}</p>
                              {cardResult.debugLoggingEnabled
                                ? <code style={memorySectionStyles.debugPath}>{t('sessionDebugLog', {
                                    path: cardResult.debugLogPath
                                      ?? `${status?.root ?? '$DSH_HOME/memory'}/debug/${cardResult.reviewId}/attempt-${cardResult.attempt}.jsonl`,
                                  })}</code>
                                : null}
                            </>
                          : null}
                        {cardError !== undefined ? <p role="alert" style={memorySectionStyles.error}>{cardError}</p> : null}
                        {session.eligible && !sessionIsConsolidated(session) ? (
                          <div style={memorySectionStyles.actions}>
                            {sessionIsSkipped(session) ? (
                              <MemoryButton
                                type="button"
                                style={memorySectionStyles.button}
                                disabled={isSkipBusy}
                                onClick={() => { void unskipSession(session.sessionId) }}
                              >
                                {isSkipBusy && skipActionKind === 'unskip'
                                  ? t('sessionUnskipping')
                                  : t('sessionUnskip')}
                              </MemoryButton>
                            ) : (
                              <>
                                <MemoryButton
                                  type="button"
                                  style={memorySectionStyles.button}
                                  disabled={isConsolidating || queuePosition > 0 || isSkipBusy}
                                  onClick={() => { void skipSession(session.sessionId) }}
                                >
                                  {isSkipBusy && skipActionKind === 'skip'
                                    ? t('sessionSkipping')
                                    : t('sessionSkip')}
                                </MemoryButton>
                                {queuePosition > 0 ? (
                                  <MemoryButton
                                    type="button"
                                    style={memorySectionStyles.button}
                                    onClick={() => { cancelQueuedSession(session.sessionId) }}
                                  >
                                    {t('sessionQueuedCancel', { position: queuePosition })}
                                  </MemoryButton>
                                ) : (
                                  <MemoryButton
                                    type="button"
                                    variant="primary"
                                    style={memorySectionStyles.primaryButton}
                                    disabled={isConsolidating || isSkipBusy}
                                    onClick={() => { consolidateSession(session.sessionId) }}
                                  >
                                    {isConsolidating
                                      ? t('sessionConsolidating')
                                      : t('sessionConsolidate')}
                                  </MemoryButton>
                                )}
                              </>
                            )}
                          </div>
                        ) : null}
                      </article>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div style={memorySectionStyles.modelPanel}>
          <div>
            <h3 style={memorySectionStyles.workspaceTitle}>{t('settingsTitle')}</h3>
            <p style={memorySectionStyles.subtitle}>{t('settingsHelp')}</p>
          </div>
          <section style={memorySectionStyles.settingsGroup}>
            <h3 style={memorySectionStyles.workspaceTitle}>{t('modelSettingsTitle')}</h3>
            <p style={memorySectionStyles.subtitle}>{t('modelSettingsHelp')}</p>
          </section>
          {modelBusy && modelCatalog === undefined ? <p>{t('loading')}</p> : null}
          {modelCatalog?.available === false ? <p style={memorySectionStyles.validation}>{t('modelCatalogUnavailable')}</p> : null}
          {modelCatalog?.available === true && modelCatalog.providers.length === 0
            ? <p style={memorySectionStyles.validation}>{t('modelCatalogEmpty')}</p>
            : null}
          {modelCatalog?.failures.map(failure => (
            <p key={failure.provider} style={memorySectionStyles.validation}>
              {t('modelCatalogFailure', { provider: failure.provider, message: failure.message })}
            </p>
          ))}
          <div style={memorySectionStyles.modelFields}>
            <label style={memorySectionStyles.field}>
              <span>{t('modelProvider')}</span>
              <select
                style={memorySectionStyles.input}
                value={modelProvider}
                disabled={modelBusy || modelCatalog?.available !== true}
                onChange={(event) => {
                  const provider = event.target.value
                  setModelProvider(provider)
                  setModelName(modelCatalog?.providers.find(entry => entry.id === provider)?.models[0]?.id ?? '')
                }}
              >
                {!modelCatalog?.providers.some(provider => provider.id === modelProvider)
                  ? <option value={modelProvider}>{modelProvider || '—'}</option>
                  : null}
                {modelCatalog?.providers.map(provider => (
                  <option key={provider.id} value={provider.id}>{provider.name} ({provider.id})</option>
                ))}
              </select>
            </label>
            <label style={memorySectionStyles.field}>
              <span>{t('modelName')}</span>
              <select
                style={memorySectionStyles.input}
                value={modelName}
                disabled={modelBusy || modelCatalog?.available !== true}
                onChange={event => { setModelName(event.target.value) }}
              >
                {!selectedModelProvider?.models.some(model => model.id === modelName)
                  ? <option value={modelName}>{modelName || '—'}</option>
                  : null}
                {selectedModelProvider?.models.map(model => (
                  <option key={model.id} value={model.id}>{model.name} ({model.id})</option>
                ))}
              </select>
            </label>
          </div>
          <p style={memorySectionStyles.muted}>{t('modelCurrent', {
            provider: modelCatalog?.selection.provider ?? '—',
            model: modelCatalog?.selection.model ?? '—',
          })}</p>
          <section style={memorySectionStyles.settingsGroup}>
            <label style={memorySectionStyles.toggleRow}>
              <input
                type="checkbox"
                checked={debugEnabled}
                disabled={modelBusy || modelCatalog === undefined}
                onChange={event => { setDebugEnabled(event.target.checked) }}
              />
              <span>
                <strong>{t('debugEnabled')}</strong>
                <small style={memorySectionStyles.settingHelp}>{t('debugHelp')}</small>
              </span>
            </label>
            {debugEnabled
              ? <p style={memorySectionStyles.muted}>{t('debugLocation', {
                  path: status === undefined
                    ? '$DSH_HOME/memory/debug'
                    : `${status.root}${status.root.includes('\\') ? '\\' : '/'}debug`,
                })}</p>
              : null}
            <label style={memorySectionStyles.toggleRow}>
              <input
                type="checkbox"
                checked={persistWorkerSessions}
                disabled={modelBusy || modelCatalog === undefined}
                onChange={event => { setPersistWorkerSessions(event.target.checked) }}
              />
              <span>
                <strong>{t('persistWorkerSessionsEnabled')}</strong>
                <small style={memorySectionStyles.settingHelp}>{t('persistWorkerSessionsHelp')}</small>
              </span>
            </label>
          </section>
          <div style={memorySectionStyles.actions}>
            <MemoryButton
              variant="primary"
              style={memorySectionStyles.primaryButton}
              disabled={modelBusy || !settingsDirty || modelProvider === '' || modelName === ''}
              onClick={() => { void saveSettings() }}
            >
              {t('saveSettings')}
            </MemoryButton>
          </div>
        </div>
      )}
    </section>
  )
}

export const memorySectionStyles: Record<string, React.CSSProperties> = {
  page: { display: 'grid', gap: 16, padding: 24, color: 'inherit', boxSizing: 'border-box', width: '100%', maxWidth: '100%', minWidth: 0 },
  header: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 16, alignItems: 'center', minWidth: 0 },
  heading: { flex: '1 1 240px', minWidth: 0 },
  title: { margin: 0, fontSize: 24 },
  subtitle: { margin: '4px 0 0', opacity: 0.72 },
  button: { padding: '8px 12px', borderRadius: 8, border: '1px solid currentColor', background: 'transparent', color: 'inherit', cursor: 'pointer', transition: 'background-color 140ms ease, transform 140ms ease, box-shadow 140ms ease, filter 140ms ease' },
  primaryButton: { padding: '9px 14px', borderRadius: 8, border: 0, background: '#5b5bd6', color: '#fff', fontWeight: 600, cursor: 'pointer', transition: 'background-color 140ms ease, transform 140ms ease, box-shadow 140ms ease, filter 140ms ease' },
  status: { display: 'flex', flexWrap: 'wrap', gap: '8px 20px', padding: 14, borderRadius: 10, background: 'rgba(127,127,127,0.12)', boxSizing: 'border-box', width: '100%', maxWidth: '100%', minWidth: 0 },
  path: { flexBasis: '100%', minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' },
  tabs: { display: 'flex', flexWrap: 'wrap', gap: 8, borderBottom: '1px solid rgba(127,127,127,0.3)', maxWidth: '100%', minWidth: 0 },
  tab: { padding: '9px 12px', border: 0, borderBottom: '2px solid transparent', borderRadius: '8px 8px 0 0', background: 'transparent', color: 'inherit', opacity: 0.7, cursor: 'pointer', transition: 'background-color 140ms ease, transform 140ms ease, box-shadow 140ms ease, filter 140ms ease' },
  activeTab: { borderBottom: '2px solid #5b5bd6', opacity: 1, fontWeight: 600 },
  panel: { display: 'grid', gap: 10, width: '100%', maxWidth: '100%', minWidth: 0 },
  editor: { display: 'block', minHeight: 320, width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box', resize: 'vertical', borderRadius: 10, padding: 14, border: '1px solid rgba(127,127,127,0.4)', background: 'rgba(127,127,127,0.06)', color: 'inherit', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', lineHeight: 1.5 },
  actions: { display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 12, alignItems: 'center', minWidth: 0 },
  workspaceActions: { marginTop: 16 },
  error: { margin: 0, padding: 12, borderRadius: 8, background: 'rgba(200,40,40,0.15)', color: '#d44', overflowWrap: 'anywhere' },
  sessionPanel: { display: 'grid', gap: 14, width: '100%', maxWidth: '100%', minWidth: 0 },
  sessionList: { display: 'grid', gap: 10, minWidth: 0 },
  sessionCard: { display: 'grid', gap: 10, padding: 14, minWidth: 0, border: '1px solid rgba(127,127,127,0.3)', borderRadius: 10 },
  sessionIdentity: { display: 'grid', gap: 3, minWidth: 0 },
  sessionTitleRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 },
  sessionTitle: { minWidth: 0, overflowWrap: 'anywhere' },
  forkedBadge: { width: 'fit-content', whiteSpace: 'nowrap', padding: '1px 6px', borderRadius: 999, border: '1px solid rgba(127,127,127,0.35)', background: 'rgba(127,127,127,0.1)', color: 'inherit', opacity: 0.82, lineHeight: 1.4, fontSize: 11, fontWeight: 500 },
  sessionId: { minWidth: 0, overflowWrap: 'anywhere' },
  sessionMeta: { display: 'flex', flexWrap: 'wrap', gap: '6px 18px', minWidth: 0, opacity: 0.72, fontSize: 13 },
  eligibleBadge: { width: 'fit-content', alignSelf: 'flex-start', whiteSpace: 'nowrap', padding: '2px 6px', borderRadius: 999, background: 'rgba(91,91,214,0.14)', color: '#6868e8', lineHeight: 1.4, fontSize: 12, fontWeight: 600 },
  consolidatedBadge: { width: 'fit-content', alignSelf: 'flex-start', whiteSpace: 'nowrap', padding: '2px 6px', borderRadius: 999, background: 'rgba(45,160,90,0.16)', color: '#2a9d58', lineHeight: 1.4, fontSize: 12, fontWeight: 600 },
  ineligibleBadge: { width: 'fit-content', alignSelf: 'flex-start', whiteSpace: 'nowrap', padding: '2px 6px', borderRadius: 999, background: 'rgba(127,127,127,0.13)', color: 'inherit', opacity: 0.76, lineHeight: 1.4, fontSize: 12 },
  sessionResult: { margin: 0, padding: 10, borderRadius: 8, background: 'rgba(45,160,90,0.12)', overflowWrap: 'anywhere' },
  debugPath: { minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' },
  modelPanel: { display: 'grid', gap: 16, width: '100%', maxWidth: 720, minWidth: 0 },
  modelFields: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))', gap: 12, minWidth: 0 },
  settingsGroup: { display: 'grid', gap: 8, paddingTop: 4, minWidth: 0 },
  toggleRow: { display: 'flex', gap: 10, alignItems: 'flex-start', padding: 12, border: '1px solid rgba(127,127,127,0.3)', borderRadius: 10, cursor: 'pointer' },
  settingHelp: { display: 'block', marginTop: 4, opacity: 0.68, lineHeight: 1.45 },
  workspaceLayout: { display: 'flex', flexWrap: 'wrap', gap: 16, width: '100%', maxWidth: '100%', minWidth: 0, alignItems: 'flex-start' },
  workspaceList: { display: 'grid', gap: 8, flex: '1 1 180px', maxWidth: '100%', minWidth: 0 },
  workspaceButton: { display: 'grid', gap: 4, width: '100%', minWidth: 0, padding: 12, textAlign: 'left', border: '1px solid rgba(127,127,127,0.3)', borderRadius: 8, background: 'transparent', color: 'inherit', cursor: 'pointer', transition: 'background-color 140ms ease, transform 140ms ease, box-shadow 140ms ease, filter 140ms ease' },
  activeWorkspaceButton: { background: 'rgba(91,91,214,0.16)', border: '1px solid #5b5bd6' },
  workspaceDetail: { display: 'grid', gap: 16, flex: '3 1 360px', maxWidth: '100%', minWidth: 0 },
  workspaceHeading: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, minWidth: 0 },
  workspaceTitle: { margin: 0, overflowWrap: 'anywhere' },
  workspaceIndex: { margin: 0, padding: 12, maxWidth: '100%', minWidth: 0, overflowX: 'auto', boxSizing: 'border-box', borderRadius: 8, background: 'rgba(127,127,127,0.08)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  collapsibleSection: { display: 'grid', gap: 8, minWidth: 0 },
  collapseToggle: { display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '8px 10px', border: '1px solid rgba(127,127,127,0.28)', borderRadius: 8, background: 'rgba(127,127,127,0.06)', color: 'inherit', cursor: 'pointer', textAlign: 'left' },
  collapseChevron: { flex: '0 0 auto', width: 14, textAlign: 'center', opacity: 0.72, fontSize: 13 },
  collapseTitle: { fontSize: 14, fontWeight: 600 },
  recordList: { display: 'grid', gap: 10, minWidth: 0 },
  recordSectionHeading: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 },
  recordSectionTitle: { margin: 0 },
  recordCard: { display: 'grid', gap: 12, padding: 14, minWidth: 0, border: '1px solid rgba(127,127,127,0.3)', borderRadius: 10 },
  recordCardCollapsed: { display: 'grid', gap: 0, padding: '10px 14px', minWidth: 0, border: '1px solid rgba(127,127,127,0.28)', borderRadius: 10 },
  recordHeading: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, minWidth: 0 },
  recordToggle: { display: 'flex', alignItems: 'flex-start', gap: 8, flex: '1 1 220px', minWidth: 0, padding: 0, border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', textAlign: 'left' },
  recordSummary: { display: 'grid', gap: 3, flex: '1 1 auto', minWidth: 0 },
  recordTypeBadge: { width: 'fit-content', whiteSpace: 'nowrap', padding: '1px 6px', borderRadius: 999, background: 'rgba(127,127,127,0.14)', color: 'inherit', opacity: 0.8, lineHeight: 1.4, fontSize: 11, fontWeight: 500 },
  recordSummaryDescription: { display: 'block', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.72, fontSize: 13 },
  recordFields: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))', gap: 12, minWidth: 0 },
  field: { display: 'grid', gap: 6, minWidth: 0 },
  input: { width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box', padding: '8px 10px', border: '1px solid rgba(127,127,127,0.4)', borderRadius: 8, background: 'rgba(127,127,127,0.06)', color: 'inherit' },
  recordEditor: { display: 'block', minHeight: 150, width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box', resize: 'vertical', padding: 10, border: '1px solid rgba(127,127,127,0.4)', borderRadius: 8, background: 'rgba(127,127,127,0.06)', color: 'inherit', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', lineHeight: 1.5 },
  dangerButton: { padding: '6px 10px', borderRadius: 8, border: '1px solid #c44', background: 'transparent', color: '#c44', cursor: 'pointer', transition: 'background-color 140ms ease, transform 140ms ease, box-shadow 140ms ease, filter 140ms ease' },
  validation: { margin: '0 0 12px', padding: 10, borderRadius: 8, background: 'rgba(200,140,40,0.15)', color: 'inherit' },
  muted: { opacity: 0.68 },
}

export const memoryButtonHoverStyles: Record<MemoryButtonVariant, React.CSSProperties> = {
  default: { background: 'rgba(127,127,127,0.13)', transform: 'translateY(-1px)', boxShadow: '0 3px 10px rgba(0,0,0,0.12)' },
  primary: { filter: 'brightness(1.1)', transform: 'translateY(-1px)', boxShadow: '0 4px 12px rgba(91,91,214,0.3)' },
  danger: { background: 'rgba(204,68,68,0.12)', transform: 'translateY(-1px)', boxShadow: '0 3px 10px rgba(204,68,68,0.14)' },
  tab: { background: 'rgba(127,127,127,0.1)' },
  workspace: { background: 'rgba(91,91,214,0.1)', transform: 'translateY(-1px)', boxShadow: '0 3px 10px rgba(0,0,0,0.1)' },
}

export const memoryButtonPressedStyle: React.CSSProperties = {
  transform: 'translateY(0) scale(0.98)',
  boxShadow: 'none',
}

export const memoryButtonDisabledStyle: React.CSSProperties = {
  cursor: 'not-allowed',
  opacity: 0.48,
  filter: 'none',
  transform: 'none',
  boxShadow: 'none',
}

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
    case 'source-changed': return 'sessionStateSourceChanged'
    case 'target-conflict': return 'sessionStateTargetConflict'
    case 'invalid-proposal': return 'sessionStateInvalidProposal'
    case 'provider-failed': return 'sessionStateProviderFailed'
    case 'evidence-too-large': return 'sessionStateEvidenceTooLarge'
    case 'internal-error': return 'sessionStateInternalError'
  }
}
