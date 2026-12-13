import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConsolidationCommitCoordinator,
  ConsolidationReceiptError,
  ConsolidationReceiptStore,
  type ConsolidationCommitInput,
} from '../src/consolidation-receipt.ts'
import type { MemorySessionSnapshot } from '../src/host-contracts.ts'
import { MarkdownMemoryStore } from '../src/memory-store.ts'
import { SessionConsolidator } from '../src/session-consolidator.ts'

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(proposal: unknown = validProposal()): Promise<{
  root: string
  store: MarkdownMemoryStore
  consolidator: SessionConsolidator
  receipts: ConsolidationReceiptStore
  coordinator: ConsolidationCommitCoordinator
  request: ConsolidationCommitInput
  setSourceRevision(value: string): void
}> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-receipt-'))
  roots.push(root)
  const workspaceCwd = join(root, 'project')
  const store = new MarkdownMemoryStore(new Context(), join(root, 'memory'))
  store.initialize()
  let sourceRevision = 'source:a'
  const currentSnapshot = (): MemorySessionSnapshot => ({
    header: { id: 'source-session', createdAt: 42, cwd: workspaceCwd },
    revision: sourceRevision,
  })
  const consolidator = new SessionConsolidator(store, {
    async listSnapshots() { return [currentSnapshot()] },
    async inspect() {
      return {
        meta: currentSnapshot().header,
        events: [{ seq: 0, type: 'user/message', data: {
          content: [{ type: 'text', text: 'Keep verification focused.' }],
          source: { kind: 'user' },
        } }],
      }
    },
  }, { get() { return undefined } })
  const input = await consolidator.prepare('source-session')
  const plan = consolidator.planProposal(input, proposal)
  const receipts = new ConsolidationReceiptStore(
    join(store.root, 'reviews'),
    () => new Date('2026-08-31T00:00:00.000Z'),
  )
  const coordinator = new ConsolidationCommitCoordinator(store, consolidator, receipts)
  return {
    root,
    store,
    consolidator,
    receipts,
    coordinator,
    request: {
      input,
      plan,
      attempt: 1,
      workerSessionId: 'session-worker-1',
      workerConfig: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    },
    setSourceRevision(value) { sourceRevision = value },
  }
}

function validProposal(): unknown {
  return {
    outcome: 'changes',
    changes: [{
      action: 'put',
      record: {
        name: 'verification-rule',
        description: 'Use focused verification.',
        type: 'feedback',
        content: 'Run the smallest relevant automated checks.',
      },
      evidence: [{ fromSeq: 0, toSeq: 0 }],
    }],
  }
}

