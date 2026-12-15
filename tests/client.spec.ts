import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { apply, inject, type BrowserContext } from '../src/client/index.ts'
import { ConsolidationQueue } from '../src/client/consolidation-queue.ts'
import {
  areAllDraftsExpanded,
  buildWorkspaceChanges,
  errorStateFromCause,
  estimateTokens,
  formatApproxTokens,
  formatSessionCreatedAt,
  groupSessionsByWorkspace,
  isCurrentTabDirty,
  memorySectionCss,
  resolveDebugLogPath,
  resolveSessionStatusBadge,
  sessionFailureKind,
  sessionIsConsolidated,
  toggleExpandedDraftId,
  workspaceDraftIssue,
  type WorkspaceDraftRecord,
} from '../src/client/MemorySection.tsx'
import { en, zh } from '../src/client/locales.ts'
import {
  parseSessionConsolidatePayload,
  parseSessionIdPayload,
  type SessionConsolidateResponse,
  type SessionSummary,
  type WorkspaceId,
} from '../src/protocol.ts'

describe('Browser locale integration', () => {
  it('registers balanced dictionaries and follows the active DSH locale', () => {
    let active: 'zh' | 'en' = 'en'
    let registered: { readonly zh: Readonly<Record<string, string>>; readonly en: Readonly<Record<string, string>> } | undefined
    let registration: Parameters<BrowserContext['slots']['register']>[0] | undefined
    let effectLabel: string | undefined

    const ctx: BrowserContext = {
      connection: {
        isLoopback: true,
        rpc: {
          call: async () => { throw new Error('RPC is not used by this test') },
        },
      },
      locale: {
        register(_namespace, dictionaries) {
          registered = dictionaries
          return () => undefined
        },
        bind() {
          return (key, params) => {
            const template = (active === 'zh' ? zh : en)[key]
            return template.replace(/\{(\w+)\}/g, (match, name: string) =>
              params !== undefined && name in params ? String(params[name]) : match)
          }
        },
      },
      slots: {
        inject(_name, callback) { callback() },
        register(options) {
          registration = options
          return () => undefined
        },
      },
      effect(callback, label) {
        effectLabel = label
        callback()
      },
    }

    apply(ctx)

    expect(inject).toContain('locale')
    expect(effectLabel).toBe('dsh-memory-lite: settings dictionaries')
    expect(Object.keys(registered?.en ?? {})).toEqual(Object.keys(registered?.zh ?? {}))
    expect(registration?.locale).toBe('settings.memory')
    expect(registration?.label()).toBe('Memory')
    active = 'zh'
    expect(registration?.label()).toBe('记忆')
    expect(ctx.locale.bind('settings.memory')('workspaceSummaryCount', { count: 12 })).toBe('12 个工作区')
    expect(zh.globalTab).toBe('全局记忆')
    expect(zh.workspacesTab).toBe('工作区记忆')
    expect(zh.sessionsTab).toBe('会话整理')
    expect(zh.settingsTab).toBe('设置')
    expect(zh.sessionReceiptCurrent).toBe('上次整理：{state}')
    expect(zh.sessionConsolidationNoChange).toBe('整理完成：没有发现新的长期记忆')
    expect(zh.sessionConsolidationRecovered).toBe('无需重复整理：{state}')
  })

  it('keeps every locale key actively referenced with zero dead keys', () => {
    const clientSources = [
      readFileSync(fileURLToPath(new URL('../src/client/MemorySection.tsx', import.meta.url)), 'utf8'),
      readFileSync(fileURLToPath(new URL('../src/client/index.ts', import.meta.url)), 'utf8'),
    ].join('\n')
    const dynamicTabKeys = new Set(['workspacesTab', 'sessionsTab', 'globalTab', 'settingsTab'])
    const unusedKeys = Object.keys(en).filter(key => !dynamicTabKeys.has(key) && !clientSources.includes(`'${key}'`))
    expect(unusedKeys).toEqual([])
  })
})

