import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  apply,
  ConsolidationCommitCoordinator,
  ConsolidationReceiptStore,
  InChatConsolidationStore,
  inject,
  MarkdownMemoryStore,
  SessionConsolidationRunner,
  SessionConsolidator,
} from '../src/index.ts'
import type { MemorySessionSnapshot } from '../src/host-contracts.ts'
import type { ConsolidationPlanReplay } from '../src/consolidation-replay.ts'
import { workerSessionIdOf } from '../src/consolidation-identity.ts'
import { SessionCatalog } from '../src/session-catalog.ts'
import {
  sessionIsConsolidated,
  sessionIsInChatConsolidated,
  sessionIsSkipped,
} from '../src/client/MemorySection.tsx'
import type { MemoryRpcResult, SessionSummary, WorkspaceId } from '../src/protocol.ts'

const roots: string[] = []
const previousDshHome = process.env.DSH_HOME

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
})

function validWorkspaceProposal() {
  return {
    outcome: 'changes',
    changes: [{
      action: 'put',
      record: {
        name: 'phase1-rule',
        description: '测试工作区记忆规则。',
        type: 'feedback',
        content: '核心结论：仅写入工作区。',
      },
      evidence: [{ fromSeq: 0, toSeq: 0 }],
    }],
  }
}

async function createRunnerFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-phase1-'))
  roots.push(root)
  const workspaceCwd = join(root, 'project')
  const store = new MarkdownMemoryStore(new Context(), join(root, 'memory'))
  store.initialize()
  let sourceRevision = 'source:v1'
  let live = false
  const snapshot = (): MemorySessionSnapshot => ({
    header: { id: 'session-1', createdAt: 100, cwd: workspaceCwd },
    revision: sourceRevision,
  })
  const persistence = {
    async listSnapshots() { return [snapshot()] },
    async inspect() {
      return {
        meta: snapshot().header,
        events: [{
          seq: 0,
          type: 'user/message',
          data: { content: [{ type: 'text', text: '记住这个项目约束。' }], source: { kind: 'user' } },
        }],
      }
    },
  }
  const agents = { get(id: string) { return live && id === 'session-1' ? { session: { id } } : undefined } }
  const consolidator = new SessionConsolidator(store, persistence, agents)
  const receipts = new ConsolidationReceiptStore(join(store.root, 'reviews'))
  const inChatStore = new InChatConsolidationStore(join(store.root, 'reviews'))
  const commits = new ConsolidationCommitCoordinator(store, consolidator, receipts)
  let workerCalls = 0
  const worker = {
    config: {
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      maxTokens: 8192,
      timeoutMs: 180000,
      maxInputBytes: 262144,
      maxSteps: 6,
      persistWorkerSessions: false,
    },
    async run(input: Parameters<SessionConsolidator['planProposal']>[0], attempt: number) {
      workerCalls += 1
      return {
        workerSessionId: workerSessionIdOf(input.reviewId, attempt),
        plan: consolidator.planProposal(input, validWorkspaceProposal()),
      }
    },
  }
  const replay: ConsolidationPlanReplay = {
    async loadPlan(_workerSessionId, input) {
      return consolidator.planProposal(input, validWorkspaceProposal())
    },
    async loadRecoveryPlan() {
      throw new Error('unused in phase1 test')
    },
  }
  const runner = new SessionConsolidationRunner(consolidator, worker, receipts, commits, replay, store, undefined, inChatStore)
  const catalog = new SessionCatalog(store, persistence, agents, receipts, () => ({}), () => false, () => false, inChatStore)
  return {
    root,
    workspaceCwd,
    store,
    receipts,
    inChatStore,
    runner,
    catalog,
    getWorkerCalls: () => workerCalls,
    setRevision: (rev: string) => { sourceRevision = rev },
    setLive: (value: boolean) => { live = value },
  }
}