describe('ConsolidationCommitCoordinator', () => {
  it('rejects replace-global proposals before entering the commit barrier', async () => {
    const proposal = validProposal() as { outcome: string; changes: unknown[] }
    await expect(setup({
      outcome: 'changes',
      changes: [{
        action: 'replace-global',
        content: '# Global Memory\n\n- Prefer concise answers.\n',
        evidence: [{ fromSeq: 0, toSeq: 0 }],
      }, ...proposal.changes],
    })).rejects.toThrow(/replace-global.*disabled/u)
  })

  it('retains read compatibility for historical receipts containing replace-global changes', async () => {
    const { receipts, request, store } = await setup()
    const reviewId = request.input.reviewId
    const directory = join(store.root, 'reviews')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `${reviewId}.md`), `---
format: 1
reviewId: ${reviewId}
consolidatorVersion: m3-multistep-global-v5
sourceSessionId: source-session
sourceRevision: source:a
coveredSeq:
  from: 0
  to: 0
workspaceKey: ${request.input.workspace.scope.key}
beforeRevision: ${request.input.workspace.revision}
plannedAfterRevision: ${request.input.workspace.revision}
state: committed
attempts:
  - attempt: 1
    workerSessionId: session-memory-${reviewId}-attempt-1
    provider: deepseek-official
    model: deepseek-v4-flash
    status: committed
proposalHash: sha256:${'b'.repeat(64)}
changes:
  - action: replace-global
    name: GLOBAL.md
    contentHash: sha256:${'c'.repeat(64)}
    evidence:
      - fromSeq: 0
        toSeq: 0
createdAt: 2026-08-31T00:00:00.000Z
completedAt: 2026-08-31T00:00:00.000Z
---
`, 'utf8')

    const parsed = receipts.read(reviewId)
    expect(parsed).toMatchObject({
      reviewId,
      state: 'committed',
      changes: [{ action: 'replace-global', name: 'GLOBAL.md' }],
    })
  })

  it('writes a minimal committing intent before one CAS commit and completes the receipt', async () => {
    const { coordinator, receipts, request, store } = await setup()
    const result = await coordinator.commit(request)

    expect(result).toMatchObject({ outcome: 'committed', recovered: false })
    expect(receipts.read(request.input.reviewId)).toEqual(result.receipt)
    expect((await store.readWorkspace(request.input.workspace.scope)).records).toMatchObject([
      { name: 'verification-rule', type: 'feedback' },
    ])
    const source = readFileSync(join(store.root, 'reviews', `${request.input.reviewId}.md`), 'utf8')
    expect(source).toContain('state: committed')
    expect(source).toContain('contentHash: sha256:')
    expect(source).not.toContain('Run the smallest relevant automated checks.')
    expect(source).not.toContain(request.input.workspace.scope.cwd)
  })

  it('records a normalized no-change without publishing a Workspace generation', async () => {
    const { coordinator, request, store } = await setup({ outcome: 'no-change', changes: [] })
    const commit = vi.spyOn(store, 'commitWorkspace')
    const result = await coordinator.commit(request)

    expect(result).toMatchObject({ outcome: 'no-change', recovered: false })
    expect(result.receipt).toMatchObject({ state: 'no-change', changes: [], completedAt: expect.any(String) })
    expect(commit).not.toHaveBeenCalled()
  })

  it('recovers a crash after durable intent but before the Workspace commit', async () => {
    const { coordinator, receipts, request, store } = await setup()
    const commit = vi.spyOn(store, 'commitWorkspace')
    commit.mockRejectedValueOnce(new Error('simulated process crash'))

    await expect(coordinator.commit(request)).rejects.toThrow('simulated process crash')
    expect(receipts.read(request.input.reviewId)?.state).toBe('committing')
    expect(receipts.listCommittingBySourceSession(request.input.source.sessionId))
      .toMatchObject([{ reviewId: request.input.reviewId, state: 'committing' }])

    const recovered = await coordinator.commit(request)
    expect(recovered).toMatchObject({ outcome: 'committed', recovered: true })
    expect(commit).toHaveBeenCalledTimes(2)
  })

  it('refuses recovery when the supplied plan does not match the durable intent', async () => {
    const { coordinator, consolidator, receipts, request, store } = await setup()
    vi.spyOn(store, 'commitWorkspace').mockRejectedValueOnce(new Error('simulated process crash'))
    await expect(coordinator.commit(request)).rejects.toThrow()

    const differentPlan = consolidator.planProposal(request.input, {
      outcome: 'changes',
      changes: [{
        action: 'put',
        record: {
          name: 'verification-rule',
          description: 'Use focused verification.',
          type: 'feedback',
          content: 'A different unrecorded proposal body.',
        },
        evidence: [{ fromSeq: 0, toSeq: 0 }],
      }],
    })
    await expect(coordinator.commit({ ...request, plan: differentPlan }))
      .rejects.toThrow(/does not match/)
    expect(receipts.read(request.input.reviewId)?.state).toBe('committing')
  })

  it('recovers a crash after the Workspace commit without writing it twice', async () => {
    const { coordinator, receipts, request, store } = await setup()
    const originalWrite = receipts.write.bind(receipts)
    let writes = 0
    vi.spyOn(receipts, 'write').mockImplementation((receipt) => {
      writes += 1
      if (writes === 2) throw new Error('simulated receipt completion crash')
      originalWrite(receipt)
    })
    const commit = vi.spyOn(store, 'commitWorkspace')

    await expect(coordinator.commit(request)).rejects.toThrow('simulated receipt completion crash')
    expect(receipts.read(request.input.reviewId)?.state).toBe('committing')
    expect(commit).toHaveBeenCalledTimes(1)

    vi.mocked(receipts.write).mockImplementation(originalWrite)
    const recovered = await coordinator.commit(request)
    expect(recovered).toMatchObject({ outcome: 'committed', recovered: true })
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('converges a changed recovery target to conflict without overwriting it', async () => {
    const { coordinator, receipts, request, store } = await setup()
    const commit = vi.spyOn(store, 'commitWorkspace')
    commit.mockRejectedValueOnce(new Error('simulated process crash'))
    await expect(coordinator.commit(request)).rejects.toThrow()
    commit.mockRestore()

    const current = await store.readWorkspace(request.input.workspace.scope)
    await store.commitWorkspace({
      scope: request.input.workspace.scope,
      expectedRevision: current.revision,
      changes: [{ action: 'put', record: {
        name: 'other-change',
        description: 'Concurrent durable change.',
        type: 'project',
        content: 'Do not overwrite this generation.',
      } }],
    })

    const recovered = await coordinator.commit(request)
    expect(recovered).toMatchObject({ outcome: 'target-conflict', recovered: true })
    expect(receipts.read(request.input.reviewId)?.state).toBe('target-conflict')
    expect((await store.readWorkspace(request.input.workspace.scope)).records).toMatchObject([
      { name: 'other-change' },
    ])
  })

  it('returns a completed review idempotently without another Workspace commit', async () => {
    const { coordinator, request, store } = await setup()
    const commit = vi.spyOn(store, 'commitWorkspace')
    await coordinator.commit(request)
    const repeated = await coordinator.commit(request)

    expect(repeated).toMatchObject({ outcome: 'committed', recovered: true })
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('rejects a changed source before writing a receipt', async () => {
    const { coordinator, receipts, request, setSourceRevision } = await setup()
    setSourceRevision('source:b')
    await expect(coordinator.commit(request)).rejects.toMatchObject({ code: 'unstable' })
    expect(receipts.read(request.input.reviewId)).toBeUndefined()
  })

  it('rejects any plan attempting to modify GLOBAL.md at commit coordinator depth and ignores concurrent GLOBAL.md edits during Workspace consolidation', async () => {
    const { coordinator, request, store } = await setup()
    const forgedPlan = {
      ...request.plan,
      globalPreview: {
        ...request.plan.globalPreview,
        changed: true,
        content: '# Forged Global\n',
      },
    }
    await expect(coordinator.commit({ ...request, plan: forgedPlan }))
      .rejects.toThrow(/cannot modify GLOBAL\.md/u)

    // User edits GLOBAL.md while a Workspace-only consolidation is in flight; Workspace commit must still succeed.
    const currentGlobal = await store.readGlobal()
    await store.commitGlobal({
      expectedRevision: currentGlobal.revision,
      content: `${currentGlobal.content}\n- User edited global during consolidation.\n`,
    })
    const committed = await coordinator.commit(request)
    expect(committed).toMatchObject({ outcome: 'committed', recovered: false })
  })
})

describe('ConsolidationReceiptStore', () => {
  it('finds the current source revision before a newer receipt for an older revision', async () => {
    const { coordinator, receipts, request } = await setup()
    const committed = await coordinator.commit(request)
    expect(receipts.latestBySourceSession('source-session', 'source:a')).toEqual(committed.receipt)
    expect(receipts.latestBySourceSession('source-session', 'source:newer')).toEqual(committed.receipt)
    expect(receipts.latestBySourceSession('unknown', 'source:a')).toBeUndefined()
  })

  it('serializes concurrent work for the same review id', async () => {
    const { receipts, request } = await setup()
    const order: string[] = []
    let releaseFirst: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const first = receipts.withReviewLock(request.input.reviewId, async () => {
      order.push('first-enter')
      await gate
      order.push('first-exit')
    })
    await Promise.resolve()
    const second = receipts.withReviewLock(request.input.reviewId, async () => {
      order.push('second-enter')
    })
    await Promise.resolve()
    expect(order).toEqual(['first-enter'])
    releaseFirst?.()
    await Promise.all([first, second])
    expect(order).toEqual(['first-enter', 'first-exit', 'second-enter'])
  })

  it('rejects malformed or path-like receipt identities and unknown disk fields', async () => {
    const { receipts, request, store } = await setup()
    expect(() => receipts.read('../escape')).toThrow(ConsolidationReceiptError)
    const directory = join(store.root, 'reviews')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `${request.input.reviewId}.md`), `---\nreviewId: ${request.input.reviewId}\nunknown: true\n---\n`, 'utf8')
    expect(() => receipts.read(request.input.reviewId)).toThrow(/missing or unknown/)
  })

  it('returns no pending receipts when the review directory does not exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-memory-empty-receipts-'))
    roots.push(root)
    const receipts = new ConsolidationReceiptStore(join(root, 'missing'))
    expect(receipts.listCommittingBySourceSession('source-session')).toEqual([])
    expect(() => receipts.listCommittingBySourceSession(' ')).toThrow(/must not be empty/)
  })

  it('skips a single corrupted receipt file during scans while keeping valid receipts intact', async () => {
    const { coordinator, request, store } = await setup()
    const committed = await coordinator.commit(request)
    expect(committed.outcome).toBe('committed')

    const warnings: string[] = []
    const dir = join(store.root, 'reviews')
    const corruptId = `review-${'f'.repeat(64)}`
    writeFileSync(join(dir, `${corruptId}.md`), 'not-valid-frontmatter', 'utf8')

    const resilient = new ConsolidationReceiptStore(dir, () => new Date(), message => warnings.push(message))
    const latest = resilient.latestBySourceSessions(new Map([['source-session', request.input.source.revision]]))
    expect(latest.get('source-session')?.reviewId).toBe(request.input.reviewId)
    expect(resilient.listCommittingBySourceSession('source-session')).toEqual([])
    expect(warnings.some(msg => msg.includes(`${corruptId}.md`))).toBe(true)
  })
})