describe('Session presentation', () => {
  it('formats creation timestamps without seconds or wire-format timezone syntax', () => {
    const createdAt = new Date(2026, 7, 30, 16, 50, 2, 136).getTime()
    expect(formatSessionCreatedAt(createdAt)).toBe('2026-08-30 16:50')
  })

  it('locks only a current successful consolidation result', () => {
    const base: SessionSummary = {
      sessionId: 'session-reviewed',
      title: 'Reviewed Session',
      createdAt: 1,
      workspaceId: `workspace:${'1'.repeat(64)}` as WorkspaceId,
      workspaceName: 'project',
      eligible: true,
      reason: null,
      latestReceipt: null,
    }
    const receipt = {
      reviewId: `review-${'a'.repeat(64)}`,
      attempt: 1,
      current: true,
      completedAt: '2026-09-01T00:00:00.000Z',
    }

    expect(sessionIsConsolidated({ ...base, latestReceipt: { ...receipt, state: 'committed' } })).toBe(true)
    expect(sessionIsConsolidated({ ...base, latestReceipt: { ...receipt, state: 'no-change' } })).toBe(true)
    expect(sessionIsConsolidated({ ...base, latestReceipt: { ...receipt, state: 'provider-failed' } })).toBe(false)
    expect(sessionIsConsolidated({
      ...base,
      latestReceipt: { ...receipt, state: 'committed', current: false },
    })).toBe(false)
    expect(sessionIsConsolidated({
      ...base,
      eligible: false,
      reason: 'live',
      latestReceipt: { ...receipt, state: 'committed' },
    })).toBe(false)
  })

  it('estimates approximate LLM token counts for CJK, Latin, and mixed text', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('   \n\t  ')).toBe(0)
    expect(estimateTokens('你好世界')).toBe(4)
    expect(estimateTokens('hello world!')).toBe(3)
    expect(estimateTokens('全局记忆 memory_update')).toBe(4 + Math.ceil(' memory_update'.length / 4))
    expect(formatApproxTokens(0)).toBe('0')
    expect(formatApproxTokens(520)).toBe('520')
    expect(formatApproxTokens(1420)).toBe('1.4k')
  })
})

describe('Memory section DSH theme tokens and responsive layout', () => {
  it('binds DSH --dsw-alias-* theme variables instead of hardcoded palette colors', () => {
    expect(memorySectionCss).toContain('--dsw-alias-label-primary')
    expect(memorySectionCss).toContain('--dsw-alias-label-secondary')
    expect(memorySectionCss).toContain('--dsw-alias-label-tertiary')
    expect(memorySectionCss).toContain('--dsw-alias-settings-card-stroke')
    expect(memorySectionCss).toContain('--dsw-alias-state-business-primary')
    expect(memorySectionCss).toContain('--dsw-alias-interactive-bg-hover')
    expect(memorySectionCss).toContain('box-sizing: border-box')
    expect(memorySectionCss).toContain('.dsh-mem-chevron-btn[data-expanded="true"]')
    expect(memorySectionCss).toContain('.dsh-mem-save-badge[data-dirty="true"]')
    expect(memorySectionCss).toContain('.dsh-mem-switch[data-checked="true"]')
    expect(memorySectionCss).toContain('--mem-success-soft')
    expect(memorySectionCss).toContain('@media (prefers-color-scheme: dark)')
    expect(memorySectionCss).toContain('.dsh-mem-setting-help-inline')
  })

  it('uses updated Chinese copy for Global help, model fields, and memory directory', () => {
    expect(zh.modelProvider).toBe('模型供应商')
    expect(zh.modelName).toBe('模型ID')
    expect(zh.root).toBe('记忆目录')
    expect(zh.globalHelp).toContain('要求 DSH 将')
    expect(zh.globalHelp).toContain('DSH 会自动调用 memory_update')
    expect(zh.globalApproxTokens).toContain('tokens')
  })
})

