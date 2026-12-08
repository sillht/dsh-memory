import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemorySessionSnapshot } from '../src/host-contracts.ts'
import { MarkdownMemoryStore } from '../src/memory-store.ts'
import { SessionCatalog } from '../src/session-catalog.ts'
import type { ConsolidationReceiptStore } from '../src/consolidation-receipt.ts'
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

function snapshot(id: string, revision: string, createdAt: number, cwd?: string): MemorySessionSnapshot {
  return cwd === undefined
    ? { header: { id, createdAt }, revision }
    : { header: { id, createdAt, cwd }, revision }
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
        cachedSnapshot(header) {
          expect(header).toBe(cold.header)
          return { values: { title: 'Cold memory architecture' } }
        },
      },
    }))

    await expect(catalog.list()).resolves.toMatchObject({ sessions: [
      { sessionId: 'live', title: 'Live memory architecture', reason: 'live' },
      { sessionId: 'cold', title: 'Cold memory architecture' },
    ] })
  })

  it('fails soft when a cached title projection is absent or invalid', async () => {
    const invalid = snapshot('invalid', 'source:a', 2, '/work/project-alpha')
    const failed = snapshot('failed', 'source:b', 1, '/work/project-alpha')
    const catalog = new SessionCatalog(store(), {
      async listSnapshots() { return [invalid, failed] },
    }, { get() { return undefined } }, undefined, () => ({
      cached: {
        cachedSnapshot(header) {
          if (header.id === 'failed') throw new Error('cache unavailable')
          return { values: { title: 'bad\ntitle' } }
        },
      },
    }))

    await expect(catalog.list()).resolves.toMatchObject({ sessions: [
      { sessionId: 'invalid', title: null },
      { sessionId: 'failed', title: null },
    ] })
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
})
