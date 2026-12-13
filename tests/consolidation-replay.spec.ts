import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConsolidationReplayError,
  WorkerSessionPlanReplay,
} from '../src/consolidation-replay.ts'
import type { ConsolidationReceipt } from '../src/consolidation-receipt.ts'
import { CONSOLIDATION_PROPOSAL_TOOL, renderConsolidationWorkerInput } from '../src/consolidation-worker.ts'
import { MarkdownMemoryStore } from '../src/memory-store.ts'
import { SessionConsolidator, type SessionConsolidationInput } from '../src/session-consolidator.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(): Promise<{
  input: SessionConsolidationInput
  consolidator: SessionConsolidator
  events: unknown[]
}> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-replay-'))
  roots.push(root)
  const store = new MarkdownMemoryStore(new Context(), join(root, 'memory'))
  store.initialize()
  const snapshot = {
    header: { id: 'source-session', createdAt: 42, cwd: '/work/replay' },
    revision: 'source:a',
  }
  const consolidator = new SessionConsolidator(store, {
    async listSnapshots() { return [snapshot] },
    async inspect() {
      return {
        meta: snapshot.header,
        events: [{ seq: 0, type: 'user/message', data: {
          content: [{ type: 'text', text: 'Remember this.' }],
          source: { kind: 'user' },
        } }],
      }
    },
  }, { get() { return undefined } })
  const input = await consolidator.prepare('source-session')
  const proposal = {
    outcome: 'changes',
    changes: [{
      action: 'put',
      record: {
        name: 'replayed-rule',
        description: 'Recovered from the worker Session.',
        type: 'project',
        content: 'Replay the exact accepted proposal.',
      },
      evidence: [{ fromSeq: 0, toSeq: 0 }],
    }],
  }
  return {
    input,
    consolidator,
    events: [
      {
        type: 'user/message',
        seq: 0,
        data: {
          role: 'user',
          source: { kind: 'plugin', plugin: 'dsh-memory' },
          content: [{ type: 'text', text: renderConsolidationWorkerInput(input) }],
        },
      },
      {
        type: 'tool/call',
        seq: 1,
        data: { name: CONSOLIDATION_PROPOSAL_TOOL, arguments: JSON.stringify({ final: true, ...proposal }) },
      },
    ],
  }
}