describe('Memory Workspace Browser API', () => {
  it('uses opaque ids and parses list/read/commit responses before rendering', async () => {
    const workspaceId = `workspace:${'a'.repeat(64)}`
    const calls: Array<{ endpoint: string; payload: unknown }> = []
    let registration: Parameters<BrowserContext['slots']['register']>[0] | undefined
    const ctx: BrowserContext = {
      connection: {
        isLoopback: true,
        rpc: {
          async call(_channel, endpoint, payload) {
            calls.push({ endpoint, payload })
            if (endpoint === 'status') {
              return { ok: true, value: {
                enabled: true,
                root: '/tmp/dsh-memory',
                globalBytes: 42,
                workspaceCount: 1,
              } }
            }
            if (endpoint === 'global/read') {
              return { ok: true, value: {
                content: '# Global\n',
                revision: 'sha256:global-read',
              } }
            }
            if (endpoint === 'global/replace') {
              return { ok: true, value: {
                status: 'committed',
                revision: 'sha256:global-committed',
              } }
            }
            if (endpoint === 'workspaces/list') {
              return { ok: true, value: { workspaces: [{
                workspaceId,
                displayName: 'dsh-memory',
                revision: 'sha256:list',
                recordCount: 1,
              }] } }
            }
            if (endpoint === 'workspace/read') {
              return { ok: true, value: {
                workspaceId,
                displayName: 'dsh-memory',
                revision: 'sha256:read',
                recordCount: 1,
                index: '- [browser-contract](browser-contract.md)',
                records: [{
                  name: 'browser-contract',
                  description: 'Browser parses Host values.',
                  type: 'project',
                  content: 'Treat the wire as hostile.\n',
                }],
              } }
            }
            if (endpoint === 'workspace/commit') {
              return { ok: true, value: { status: 'committed', revision: 'sha256:committed' } }
            }
            if (endpoint === 'sessions/list') {
              return { ok: true, value: { available: true, sessions: [{
                sessionId: 'session-browser',
                title: 'Browser contract',
                createdAt: 100,
                workspaceId,
                workspaceName: 'dsh-memory',
                eligible: false,
                reason: 'live',
                latestReceipt: null,
              }] } }
            }
            if (endpoint === 'sessions/consolidate') {
              return { ok: true, value: {
                status: 'no-change',
                recovered: false,
                reviewId: `review-${'a'.repeat(64)}`,
                attempt: 1,
                changeCount: 0,
                debugLoggingEnabled: false,
              } }
            }
            if (endpoint === 'sessions/skip') {
              return { ok: true, value: {
                status: 'skipped',
                recovered: false,
                reviewId: `review-${'b'.repeat(64)}`,
                attempt: 0,
                changeCount: 0,
                debugLoggingEnabled: false,
              } }
            }
            if (endpoint === 'sessions/unskip') {
              return { ok: true, value: { reviewId: `review-${'b'.repeat(64)}`, unskipped: true } }
            }
            if (endpoint === 'models/read') {
              return { ok: true, value: {
                available: true,
                selection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
                debugEnabled: false,
                revision: 'sha256:models',
                providers: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{
                  id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash',
                }] }],
                failures: [],
              } }
            }
            if (endpoint === 'models/select') {
              return { ok: true, value: { status: 'committed', revision: 'sha256:selected' } }
            }
            throw new Error(`unexpected endpoint: ${endpoint}`)
          },
        },
      },
      locale: {
        register() { return () => undefined },
        bind() { return key => en[key] },
      },
      slots: {
        inject(_name, callback) { callback() },
        register(options) { registration = options; return () => undefined },
      },
      effect(callback) { callback() },
    }

    apply(ctx)
    const api = registration?.inject().api
    if (api === undefined) throw new Error('expected Memory settings API')
    await expect(api.status()).resolves.toMatchObject({ enabled: true, workspaceCount: 1 })
    const globalView = await api.readGlobal()
    expect(globalView).toMatchObject({ content: '# Global\n', revision: 'sha256:global-read' })
    await expect(api.replaceGlobal({
      expectedRevision: globalView.revision,
      content: '# Updated Global\n',
    })).resolves.toEqual({ status: 'committed', revision: 'sha256:global-committed' })
    const list = await api.listWorkspaces()
    expect(list).toMatchObject({ workspaces: [{ workspaceId, recordCount: 1 }] })
    const read = await api.readWorkspace(list.workspaces[0]!.workspaceId)
    expect(read).toMatchObject({ records: [{ name: 'browser-contract' }] })
    await expect(api.commitWorkspace({
      workspaceId: list.workspaces[0]!.workspaceId,
      expectedRevision: read.revision,
      changes: [{ action: 'delete', name: 'browser-contract' }],
    })).resolves.toEqual({ status: 'committed', revision: 'sha256:committed' })
    await expect(api.listSessions()).resolves.toMatchObject({
      available: true,
      sessions: [{ sessionId: 'session-browser', reason: 'live' }],
    })
    await expect(api.consolidateSession('session-browser')).resolves.toMatchObject({
      status: 'no-change',
      attempt: 1,
    })
    await expect(api.consolidateSession('session-browser', undefined, { forceInChat: true })).resolves.toMatchObject({
      status: 'no-change',
      attempt: 1,
    })
    await expect(api.skipSession('session-browser')).resolves.toMatchObject({
      status: 'skipped',
      attempt: 0,
    })
    await expect(api.unskipSession('session-browser')).resolves.toEqual({
      reviewId: `review-${'b'.repeat(64)}`,
      unskipped: true,
    })
    const models = await api.readModels()
    expect(models).toMatchObject({ selection: { provider: 'deepseek-official' } })
    await expect(api.selectModel({
      expectedRevision: models.revision, provider: 'deepseek-official', model: 'deepseek-v4-flash',
      debugEnabled: true, persistWorkerSessions: true,
    })).resolves.toEqual({ status: 'committed', revision: 'sha256:selected' })
    expect(calls).toEqual([
      { endpoint: 'status', payload: {} },
      { endpoint: 'global/read', payload: {} },
      {
        endpoint: 'global/replace',
        payload: { expectedRevision: 'sha256:global-read', content: '# Updated Global\n' },
      },
      { endpoint: 'workspaces/list', payload: {} },
      { endpoint: 'workspace/read', payload: { workspaceId } },
      {
        endpoint: 'workspace/commit',
        payload: {
          workspaceId,
          expectedRevision: 'sha256:read',
          changes: [{ action: 'delete', name: 'browser-contract' }],
        },
      },
      { endpoint: 'sessions/list', payload: {} },
      { endpoint: 'sessions/consolidate', payload: { sessionId: 'session-browser' } },
      { endpoint: 'sessions/consolidate', payload: { sessionId: 'session-browser', forceInChat: true } },
      { endpoint: 'sessions/skip', payload: { sessionId: 'session-browser' } },
      { endpoint: 'sessions/unskip', payload: { sessionId: 'session-browser' } },
      { endpoint: 'models/read', payload: {} },
      {
        endpoint: 'models/select',
        payload: {
          expectedRevision: 'sha256:models',
          provider: 'deepseek-official',
          model: 'deepseek-v4-flash',
          debugEnabled: true,
          persistWorkerSessions: true,
        },
      },
    ])
  })

  it('surfaces RPC errors with code and message', async () => {
    let registration: Parameters<BrowserContext['slots']['register']>[0] | undefined
    const ctx: BrowserContext = {
      connection: {
        isLoopback: true,
        rpc: {
          call: async () => ({ ok: false, error: { code: 'bad-request', message: 'loopback only', details: {} } }),
        },
      },
      locale: {
        register: () => () => undefined,
        bind: () => key => en[key],
      },
      slots: {
        inject(_name, callback) { callback() },
        register(options) { registration = options; return () => undefined },
      },
      effect(callback) { callback() },
    }
    apply(ctx)
    const api = registration!.inject().api
    await expect(api.status()).rejects.toThrow('bad-request: loopback only')
  })

  it('registers MemorySection and calls RPC normally when isLoopback is false', async () => {
    let registration: Parameters<BrowserContext['slots']['register']>[0] | undefined
    const ctx: BrowserContext = {
      connection: {
        isLoopback: false,
        rpc: {
          call: async () => ({
            ok: true,
            value: { enabled: true, root: '/data/memory', globalBytes: 12, workspaceCount: 1 },
          }),
        },
      },
      locale: {
        register: () => () => undefined,
        bind: () => key => en[key],
      },
      slots: {
        inject(_name, callback) { callback() },
        register(options) { registration = options; return () => undefined },
      },
      effect(callback) { callback() },
    }
    apply(ctx)
    const injected = registration!.inject()
    expect('loopback' in injected).toBe(false)
    await expect(injected.api.status()).resolves.toEqual({
      enabled: true,
      root: '/data/memory',
      globalBytes: 12,
      workspaceCount: 1,
    })
  })
})

