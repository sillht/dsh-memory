import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemorySessionSnapshot } from '../src/host-contracts.ts'
import { MarkdownMemoryStore } from '../src/memory-store.ts'
import { SessionCatalog, hasUserMessagesAfterLastMemoryUpdate } from '../src/session-catalog.ts'
import { ConsolidationReceiptStore, InChatConsolidationStore } from '../src/consolidation-receipt.ts'
import { isConsolidationWorkspaceCwd } from '../src/consolidation-workspace.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function store(): MarkdownMemoryStore {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-session-catalog-'))
  roots.push(root)
  const value = new MarkdownMemoryStore(new Context(), join(root, 'memory'))
  value.initialize()
  return value
}

function snapshot(
  id: string,
  revision: string,
  createdAt: number,
  cwd?: string,
  origin?: string,
  isSeeded?: boolean,
): MemorySessionSnapshot {
  return {
    header: {
      id,
      createdAt,
      ...(cwd === undefined ? {} : { cwd }),
      ...(origin === undefined ? {} : { origin }),
      ...(isSeeded === undefined ? {} : { isSeeded }),
    },
    revision,
  }
}

describe('Session candidate catalog', () => {
  it('uses two backend-neutral snapshot reads and excludes live, cwd-less, and unstable Sessions', async () => {
    const memory = store()
    const first = [
      snapshot('eligible', 'source:a', 50, '/work/project-alpha'),
      snapshot('live', 'source:b', 40, '/work/project-beta'),
      snapshot('missing-cwd', 'source:c', 30),
      snapshot('changed', 'source:d1', 20, '/work/project-delta'),
      snapshot('relative', 'source:e', 10, 'relative/project'),
    ]
    const second = [
      snapshot('eligible', 'source:a', 50, '/work/project-alpha'),
      snapshot('live', 'source:b', 40, '/work/project-beta'),
      snapshot('missing-cwd', 'source:c', 30),
      snapshot('changed', 'source:d2', 20, '/work/project-delta'),
      snapshot('relative', 'source:e', 10, 'relative/project'),
    ]
    let calls = 0
    const catalog = new SessionCatalog(memory, {
      async listSnapshots() {
        calls += 1
        return calls === 1 ? first : second
      },
    }, {
      get(id) { return id === 'live' ? {} : undefined },
    })

    await expect(catalog.list()).resolves.toEqual({
      available: true,
      sessions: [
        { sessionId: 'eligible', title: null, createdAt: 50, workspaceId: memory.workspaceReferenceForCwd('/work/project-alpha').workspaceId, workspaceName: 'project-alpha', eligible: true, reason: null, latestReceipt: null },
        { sessionId: 'live', title: null, createdAt: 40, workspaceId: memory.workspaceReferenceForCwd('/work/project-beta').workspaceId, workspaceName: 'project-beta', eligible: false, reason: 'live', latestReceipt: null },
        { sessionId: 'missing-cwd', title: null, createdAt: 30, workspaceId: null, workspaceName: null, eligible: false, reason: 'missing-cwd', latestReceipt: null },
        { sessionId: 'changed', title: null, createdAt: 20, workspaceId: memory.workspaceReferenceForCwd('/work/project-delta').workspaceId, workspaceName: 'project-delta', eligible: false, reason: 'unstable', latestReceipt: null },
        { sessionId: 'relative', title: null, createdAt: 10, workspaceId: null, workspaceName: null, eligible: false, reason: 'workspace-unavailable', latestReceipt: null },
      ],
    })
    expect(calls).toBe(2)
  })

  it('omits worker ids and every Session in the internal consolidation Workspace', async () => {
    const source = snapshot('source', 'source:a', 2, '/work/project-alpha')
    const worker = snapshot(
      `session-memory-review-${'a'.repeat(64)}-attempt-1`,
      'source:b',
      1,
      '/work/project-alpha',
    )
    const internalWorkspace = '/memory/consolidator-workspace'
    const internalOrdinarySession = snapshot('ordinary-id', 'source:c', 3, internalWorkspace)
    const catalog = new SessionCatalog(store(), {
      async listSnapshots() { return [source, worker, internalOrdinarySession] },
    }, { get() { return undefined } }, undefined, undefined, cwd =>
      isConsolidationWorkspaceCwd(cwd, internalWorkspace))

    await expect(catalog.list()).resolves.toMatchObject({
      sessions: [{ sessionId: 'source' }],
    })
  })

  it('omits archived Sessions instead of presenting them as disabled candidates', async () => {
    const active = snapshot('active', 'source:a', 2, '/work/project-alpha')
    const archived = snapshot('archived', 'source:b', 1, '/work/project-alpha')
    const catalog = new SessionCatalog(store(), {
      async listSnapshots() { return [active, archived] },
    }, { get() { return undefined } }, undefined, undefined, undefined, id => id === 'archived')

    await expect(catalog.list()).resolves.toMatchObject({
      sessions: [{ sessionId: 'active' }],
    })
  })

  it('excludes non-top-level Sessions (subagent and side) while retaining top-level and forked Sessions', async () => {
    const main = snapshot('main', 'source:a', 4, '/work/project-alpha')
    const forked = snapshot('forked', 'source:f', 3, '/work/project-alpha', undefined, true)
    const subagent = snapshot('sub', 'source:b', 2, '/work/project-alpha', 'subagent')
    const side = snapshot('side', 'source:c', 1, '/work/project-alpha', 'side', true)
    const catalog = new SessionCatalog(store(), {
      async listSnapshots() { return [main, forked, subagent, side] },
    }, { get() { return undefined } })

    const result = await catalog.list()
    expect(result.sessions).toMatchObject([
      { sessionId: 'main' },
      { sessionId: 'forked', forked: true },
    ])
    expect(result.sessions[0]?.forked).toBeUndefined()
  })

  it('reads live and cold titles from projection cuts without loading Session logs', async () => {
    const memory = store()
    const live = snapshot('live', 'source:a', 2, '/work/project-alpha')
    const cold = snapshot('cold', 'source:b', 1, '/work/project-alpha')
    const liveSession = { id: 'live' }
    const catalog = new SessionCatalog(memory, {
      async listSnapshots() { return [live, cold] },
    }, {
      get(id) { return id === 'live' ? { session: liveSession } : undefined },
    }, undefined, () => ({
      live: {
        snapshot(session) {
          expect(session).toBe(liveSession)
          return { values: { title: 'Live memory architecture' } }
        },
      },
      cached: {
        getStatesFromCache(header, keys, options) {
          expect(header).toBe(cold.header)
          expect(keys).toEqual(['title'])
          expect(options).toEqual({ acceptLowerFormatVersion: true })
          return { states: { title: 'Cold memory architecture' } }
        },
      },
    }))

    await expect(catalog.list()).resolves.toMatchObject({ sessions: [
      { sessionId: 'live', title: 'Live memory architecture', reason: 'live' },
      { sessionId: 'cold', title: 'Cold memory architecture' },
    ] })
  })

  it('fails soft and logs once when cached title lookup is absent, invalid, or throws', async () => {
    const invalid = snapshot('invalid', 'source:a', 3, '/work/project-alpha')
    const failed1 = snapshot('failed-1', 'source:b', 2, '/work/project-alpha')
    const failed2 = snapshot('failed-2', 'source:c', 1, '/work/project-alpha')
    const warnings: string[] = []
    const catalog = new SessionCatalog(store(), {
      async listSnapshots() { return [invalid, failed1, failed2] },
    }, { get() { return undefined } }, undefined, () => ({
      cached: {
        getStatesFromCache(header) {
          if (header.id.startsWith('failed-')) throw new Error('cache unavailable')
          return { states: { title: 'bad\ntitle' } }
        },
      },
    }), undefined, undefined, undefined, undefined, message => warnings.push(message))

    await expect(catalog.list()).resolves.toMatchObject({ sessions: [
      { sessionId: 'invalid', title: null },
      { sessionId: 'failed-1', title: null },
      { sessionId: 'failed-2', title: null },
    ] })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('cache unavailable')
  })

  it('marks a missing or duplicate second observation unstable', async () => {
    const first = [snapshot('missing', 'source:a', 2, '/work/missing'), snapshot('duplicate', 'source:b', 1, '/work/duplicate')]
    let calls = 0
    const catalog = new SessionCatalog(store(), {
      async listSnapshots() {
        calls += 1
        return calls === 1 ? first : [
          snapshot('duplicate', 'source:b', 1, '/work/duplicate'),
          snapshot('duplicate', 'source:b', 1, '/work/duplicate'),
        ]
      },
    }, { get() { return undefined } })
    const result = await catalog.list()
    expect(result.sessions.map(session => [session.sessionId, session.reason])).toEqual([
      ['missing', 'unstable'],
      ['duplicate', 'unstable'],
    ])
  })

  it('projects a receipt as current or older without exposing Host-only fields', async () => {
    const source = snapshot('eligible', 'source:new', 50, '/work/project-alpha')
    const receipts = {
      latestBySourceSessions() {
        return new Map([['eligible', {
          reviewId: `review-${'a'.repeat(64)}`,
          state: 'committed',
          sourceRevision: 'source:old',
          attempts: [{ attempt: 2 }],
          completedAt: '2026-08-31T00:00:00.000Z',
        }]])
      },
    } as unknown as ConsolidationReceiptStore
    const catalog = new SessionCatalog(store(), {
      async listSnapshots() { return [source] },
    }, { get() { return undefined } }, receipts)

    await expect(catalog.list()).resolves.toMatchObject({
      sessions: [{
        latestReceipt: {
          state: 'committed',
          attempt: 2,
          current: false,
          completedAt: '2026-08-31T00:00:00.000Z',
        },
      }],
    })
  })

  it('displays original non-ASCII Workspace names consistently with MemoryStore and backfills legacy directories only if they exist', async () => {
    const memory = store()
    const legacyScope = memory.scopeForCwd('/work/07-工作区')
    const absentScope = memory.scopeForCwd('/work/纯中文空间')

    // Simulate a legacy workspace directory without .workspace.json
    mkdirSync(legacyScope.directory, { recursive: true })
    writeFileSync(join(legacyScope.directory, 'MEMORY.md'), '<!-- Generated by dsh-memory. Do not edit directly. -->\n', 'utf8')

    const sessions = [
      snapshot('s-legacy', 'source:1', 20, '/work/07-工作区'),
      snapshot('s-absent', 'source:2', 10, '/work/纯中文空间'),
    ]
    const catalog = new SessionCatalog(memory, {
      async listSnapshots() { return sessions },
    }, { get() { return undefined } })

    const listed = await catalog.list()
    expect(listed.sessions).toMatchObject([
      {
        sessionId: 's-legacy',
        workspaceId: memory.workspaceReferenceForCwd('/work/07-工作区').workspaceId,
        workspaceName: '07-工作区',
      },
      {
        sessionId: 's-absent',
        workspaceId: memory.workspaceReferenceForCwd('/work/纯中文空间').workspaceId,
        workspaceName: '纯中文空间',
      },
    ])

    // Legacy existing workspace directory gets metadata backfilled so both lists match
    expect(existsSync(join(legacyScope.directory, '.workspace.json'))).toBe(true)
    expect(memory.listWorkspaces().workspaces).toMatchObject([{
      workspaceId: memory.workspaceReferenceForCwd('/work/07-工作区').workspaceId,
      displayName: '07-工作区',
    }])
    // Absent workspace directory must NOT be created
    expect(existsSync(absentScope.directory)).toBe(false)
  })

  it('promotes in-chat marker only when no user messages follow the last successful memory_update', async () => {
    const memory = store()
    const receiptsDir = join(memory.root, 'reviews')
    const receipts = new ConsolidationReceiptStore(receiptsDir)
    const inChat = new InChatConsolidationStore(receiptsDir)
    const scope = memory.scopeForCwd('/work/app')

    inChat.record('mid-chat-session', scope.key)
    inChat.record('end-chat-session', scope.key)

    const eventsById: Record<string, unknown[]> = {
      'mid-chat-session': [
        { seq: 1, type: 'user/message', data: { source: { kind: 'user' } } },
        { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'memory_update' }] } } },
        { seq: 3, type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'c1' } } } },
        { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Saved.' }] } } },
        // User kept chatting afterwards!
        { seq: 5, type: 'user/message', data: { source: { kind: 'user' } } },
        { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'More work done.' }] } } },
      ],
      'end-chat-session': [
        { seq: 1, type: 'user/message', data: { source: { kind: 'user' } } },
        { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c2', name: 'memory_update' }] } } },
        { seq: 3, type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'c2' } } } },
        // Only assistant closing reply + system compaction follow.
        { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done!' }] } } },
        { seq: 5, type: 'turn/end', data: {} },
      ],
    }

    expect(hasUserMessagesAfterLastMemoryUpdate(eventsById['mid-chat-session']!)).toBe(true)
    expect(hasUserMessagesAfterLastMemoryUpdate(eventsById['end-chat-session']!)).toBe(false)

    const catalog = new SessionCatalog(
      memory,
      {
        listSnapshots: async () => [
          snapshot('mid-chat-session', 'rev-mid', 100, '/work/app'),
          snapshot('end-chat-session', 'rev-end', 200, '/work/app'),
        ],
        inspect: async id => ({ events: eventsById[id] ?? [] }),
      },
      { get: () => undefined },
      receipts,
      () => ({}),
      () => false,
      () => false,
      inChat,
    )

    const list = await catalog.list()
    const mid = list.sessions.find(s => s.sessionId === 'mid-chat-session')
    const end = list.sessions.find(s => s.sessionId === 'end-chat-session')
    expect(mid?.latestReceipt).toBeNull()
    expect(end?.latestReceipt?.state).toBe('in-chat-committed')
    expect(end?.latestReceipt?.current).toBe(true)
    expect(inChat.get('mid-chat-session')).toBeUndefined()
    expect(inChat.get('end-chat-session')).toBeUndefined()
  })

  it('recognizes canonical DSH tool/call events, ignores replace_global and failed memory_update, and guards CAS marker clear', () => {
    const eventsWithToolCallAndGlobal = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' } } },
      {
        seq: 2,
        type: 'tool/call',
        data: { callId: 'c-ws', name: 'memory_update', arguments: { change: { action: 'update_workspace', changes: [] } } },
      },
      { seq: 3, type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'c-ws' }, content: [{ type: 'text', text: '{"scope":"workspace"}' }] } } },
      // User keeps talking and later only updates GLOBAL.md or triggers a failed memory_update.
      { seq: 4, type: 'user/message', data: { source: { kind: 'user' } } },
      {
        seq: 5,
        type: 'tool/call',
        data: { callId: 'c-global', name: 'memory_update', arguments: { change: { action: 'replace_global', content: '# G' } } },
      },
      { seq: 6, type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'c-global' }, content: [{ type: 'text', text: '{"scope":"global"}' }] } } },
      {
        seq: 7,
        type: 'tool/call',
        data: { callId: 'c-fail', name: 'memory_update', arguments: { change: { action: 'update_workspace', changes: [] } } },
      },
      { seq: 8, type: 'tool/result', data: { message: { isError: true, source: { kind: 'tool', callId: 'c-fail' } } } },
    ]
    expect(hasUserMessagesAfterLastMemoryUpdate(eventsWithToolCallAndGlobal)).toBe(true)

    const endCanonicalToolCall = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' } } },
      {
        seq: 2,
        type: 'tool/call',
        data: { callId: 'c-end', name: 'memory_update', arguments: { change: { action: 'update_workspace', changes: [] } } },
      },
      { seq: 3, type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'c-end' } } } },
      { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Saved.' }] } } },
    ]
    expect(hasUserMessagesAfterLastMemoryUpdate(endCanonicalToolCall)).toBe(false)

    // Fallback timestamp normalization handles both ISO strings and Unix seconds.
    expect(hasUserMessagesAfterLastMemoryUpdate(
      [{ seq: 2, type: 'user/message', timestamp: '2026-12-13T12:05:00.000Z', data: { source: { kind: 'user' } } }],
      '2026-12-13T12:00:00.000Z',
    )).toBe(true)
    expect(hasUserMessagesAfterLastMemoryUpdate(
      [{ seq: 2, type: 'user/message', timestamp: Math.floor(Date.parse('2026-12-13T12:05:00.000Z') / 1000), data: { source: { kind: 'user' } } }],
      '2026-12-13T12:00:00.000Z',
    )).toBe(true)

    // CAS clear must not delete a newer marker written concurrently.
    const memory = store()
    let nowIso = '2026-12-13T10:00:00.000Z'
    const inChat = new InChatConsolidationStore(join(memory.root, 'reviews'), () => new Date(nowIso))
    inChat.record('s-cas', 'ws-key')
    const staleRecordedAt = inChat.get('s-cas')!.recordedAt
    nowIso = '2026-12-13T10:05:00.000Z'
    inChat.record('s-cas', 'ws-key')
    inChat.clear('s-cas', staleRecordedAt)
    expect(inChat.get('s-cas')?.recordedAt).toBe('2026-12-13T10:05:00.000Z')
    inChat.clear('s-cas', '2026-12-13T10:05:00.000Z')
    expect(inChat.get('s-cas')).toBeUndefined()
  })

  it('isolates a corrupted Workspace during in-chat marker promotion so sessions/list still succeeds', async () => {
    const memory = store()
    const receiptsDir = join(memory.root, 'reviews')
    const receipts = new ConsolidationReceiptStore(receiptsDir)
    const inChat = new InChatConsolidationStore(receiptsDir)
    const corruptScope = memory.scopeForCwd('/work/corrupt-inchat')
    mkdirSync(corruptScope.directory, { recursive: true })
    writeFileSync(join(corruptScope.directory, 'bad.md'), 'broken-frontmatter', 'utf8')
    inChat.record('s-corrupt', corruptScope.key)

    const warnings: string[] = []
    const catalog = new SessionCatalog(
      memory,
      {
        listSnapshots: async () => [
          snapshot('s-corrupt', 'rev-1', 200, '/work/corrupt-inchat'),
          snapshot('s-healthy', 'rev-2', 100, '/work/healthy-ws'),
        ],
        inspect: async () => ({ events: [] }),
      },
      { get: () => undefined },
      receipts,
      () => ({}),
      () => false,
      () => false,
      inChat,
      undefined,
      message => warnings.push(message),
    )

    const listed = await catalog.list()
    expect(listed.sessions.map(s => s.sessionId)).toEqual(['s-corrupt', 's-healthy'])
    expect(warnings.some(msg => msg.includes('s-corrupt'))).toBe(true)
  })
})