describe('WorkerSessionPlanReplay', () => {
  it('rebuilds the validated plan from backend-neutral logical events', async () => {
    const { input, consolidator, events } = await fixture()
    const replay = new WorkerSessionPlanReplay({
      async listSnapshots() { return [] },
      async inspect() { return { meta: { id: 'worker', createdAt: 1 }, events } },
    }, consolidator)

    await expect(replay.loadPlan('worker', input)).resolves.toMatchObject({
      proposal: { outcome: 'changes', changes: [{ action: 'put', record: { name: 'replayed-rule' } }] },
      preview: { changed: true },
    })
    const receipt: ConsolidationReceipt = {
      format: 1,
      reviewId: input.reviewId,
      consolidatorVersion: input.consolidatorVersion,
      sourceSessionId: input.source.sessionId,
      sourceRevision: input.source.revision,
      coveredSeq: { from: 0, to: 0 },
      workspaceKey: input.workspace.scope.key,
      beforeRevision: input.workspace.revision,
      plannedAfterRevision: consolidator.planProposal(input, JSON.parse(
        (() => {
          const value = JSON.parse((events[1] as { data: { arguments: string } }).data.arguments)
          return JSON.stringify({ outcome: value.outcome, changes: value.changes })
        })(),
      )).preview.revision,
      state: 'committing',
      attempts: [{
        attempt: 1,
        workerSessionId: 'worker',
        provider: 'test',
        model: 'test',
        status: 'proposed',
      }],
      proposalHash: 'sha256:test',
      changes: [],
      createdAt: '2026-08-31T00:00:00.000Z',
    }
    await expect(replay.loadRecoveryPlan('worker', receipt, input.workspace)).resolves.toMatchObject({
      proposal: { outcome: 'changes' },
    })
    await expect(replay.loadRecoveryPlan('worker', { ...receipt, sourceSessionId: 'other' }, input.workspace))
      .rejects.toThrow(/does not match/)
  })

  it('rejects missing, repeated, malformed, or mismatched replay evidence', async () => {
    const { input, consolidator, events } = await fixture()
    const load = async (candidate: readonly unknown[]) => new WorkerSessionPlanReplay({
      async listSnapshots() { return [] },
      async inspect() { return { meta: { id: 'worker', createdAt: 1 }, events: candidate } },
    }, consolidator).loadPlan('worker', input)

    await expect(load(events.filter((_, index) => index !== 0))).rejects.toBeInstanceOf(ConsolidationReplayError)
    await expect(load([...events, events[1]])).rejects.toThrow(/exactly one final proposal/)
    const malformed = structuredClone(events) as Array<{ type: string; data: Record<string, unknown> }>
    malformed[1]!.data.arguments = '{'
    await expect(load(malformed)).rejects.toThrow(/valid JSON/)
    const mismatched = structuredClone(events) as Array<{ type: string; data: Record<string, unknown> }>
    const message = mismatched[0]!.data as { content: Array<{ text: string }> }
    message.content[0]!.text = message.content[0]!.text.replace(input.reviewId, `review-${'b'.repeat(64)}`)
    await expect(load(mismatched)).rejects.toThrow(/does not match/)
  })

  it('accepts DSH format v4 producer-owned plugin:dsh-memory evidence source', async () => {
    const { input, consolidator, events } = await fixture()
    const v4Events = structuredClone(events) as Array<{ type: string; data: Record<string, unknown> }>
    v4Events[0]!.data.source = { kind: 'plugin:dsh-memory' }
    const replay = new WorkerSessionPlanReplay({
      async listSnapshots() { return [] },
      async inspect() { return { meta: { id: 'worker', createdAt: 1 }, events: v4Events } },
    }, consolidator)
    await expect(replay.loadPlan('worker', input)).resolves.toMatchObject({
      proposal: { outcome: 'changes', changes: [{ action: 'put', record: { name: 'replayed-rule' } }] },
    })
  })

  it('ignores malformed drafts and rejected final proposals when tool/result confirms an accepted final proposal', async () => {
    const { input, consolidator, events } = await fixture()
    const validCallArgs = (events[1] as { data: { arguments: string } }).data.arguments
    const auditedEvents = [
      events[0],
      {
        type: 'tool/call',
        seq: 1,
        data: { callId: 'call-malformed', name: CONSOLIDATION_PROPOSAL_TOOL, arguments: '{bad json' },
      },
      {
        type: 'tool/result',
        seq: 2,
        data: { error: 'invalid JSON', message: { isError: true, source: { callId: 'call-malformed' } } },
      },
      {
        type: 'tool/call',
        seq: 3,
        data: { callId: 'call-rejected-final', name: CONSOLIDATION_PROPOSAL_TOOL, arguments: JSON.stringify({ final: true, outcome: 'changes', changes: [] }) },
      },
      {
        type: 'tool/result',
        seq: 4,
        data: {
          message: {
            source: { callId: 'call-rejected-final' },
            content: [{ type: 'text', text: JSON.stringify({ accepted: false, message: 'changes must not be empty' }) }],
          },
        },
      },
      {
        type: 'tool/call',
        seq: 5,
        data: { callId: 'call-accepted-final', name: CONSOLIDATION_PROPOSAL_TOOL, arguments: validCallArgs },
      },
      {
        type: 'tool/result',
        seq: 6,
        data: {
          message: {
            source: { callId: 'call-accepted-final' },
            content: [{ type: 'text', text: JSON.stringify({ accepted: true, message: 'accepted' }) }],
          },
        },
      },
    ]

    const replay = new WorkerSessionPlanReplay({
      async listSnapshots() { return [] },
      async inspect() { return { meta: { id: 'worker', createdAt: 1 }, events: auditedEvents } },
    }, consolidator)
    await expect(replay.loadPlan('worker', input)).resolves.toMatchObject({
      proposal: { outcome: 'changes', changes: [{ action: 'put', record: { name: 'replayed-rule' } }] },
    })

    // If no final proposal was accepted, replay must fail.
    const rejectedOnly = auditedEvents.slice(0, 5)
    const rejectedReplay = new WorkerSessionPlanReplay({
      async listSnapshots() { return [] },
      async inspect() { return { meta: { id: 'worker', createdAt: 1 }, events: rejectedOnly } },
    }, consolidator)
    await expect(rejectedReplay.loadPlan('worker', input)).rejects.toThrow(/exactly one final proposal/)
  })

  it('matches Workspace revisions during recovery even when hand-edited YAML formatting differs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-memory-replay-yaml-'))
    roots.push(root)
    const store = new MarkdownMemoryStore(new Context(), join(root, 'memory'))
    store.initialize()
    const scope = store.scopeForCwd('/work/yaml-format')
    const empty = await store.readWorkspace(scope)
    await store.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [{
        action: 'put',
        record: {
          name: 'existing-rule',
          description: 'Hand editable YAML.',
          type: 'project',
          content: 'Keep formatting resilient.\n',
        },
      }],
    })
    // Rewrite with different YAML key order and quoted scalar formatting.
    writeFileSync(
      join(scope.directory, 'existing-rule.md'),
      '---\ndescription: "Hand editable YAML."\nmetadata:\n  type: "project"\nname: "existing-rule"\n---\n\nKeep formatting resilient.\n',
      'utf8',
    )

    const snapshot = {
      header: { id: 'source-session', createdAt: 42, cwd: '/work/yaml-format' },
      revision: 'source:a',
    }
    const consolidator = new SessionConsolidator(store, {
      async listSnapshots() { return [snapshot] },
      async inspect() {
        return {
          meta: snapshot.header,
          events: [{ seq: 0, type: 'user/message', data: {
            content: [{ type: 'text', text: 'Update rule.' }],
            source: { kind: 'user' },
          } }],
        }
      },
    }, { get() { return undefined } })
    const input = await consolidator.prepare('source-session')
    const proposal = {
      outcome: 'changes',
      changes: [{
        action: 'put',
        record: {
          name: 'new-rule',
          description: 'Added after hand edit.',
          type: 'feedback',
          content: 'Recovery should succeed.',
        },
        evidence: [{ fromSeq: 0, toSeq: 0 }],
      }],
    }
    const plan = consolidator.planProposal(input, proposal)
    const events = [
      {
        type: 'user/message',
        seq: 0,
        data: {
          role: 'user',
          source: { kind: 'plugin:dsh-memory' },
          content: [{ type: 'text', text: renderConsolidationWorkerInput(input) }],
        },
      },
      {
        type: 'tool/call',
        seq: 1,
        data: { callId: 'c1', name: CONSOLIDATION_PROPOSAL_TOOL, arguments: JSON.stringify({ final: true, ...proposal }) },
      },
      {
        type: 'tool/result',
        seq: 2,
        data: { message: { source: { callId: 'c1' }, content: [{ type: 'text', text: JSON.stringify({ accepted: true, message: 'ok' }) }] } },
      },
    ]
    const receipt: ConsolidationReceipt = {
      format: 1,
      reviewId: input.reviewId,
      consolidatorVersion: input.consolidatorVersion,
      sourceSessionId: input.source.sessionId,
      sourceRevision: input.source.revision,
      coveredSeq: { from: 0, to: 0 },
      workspaceKey: input.workspace.scope.key,
      beforeRevision: input.workspace.revision,
      plannedAfterRevision: plan.preview.revision,
      state: 'committing',
      attempts: [{ attempt: 1, workerSessionId: 'worker', provider: 'test', model: 'test', status: 'proposed' }],
      proposalHash: 'sha256:test',
      changes: [],
      createdAt: '2026-12-13T00:00:00.000Z',
    }
    const replay = new WorkerSessionPlanReplay({
      async listSnapshots() { return [] },
      async inspect() { return { meta: { id: 'worker', createdAt: 1 }, events } },
    }, consolidator)
    await expect(replay.loadRecoveryPlan('worker', receipt, input.workspace)).resolves.toMatchObject({
      preview: { revision: plan.preview.revision },
    })
  })
})