describe('Session Workspace grouping', () => {
  it('groups by opaque Workspace id, keeps duplicate display names separate, and puts unassigned last', () => {
    const first = `workspace:${'1'.repeat(64)}` as WorkspaceId
    const second = `workspace:${'2'.repeat(64)}` as WorkspaceId
    const base = {
      title: null,
      latestReceipt: null,
      eligible: true as const,
      reason: null,
    }
    const sessions: SessionSummary[] = [
      { ...base, sessionId: 'newer', createdAt: 3, workspaceId: second, workspaceName: 'project' },
      { ...base, sessionId: 'older', createdAt: 2, workspaceId: first, workspaceName: 'project' },
      {
        ...base,
        sessionId: 'unassigned',
        createdAt: 1,
        workspaceId: null,
        workspaceName: null,
        eligible: false,
        reason: 'missing-cwd',
      },
    ]
    const groups = groupSessionsByWorkspace(sessions)
    expect(groups.map(group => [group.key, group.sessions.map(session => session.sessionId)])).toEqual([
      [first, ['older']],
      [second, ['newer']],
      ['unassigned', ['unassigned']],
    ])
  })
})

describe('Workspace draft batching', () => {
  const original = [{
    name: 'alpha',
    description: 'Original alpha.',
    type: 'project' as const,
    content: 'Alpha.\n',
  }, {
    name: 'beta',
    description: 'Original beta.',
    type: 'reference' as const,
    content: 'Beta.\n',
  }]

  it('builds deterministic deletes before changed and new puts', () => {
    const drafts: WorkspaceDraftRecord[] = [{
      draftId: 'existing:alpha',
      originalName: 'alpha',
      name: 'renamed-alpha',
      description: 'Renamed alpha.',
      type: 'feedback',
      content: 'Renamed.\n',
    }, {
      draftId: 'new:1',
      name: 'gamma',
      description: 'New gamma.',
      type: 'project',
      content: 'Gamma.\n',
    }]
    expect(buildWorkspaceChanges(original, drafts)).toEqual([
      { action: 'delete', name: 'alpha' },
      { action: 'delete', name: 'beta' },
      { action: 'put', record: {
        name: 'gamma',
        description: 'New gamma.',
        type: 'project',
        content: 'Gamma.\n',
      } },
      { action: 'put', record: {
        name: 'renamed-alpha',
        description: 'Renamed alpha.',
        type: 'feedback',
        content: 'Renamed.\n',
      } },
    ])
  })

  it('detects invalid drafts and emits no changes for an untouched copy', () => {
    const untouched = original.map(record => ({ ...record, draftId: `existing:${record.name}`, originalName: record.name }))
    expect(buildWorkspaceChanges(original, untouched)).toEqual([])
    expect(workspaceDraftIssue(untouched)).toBeUndefined()
    expect(workspaceDraftIssue([...untouched, { ...untouched[0]!, draftId: 'duplicate' }])).toBe('duplicate-name')
    expect(workspaceDraftIssue([{ ...untouched[0]!, name: '../escape' }])).toBe('name')
  })
})