describe('Phase 1 memory optimization enhancements', () => {
  it('omits ## General Tips from the default GLOBAL.md template', async () => {
    const { store } = await createRunnerFixture()
    const global = await store.readGlobal()
    expect(global.content).toContain('# Global Memory')
    expect(global.content).toContain('## User Profile')
    expect(global.content).toContain('## User Preferences')
    expect(global.content).not.toContain('## General Tips')
  })

  it('supports skip -> blocked consolidate -> unskip -> consolidate lifecycle with zero model calls while skipped', async () => {
    const fixture = await createRunnerFixture()

    const skipped = await fixture.runner.skip('session-1')
    expect(skipped).toMatchObject({ outcome: 'skipped', recovered: false })
    expect(fixture.getWorkerCalls()).toBe(0)

    // Adversarial Fix #4: runner.run() must treat skipped as an idempotent terminal state
    const blocked = await fixture.runner.run('session-1')
    expect(blocked).toMatchObject({ outcome: 'skipped', recovered: true })
    expect(fixture.getWorkerCalls()).toBe(0)

    // Undo skip restores consolidation eligibility
    const unskipped = await fixture.runner.unskip('session-1')
    expect(unskipped).toEqual({ unskipped: true, reviewId: skipped.receipt.reviewId })

    // Now consolidation runs normally
    const committed = await fixture.runner.run('session-1')
    expect(committed).toMatchObject({ outcome: 'committed', recovered: false })
    expect(fixture.getWorkerCalls()).toBe(1)

    // deleteSkipped must never delete a real committed receipt
    expect(fixture.receipts.deleteSkipped(committed.receipt.reviewId)).toBe(false)
    expect(fixture.receipts.read(committed.receipt.reviewId)?.state).toBe('committed')
  })

  it('promotes in-chat workspace consolidation marker when session ends and clears stale markers on skip/run', async () => {
    const fixture = await createRunnerFixture()
    const scope = fixture.store.scopeForCwd(fixture.workspaceCwd)

    // Live session records in-chat marker; should NOT promote while live
    fixture.setLive(true)
    fixture.inChatStore.record('session-1', scope.key)
    const whileLive = await fixture.catalog.list()
    expect(whileLive.sessions[0]?.latestReceipt).toBeNull()
    expect(fixture.inChatStore.get('session-1')).toBeDefined()

    // Session ends -> catalog.list() promotes marker into in-chat-committed receipt
    fixture.setLive(false)
    const afterEnd = await fixture.catalog.list()
    expect(afterEnd.sessions[0]?.latestReceipt).toMatchObject({ state: 'in-chat-committed', current: true })
    expect(fixture.inChatStore.get('session-1')).toBeUndefined()

    // Adversarial Fix #1: if v2 has a stale marker and runner.skip() is called directly, marker is cleared so v3 is not poisoned
    fixture.setRevision('source:v2')
    fixture.inChatStore.record('session-1', scope.key)
    await fixture.runner.skip('session-1')
    expect(fixture.inChatStore.get('session-1')).toBeUndefined()

    fixture.setRevision('source:v3')
    const v3List = await fixture.catalog.list()
    expect(v3List.sessions[0]?.latestReceipt).toMatchObject({ state: 'skipped', current: false })
  })

  it('never overwrites an existing committed receipt when promoting an in-chat marker (Adversarial Fix #2)', async () => {
    const fixture = await createRunnerFixture()
    const scope = fixture.store.scopeForCwd(fixture.workspaceCwd)

    const committed = await fixture.runner.run('session-1')
    expect(committed.outcome).toBe('committed')

    // Simulate a racing/stale marker for the same reviewId
    fixture.inChatStore.record('session-1', scope.key)
    const listed = await fixture.catalog.list()
    expect(listed.sessions[0]?.latestReceipt).toMatchObject({ state: 'committed', current: true })
    expect(fixture.inChatStore.get('session-1')).toBeUndefined()
  })

  it('wires sessions/skip, sessions/unskip, and in-chat marker recording through the plugin RPC & tool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-memory-plugin-p1-'))
    roots.push(root)
    process.env.DSH_HOME = root
    const workspaceCwd = join(root, 'repo')

    const ctx = new Context()
    let registeredTool: { execute(args: unknown, exec: unknown): Promise<unknown> } | undefined
    let rpcHandler: ((endpoint: string, payload: unknown, signal: AbortSignal) => Promise<MemoryRpcResult<unknown>>) | undefined
    let contextRenderer: ((context: { agent?: unknown }) => string) | undefined

    ctx.provide('systemPrompt', {
      section() { return () => undefined },
      context(entry: { text: (context: { agent?: unknown }) => string }) {
        contextRenderer = entry.text
        return () => undefined
      },
    })
    ctx.provide('tools', {
      register(tool: { execute(args: unknown, exec: unknown): Promise<unknown> }) {
        registeredTool = tool
        return () => undefined
      },
    })
    ctx.provide('connection', {
      rpc: {
        handle(_channel: string, handler: typeof rpcHandler) {
          rpcHandler = handler
          return async () => undefined
        },
      },
    })
    ctx.provide('sessionPersistence', {
      async listSnapshots() {
        return [
          { header: { id: 'sess-chat', createdAt: 20, cwd: workspaceCwd }, revision: 'rev:1' },
          { header: { id: 'sess-skip', createdAt: 10, cwd: workspaceCwd }, revision: 'rev:1' },
        ]
      },
      async inspect(id: string) {
        return { meta: { id, createdAt: 10, cwd: workspaceCwd }, events: [] }
      },
    })
    ctx.provide('agents', { get() { return undefined } })
    ctx.provide('sessions', { async flush() { return true } })
    ctx.provide('llm', {
      listProviders() { return [] },
      async listModels() { return [] },
      async resolveModelInfo() { return undefined },
    })

    const fiber = ctx.plugin({ inject, apply })
    await fiber.await()

    // Trigger observation + update_workspace in chat -> records in-chat marker
    const chatAgent = { session: { id: 'sess-chat', header: { id: 'sess-chat', cwd: workspaceCwd } } }
    contextRenderer?.({ agent: chatAgent })
    await registeredTool?.execute({
      change: {
        action: 'update_workspace',
        changes: [{
          action: 'put',
          name: 'chat-fact',
          description: '对话内记录。',
          type: 'project',
          content: '已在对话中整理。',
        }],
      },
    }, { agent: chatAgent })

    const signal = new AbortController().signal
    const listed = await rpcHandler?.('sessions/list', {}, signal)
    expect(listed).toMatchObject({
      ok: true,
      value: {
        sessions: [
          { sessionId: 'sess-chat', latestReceipt: { state: 'in-chat-committed', current: true } },
          { sessionId: 'sess-skip', latestReceipt: null },
        ],
      },
    })

    const skipped = await rpcHandler?.('sessions/skip', { sessionId: 'sess-skip' }, signal)
    expect(skipped).toMatchObject({ ok: true, value: { status: 'skipped', recovered: false, changeCount: 0 } })

    const unskipped = await rpcHandler?.('sessions/unskip', { sessionId: 'sess-skip' }, signal)
    expect(unskipped).toMatchObject({ ok: true, value: { unskipped: true } })

    await fiber.dispose()
  })

  it('classifies UI helper predicates accurately for skipped and in-chat-committed sessions', () => {
    const base = {
      sessionId: 's1',
      title: 'T',
      createdAt: 1,
      workspaceId: 'ws-1' as WorkspaceId,
      workspaceName: 'app',
      eligible: true as const,
      reason: null,
    }
    const inChat: SessionSummary = {
      ...base,
      latestReceipt: { reviewId: `review-${'a'.repeat(64)}`, state: 'in-chat-committed', attempt: 0, current: true, completedAt: '2026-12-06T00:00:00.000Z' },
    }
    const skipped: SessionSummary = {
      ...base,
      latestReceipt: { reviewId: `review-${'b'.repeat(64)}`, state: 'skipped', attempt: 0, current: true, completedAt: '2026-12-06T00:00:00.000Z' },
    }
    const staleSkipped: SessionSummary = {
      ...base,
      latestReceipt: { reviewId: `review-${'b'.repeat(64)}`, state: 'skipped', attempt: 0, current: false, completedAt: '2026-12-06T00:00:00.000Z' },
    }
    expect(sessionIsConsolidated(inChat)).toBe(true)
    expect(sessionIsInChatConsolidated(inChat)).toBe(true)
    expect(sessionIsSkipped(inChat)).toBe(false)

    expect(sessionIsConsolidated(skipped)).toBe(false)
    expect(sessionIsSkipped(skipped)).toBe(true)
    expect(sessionIsSkipped(staleSkipped)).toBe(false)
  })
})