describe('ConsolidationQueue', () => {
  const okResult = (sessionId: string): SessionConsolidateResponse => ({
    status: 'committed',
    recovered: false,
    reviewId: `review-${'a'.repeat(64)}`,
    attempt: 1,
    changeCount: sessionId.length,
    debugLoggingEnabled: false,
  })

  it('runs queued sessions strictly serially, deduplicates, and supports dequeue/clear', async () => {
    const started: string[] = []
    const resolvers = new Map<string, () => void>()
    const queue = new ConsolidationQueue({
      consolidateSession: async (sessionId) => {
        started.push(sessionId)
        await new Promise<void>((resolve) => { resolvers.set(sessionId, resolve) })
        return okResult(sessionId)
      },
    })

    expect(queue.enqueue('s1')).toBe(true)
    expect(queue.enqueue('s2')).toBe(true)
    expect(queue.enqueue('s3')).toBe(true)
    expect(queue.enqueue('s1')).toBe(false)
    expect(queue.enqueue('s2')).toBe(false)

    expect(started).toEqual(['s1'])
    expect(queue.getSnapshot().activeSessionId).toBe('s1')
    expect(queue.getSnapshot().queuedSessionIds).toEqual(['s2', 's3'])

    expect(queue.dequeue('s2')).toBe(true)
    expect(queue.dequeue('s1')).toBe(false)
    expect(queue.getSnapshot().queuedSessionIds).toEqual(['s3'])

    resolvers.get('s1')!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(started).toEqual(['s1', 's3'])
    expect(queue.getSnapshot().activeSessionId).toBe('s3')
    expect(queue.getSnapshot().results.s1?.status).toBe('committed')

    expect(queue.enqueue('s4')).toBe(true)
    queue.clearQueued()
    expect(queue.getSnapshot().queuedSessionIds).toEqual([])

    resolvers.get('s3')!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(started).toEqual(['s1', 's3'])
    expect(queue.getSnapshot().activeSessionId).toBeUndefined()
    expect(queue.getSnapshot().completedCount).toBe(2)
  })

  it('continues draining after an error and keeps running when all UI subscribers unmount', async () => {
    const started: string[] = []
    let releaseFirst: (() => void) | undefined
    const queue = new ConsolidationQueue({
      consolidateSession: async (sessionId) => {
        started.push(sessionId)
        if (sessionId === 's-fail') {
          await new Promise<void>((resolve) => { releaseFirst = resolve })
          throw new Error('network hiccup')
        }
        return okResult(sessionId)
      },
    })

    let notifications = 0
    const unsubscribe = queue.subscribe(() => { notifications += 1 })
    queue.enqueue('s-fail')
    queue.enqueue('s-ok')
    expect(notifications).toBeGreaterThan(0)

    // Simulate closing the Settings panel before the queue finishes.
    unsubscribe()
    releaseFirst!()
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(started).toEqual(['s-fail', 's-ok'])
    expect(queue.getSnapshot().activeSessionId).toBeUndefined()
    expect(queue.getSnapshot().errors['s-fail']).toBe('network hiccup')
    expect(queue.getSnapshot().results['s-ok']?.status).toBe('committed')
    expect(queue.getSnapshot().completedCount).toBe(2)
  })

  it('shares the same plugin-scoped queue instance across Settings panel mounts', () => {
    let registration: Parameters<BrowserContext['slots']['register']>[0] | undefined
    const ctx: BrowserContext = {
      connection: {
        isLoopback: true,
        rpc: { call: async () => { throw new Error('unused') } },
      },
      locale: {
        register: () => () => undefined,
        bind: () => key => key,
      },
      slots: {
        inject(_name, callback) { callback() },
        register(options) {
          registration = options
          return () => undefined
        },
      },
      effect(callback) { callback() },
    }
    apply(ctx)
    const firstMount = registration!.inject()
    const secondMount = registration!.inject()
    expect(firstMount.queue).toBeInstanceOf(ConsolidationQueue)
    expect(secondMount.queue).toBe(firstMount.queue)
  })

  it('preserves previous snapshot immutability when enqueue or recordResult clears prior entries', async () => {
    const queue = new ConsolidationQueue({
      consolidateSession: async (sessionId) => {
        if (sessionId === 's-err') throw new Error('boom')
        return okResult(sessionId)
      },
    })

    queue.enqueue('s-err')
    await new Promise(resolve => setTimeout(resolve, 10))
    const afterError = queue.getSnapshot()
    expect(afterError.errors['s-err']).toBe('boom')

    queue.recordResult('s-err', okResult('s-err'))
    const afterRecord = queue.getSnapshot()
    expect(afterError.errors['s-err']).toBe('boom')
    expect(afterRecord.errors['s-err']).toBeUndefined()
    expect(afterRecord.results['s-err']?.status).toBe('committed')

    queue.enqueue('s-err')
    const afterReenqueue = queue.getSnapshot()
    expect(afterRecord.results['s-err']?.status).toBe('committed')
    expect(afterReenqueue.results['s-err']).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 10))
  })
})

describe('Workspace memory collapsible cards', () => {
  it('toggles single draft expansion without mutating the previous set', () => {
    const initial = new Set<string>()
    const opened = toggleExpandedDraftId(initial, 'existing:cloud-deployment-plan')
    expect(initial.size).toBe(0)
    expect(opened.has('existing:cloud-deployment-plan')).toBe(true)

    const closed = toggleExpandedDraftId(opened, 'existing:cloud-deployment-plan')
    expect(closed.size).toBe(0)
    expect(opened.has('existing:cloud-deployment-plan')).toBe(true)
  })

  it('tracks whether all drafts are expanded and exposes balanced collapse locales', () => {
    const drafts = [
      { draftId: 'existing:alpha' },
      { draftId: 'existing:beta' },
    ]
    expect(areAllDraftsExpanded([], new Set())).toBe(false)
    expect(areAllDraftsExpanded(drafts, new Set())).toBe(false)
    expect(areAllDraftsExpanded(drafts, new Set(['existing:alpha']))).toBe(false)
    expect(areAllDraftsExpanded(drafts, new Set(['existing:alpha', 'existing:beta']))).toBe(true)
    expect(zh.expandAll).toBe('全部展开')
    expect(zh.collapseAll).toBe('全部折叠')
    expect(en.expandAll).toBe('Expand all')
    expect(en.collapseAll).toBe('Collapse all')
    expect(memorySectionCss).toContain('.dsh-mem-record-desc')
    expect(memorySectionCss).toContain('text-overflow: ellipsis')
  })
})

describe('Failure badges, guidance, and forced in-chat reconsolidation', () => {
  const makeSession = (state: NonNullable<SessionSummary['latestReceipt']>['state'], current = true): SessionSummary => ({
    sessionId: 'session-1',
    title: 'Test Session',
    createdAt: 1_700_000_000_000,
    workspaceId: 'ws-1' as WorkspaceId,
    workspaceName: 'App',
    eligible: true,
    reason: null,
    latestReceipt: {
      reviewId: `review-${'a'.repeat(64)}`,
      state,
      attempt: 1,
      current,
      completedAt: '2026-12-13T12:00:00.000Z',
    },
  })

  it('classifies current failure receipts into distinct badge and guidance kinds', () => {
    expect(sessionFailureKind(makeSession('evidence-too-large'))).toBe('too-large')
    expect(sessionFailureKind(makeSession('timeout'))).toBe('timeout')
    expect(sessionFailureKind(makeSession('provider-failed'))).toBe('provider-failed')
    expect(sessionFailureKind(makeSession('invalid-proposal'))).toBe('failed')
    expect(sessionFailureKind(makeSession('internal-error'))).toBe('failed')
    expect(sessionFailureKind(makeSession('committed'))).toBeUndefined()
    expect(sessionFailureKind(makeSession('in-chat-committed'))).toBeUndefined()
    expect(sessionFailureKind(makeSession('timeout', false))).toBeUndefined()
  })

  it('exposes warn/error tag styles, guidance copy, defined CSS tokens, and forceInChat payload/queue forwarding', async () => {
    expect(memorySectionCss).toContain('.dsh-mem-tag[data-tone="warn"]')
    expect(memorySectionCss).toContain('.dsh-mem-tag[data-tone="error"]')
    expect(memorySectionCss).toContain('.dsh-mem-session-guidance')
    // Ensure every referenced var(--mem-*) token is actually defined in .dsh-mem-page.
    const definedTokens = new Set(Array.from(memorySectionCss.matchAll(/(--mem-[a-z0-9-]+)\s*:/gu), m => m[1]))
    const usedTokens = new Set(Array.from(memorySectionCss.matchAll(/var\((--mem-[a-z0-9-]+)\)/gu), m => m[1]))
    for (const token of usedTokens) {
      expect(definedTokens.has(token), `CSS token ${token} is referenced but never defined`).toBe(true)
    }

    expect(zh.sessionBadgeTooLarge).toBe('内容过长')
    expect(zh.sessionBadgeTimeout).toBe('整理超时')
    expect(zh.sessionBadgeProviderFailed).toBe('模型调用失败')
    expect(zh.sessionBadgeFailed).toBe('整理失败')
    expect(zh.sessionGuideTooLarge).toContain('memory_update')
    expect(zh.sessionReconsolidate).toBe('重新整理')
    expect(en.sessionBadgeTimeout).toBe('Timed out')

    expect(parseSessionConsolidatePayload({ sessionId: 's1' })).toEqual({ sessionId: 's1' })
    expect(parseSessionConsolidatePayload({ sessionId: 's1', forceInChat: true })).toEqual({
      sessionId: 's1',
      forceInChat: true,
    })
    expect(() => parseSessionConsolidatePayload({ sessionId: 's1', forceInChat: 'yes' })).toThrow()
    expect(parseSessionIdPayload({ sessionId: 's1' })).toEqual({ sessionId: 's1' })
    expect(() => parseSessionIdPayload({ sessionId: 's1', forceInChat: true })).toThrow()

    const received: Array<{ sessionId: string; forceInChat?: boolean }> = []
    let releaseFirst: (() => void) | undefined
    const queue = new ConsolidationQueue({
      consolidateSession: async (sessionId, _signal, options) => {
        received.push({ sessionId, ...(options?.forceInChat === undefined ? {} : { forceInChat: options.forceInChat }) })
        if (sessionId === 's-block') {
          await new Promise<void>(resolve => { releaseFirst = resolve })
        }
        return {
          status: 'committed',
          recovered: false,
          reviewId: `review-${'a'.repeat(64)}`,
          attempt: 1,
          changeCount: 1,
          debugLoggingEnabled: false,
        }
      },
    })
    queue.enqueue('s-block')
    queue.enqueue('s-force', { forceInChat: true })
    queue.enqueue('s-inchat', { forceInChat: true })
    expect(queue.dequeue('s-inchat')).toBe(true)
    // Re-enqueueing without options must NOT inherit the old forceInChat flag.
    queue.enqueue('s-inchat')
    releaseFirst!()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(received).toEqual([
      { sessionId: 's-block' },
      { sessionId: 's-force', forceInChat: true },
      { sessionId: 's-inchat' },
    ])
  })
})

describe('MemorySection presentation and boundary guards', () => {
  const makeEligibleSession = (
    latestReceipt: SessionSummary['latestReceipt'] = null,
  ): SessionSummary => ({
    sessionId: 'session-boundary',
    title: 'Boundary Session',
    createdAt: 1_700_000_000_000,
    workspaceId: 'ws-1' as WorkspaceId,
    workspaceName: 'App',
    eligible: true,
    reason: null,
    latestReceipt,
  })

  const makeIneligibleSession = (
    reason: Extract<SessionSummary, { eligible: false }>['reason'],
  ): SessionSummary => ({
    sessionId: 'session-ineligible',
    title: 'Ineligible Session',
    createdAt: 1_700_000_000_000,
    workspaceId: 'ws-1' as WorkspaceId,
    workspaceName: 'App',
    eligible: false,
    reason,
    latestReceipt: null,
  })

  const makeReceipt = (
    state: NonNullable<SessionSummary['latestReceipt']>['state'],
    current = true,
  ): NonNullable<SessionSummary['latestReceipt']> => ({
    reviewId: `review-${'a'.repeat(64)}`,
    state,
    attempt: 1,
    current,
    completedAt: '2026-12-13T12:00:00.000Z',
  })

  it('protects unsaved drafts on workspaces, global, and settings tabs from Refresh', () => {
    expect(isCurrentTabDirty('workspaces', { workspaces: true, global: false, settings: false })).toBe(true)
    expect(isCurrentTabDirty('global', { workspaces: false, global: true, settings: false })).toBe(true)
    expect(isCurrentTabDirty('settings', { workspaces: false, global: false, settings: true })).toBe(true)
    expect(isCurrentTabDirty('sessions', { workspaces: true, global: true, settings: true })).toBe(false)
    expect(isCurrentTabDirty('global', { workspaces: true, global: false, settings: true })).toBe(false)
  })

  it('suppresses bogus attempt-0 debug log paths while preserving explicit or attempt>=1 paths', () => {
    const baseResult: SessionConsolidateResponse = {
      status: 'skipped',
      recovered: false,
      reviewId: `review-${'c'.repeat(64)}`,
      attempt: 0,
      changeCount: 0,
      debugLoggingEnabled: true,
    }
    expect(resolveDebugLogPath(undefined, '/tmp/memory')).toBeUndefined()
    expect(resolveDebugLogPath({ ...baseResult, debugLoggingEnabled: false, attempt: 1 }, '/tmp/memory')).toBeUndefined()
    expect(resolveDebugLogPath(baseResult, '/tmp/memory')).toBeUndefined()
    expect(resolveDebugLogPath({ ...baseResult, debugLogPath: '/custom/attempt-1.jsonl' }, '/tmp/memory'))
      .toBe('/custom/attempt-1.jsonl')
    expect(resolveDebugLogPath({ ...baseResult, attempt: 2 }, '/tmp/memory'))
      .toBe(`/tmp/memory/debug/${baseResult.reviewId}/attempt-2.jsonl`)
    expect(resolveDebugLogPath({ ...baseResult, attempt: 1 }, 'C:\\Users\\demo\\.dsh\\memory'))
      .toBe(`C:\\Users\\demo\\.dsh\\memory\\debug\\${baseResult.reviewId}\\attempt-1.jsonl`)
  })

  it('renders dedicated status badges for committing, cancelled, source-changed, and target-conflict receipts', () => {
    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('committing'))))
      .toEqual({ labelKey: 'sessionStateCommitting', tone: 'warn' })
    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('cancelled'))))
      .toEqual({ labelKey: 'sessionStateCancelled', tone: 'neutral' })
    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('source-changed'))))
      .toEqual({ labelKey: 'sessionStateSourceChanged', tone: 'warn' })
    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('target-conflict'))))
      .toEqual({ labelKey: 'sessionStateTargetConflict', tone: 'warn' })

    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('committed'))))
      .toEqual({ labelKey: 'sessionConsolidated', tone: 'success' })
    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('in-chat-committed'))))
      .toEqual({ labelKey: 'sessionInChatConsolidated', tone: 'neutral' })
    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('skipped'))))
      .toEqual({ labelKey: 'sessionSkipped', tone: 'neutral' })
    expect(resolveSessionStatusBadge(makeEligibleSession(makeReceipt('source-changed', false))))
      .toEqual({ labelKey: 'sessionEligible', tone: 'accent' })
    expect(resolveSessionStatusBadge(makeIneligibleSession('live')))
      .toEqual({ labelKey: 'sessionReasonLive', tone: 'neutral' })
  })

  it('makes the save footer sticky and marks dirty state via data-dirty', () => {
    const footerCssMatch = memorySectionCss.match(/\.dsh-mem-footer\s*\{[\s\S]*?\}/)
    expect(footerCssMatch?.[0]).toContain('position: sticky;')
    expect(footerCssMatch?.[0]).toContain('bottom: 0;')
    expect(memorySectionCss).toContain('.dsh-mem-footer[data-dirty="true"]')

    const componentSource = readFileSync(fileURLToPath(new URL('../src/client/MemorySection.tsx', import.meta.url)), 'utf8')
    expect(componentSource).toContain('<div className="dsh-mem-footer" data-dirty={String(workspaceDirty)}>')
    expect(componentSource).toContain('<div className="dsh-mem-footer" data-dirty={String(globalDirty)}>')
    expect(componentSource).toContain('<div className="dsh-mem-footer" data-dirty={String(settingsDirty)}>')
    expect(componentSource).not.toContain('props.loopback')
    expect(componentSource).toContain("t('forbidden')")
  })

  it('maps forbidden RPC errors to a localized forbidden state and preserves other errors', () => {
    expect(errorStateFromCause(new Error('forbidden: Memory management requires an owner session')))
      .toEqual({ kind: 'forbidden' })
    expect(errorStateFromCause(new Error('internal: disk error')))
      .toEqual({ kind: 'message', value: 'internal: disk error' })
    expect(errorStateFromCause('raw failure'))
      .toEqual({ kind: 'message', value: 'raw failure' })
  })
})
