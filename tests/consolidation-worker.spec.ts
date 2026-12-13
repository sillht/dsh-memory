import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONSOLIDATION_PROPOSAL_TOOL,
  ConsolidationEvidenceTooLargeError,
  ConsolidationTimeoutError,
  ConsolidationWorkerError,
  ConsolidationProviderError,
  SessionConsolidationWorker,
  renderConsolidationWorkerInput,
  resolveConsolidationWorkerConfig,
  type ConsolidationDirectLlm,
  type ConsolidationWorkerAgents,
  type ConsolidationPreStepListener,
  type ConsolidationAgentErrorListener,
  type ConsolidationWorkerScope,
} from '../src/consolidation-worker.ts'
import { ConsolidationDebugStore } from '../src/consolidation-debug.ts'
import { MarkdownMemoryStore } from '../src/memory-store.ts'
import { SessionConsolidator, type SessionConsolidationInput } from '../src/session-consolidator.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Tool = {
  name: string
  parameters: Record<string, unknown>
  execute(args: unknown, exec: { concludeTurn(): void }): unknown
}

type Behavior =
  | { kind: 'valid'; proposal: unknown }
  | { kind: 'invalid'; proposal: unknown }
  | { kind: 'multiple'; proposals: [unknown, unknown] }
  | { kind: 'loop'; maxIterations: number }
  | { kind: 'missing' }
  | { kind: 'provider-failed'; error: Error }

class FakeWorkerHost {
  readonly sections: unknown[] = []
  readonly restrictions: unknown[] = []
  readonly messages: unknown[] = []
  readonly events: unknown[] = []
  readonly createOptions: unknown[] = []
  readonly flushes: unknown[] = []
  tools: Tool[] = []
  modelRequests = 0
  suppressedRuntimeContext = 0
  disposed = 0
  cancelled = 0
  private preStep: ConsolidationPreStepListener | undefined
  private agentError: ConsolidationAgentErrorListener | undefined
  private pending = Promise.resolve()

  constructor(readonly behavior: Behavior) {}

  readonly agents: ConsolidationWorkerAgents = {
    create: async (options) => {
      this.createOptions.push(options)
      const scope: ConsolidationWorkerScope = {
        systemPrompt: {
          section: (value) => { this.sections.push(value); return () => undefined },
          suppressRuntimeContext: () => { this.suppressedRuntimeContext += 1; return () => undefined },
        },
        tools: {
          restrict: (value) => { this.restrictions.push(value); return () => undefined },
          register: (value) => { this.tools.push(value as Tool); return () => undefined },
        },
        on: ((_event: 'agent/pre-step' | 'agent/error', listener: unknown) => {
          if (_event === 'agent/pre-step') this.preStep = listener as ConsolidationPreStepListener
          else this.agentError = listener as ConsolidationAgentErrorListener
          return () => undefined
        }) as ConsolidationWorkerScope['on'],
      }
      options.setup(scope)
      const session = { id: options.sessionId, events: this.events }
      return {
        agent: {
          session,
          inject: (message) => { this.messages.push(message) },
          followup: (message) => {
            this.messages.push(message)
            this.pending = this.simulateRequest()
          },
          whenIdle: () => this.pending,
          cancel: () => { this.cancelled += 1 },
        },
        dispose: async () => { this.disposed += 1 },
      }
    },
  }

  readonly sessions = {
    flush: async (session: unknown) => { this.flushes.push(session); return true },
  }

  private async simulateRequest(): Promise<void> {
    const first = await this.preStep?.({ step: 1 }, async () => ({ kind: 'enter', messages: [] }))
    if (first?.kind === 'reject') return
    this.modelRequests += 1
    if (this.behavior.kind === 'provider-failed') {
      this.agentError?.({ error: this.behavior.error })
      return
    }
    const section = this.sections[0] as { text: string }
    this.events.push({
      type: 'request/header',
      data: { header: { system: section.text, tools: this.tools.map(tool => ({ name: tool.name })) } },
    })
    for (const message of this.messages) this.events.push({ type: 'user/message', data: message })
    const tool = this.tools.find(candidate => candidate.name === CONSOLIDATION_PROPOSAL_TOOL)
    if (tool === undefined) throw new Error('proposal tool missing')
    let concluded = false
    const call = (proposal: unknown, final: boolean): void => {
      const args = { final, ...(proposal as Record<string, unknown>) }
      this.events.push({ type: 'tool/call', data: { name: tool.name, arguments: JSON.stringify(args) } })
      const result = tool.execute(args, { concludeTurn() { concluded = true } })
      this.events.push({ type: 'tool/result', data: result })
    }
    if (this.behavior.kind === 'valid' || this.behavior.kind === 'invalid') call(this.behavior.proposal, true)
    if (this.behavior.kind === 'multiple') {
      call(this.behavior.proposals[0], false)
      const second = await this.preStep?.({ step: 2 }, async () => ({ kind: 'enter', messages: [] }))
      if (second?.kind !== 'reject') {
        this.modelRequests += 1
        call(this.behavior.proposals[1], true)
      }
    }
    if (this.behavior.kind === 'loop') {
      call({ outcome: 'changes', changes: [] }, false)
      for (let step = 2; step <= this.behavior.maxIterations; step += 1) {
        const next = await this.preStep?.({ step }, async () => ({ kind: 'enter', messages: [] }))
        if (next?.kind === 'reject') return
        this.modelRequests += 1
        call({ outcome: 'changes', changes: [] }, false)
      }
      return
    }
    if (!concluded) {
      const second = await this.preStep?.({ step: 2 }, async () => ({ kind: 'enter', messages: [] }))
      if (second?.kind !== 'reject') this.modelRequests += 1
    }
  }
}

async function inputAndConsolidator(): Promise<{
  input: SessionConsolidationInput
  consolidator: SessionConsolidator
}> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-worker-'))
  roots.push(root)
  const store = new MarkdownMemoryStore(new Context(), join(root, 'memory'))
  store.initialize()
  const scope = store.scopeForCwd('/work/worker')
  const workspace = await store.readWorkspace(scope)
  const global = await store.readGlobal()
  const input: SessionConsolidationInput = {
    reviewId: `review-${'a'.repeat(64)}`,
    consolidatorVersion: 'm3-workspace-only-zh-v6',
    source: {
      sessionId: 'source-session',
      revision: 'source:a',
      createdAt: 42,
      events: [{ seq: 0, type: 'user/message', data: { content: 'Remember the verification rule.' } }],
      evidence: [{
        fromSeq: 0,
        toSeq: 0,
        user: ['Remember the verification rule.'],
        summaries: [],
        assistantFinal: null,
        tools: [],
      }],
    },
    global,
    workspace: { scope, ...workspace },
  }
  const consolidator = new SessionConsolidator(store, {
    async listSnapshots() { return [] },
    async inspect() { throw new Error('not used') },
  }, { get() { return undefined } })
  return { input, consolidator }
}

const validProposal = {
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

describe('SessionConsolidationWorker', () => {
  it('runs one model request with an isolated prompt/tool surface and preserves replay input', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'valid', proposal: validProposal })
    const attached: string[] = []
    const result = await new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: true },
      undefined,
      {
        async prepare() {
          return {
            cwd: '/work/memory-consolidation',
            attachSession: async sessionId => { attached.push(sessionId) },
          }
        },
      },
      async (selection, ceiling) => {
        expect(selection).toEqual({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })
        expect(ceiling).toBe(8192)
        return 2048
      },
    ).run(input, 1)

    expect(result).toMatchObject({
      workerSessionId: `session-memory-review-${'a'.repeat(64)}-attempt-1`,
      plan: { proposal: { outcome: 'changes', changes: [{ action: 'put' }] }, preview: { changed: true } },
    })
    expect(host.modelRequests).toBe(1)
    expect(host.createOptions).toMatchObject([{
      meta: { cwd: '/work/memory-consolidation' },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-v4-flash', maxTokens: 2048 },
    }])
    expect(host.suppressedRuntimeContext).toBe(1)
    expect(host.sections).toMatchObject([{ name: 'dsh-memory:consolidator', complete: true }])
    expect(host.sections).toMatchObject([{ text: expect.stringContaining('按需调用 `memory_review_propose` 校验草稿') }])
    expect(host.restrictions).toEqual([{ allow: [] }])
    expect(host.tools.map(tool => tool.name)).toEqual([CONSOLIDATION_PROPOSAL_TOOL])
    expect(host.tools[0]?.parameters).toMatchObject({
      outcome: { type: 'string', required: true },
      changes: {
        type: 'array',
        required: true,
        items: {
          oneOf: [
            { type: 'object', properties: { action: { const: 'put' }, record: { type: 'object' } } },
            { type: 'object', properties: { action: { const: 'delete' }, name: { type: 'string' } } },
          ],
        },
      },
    })
    expect(host.tools[0]?.parameters).not.toHaveProperty('type')
    expect(host.flushes).toHaveLength(1)
    expect(attached).toEqual([`session-memory-review-${'a'.repeat(64)}-attempt-1`])
    expect(host.disposed).toBe(1)

    const replay = JSON.stringify(host.events)
    expect(replay).toContain('【底层整理协议（勿随意删改）】')
    expect(replay).toContain('严禁跨 turn 合并区间')
    expect(replay).toContain('严禁推测补全')
    expect(replay).toContain('非空单行')
    expect(replay).toContain('feedback')
    expect(replay).toContain('project')
    expect(replay).toContain('reference')
    expect(replay).not.toContain('可按需自由修改，不影响底层运行')
    expect(replay).toContain('source-session')
    expect(replay).toContain('Remember the verification rule.')
    expect(replay).toContain(CONSOLIDATION_PROPOSAL_TOOL)
    expect(replay).toContain('verification-rule')
  })

  it('allows multiple proposal rounds and requires one accepted final proposal', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const invalidHost = new FakeWorkerHost({
      kind: 'invalid',
      proposal: { outcome: 'changes', changes: [] },
    })
    await expect(new SessionConsolidationWorker(
      consolidator,
      invalidHost.agents,
      invalidHost.sessions,
      { persistWorkerSessions: true },
    ).run(input, 1)).rejects.toMatchObject({ code: 'missing-proposal' })
    expect(invalidHost.modelRequests).toBe(2)
    expect(invalidHost.flushes).toHaveLength(1)
    expect(invalidHost.disposed).toBe(1)

    const multipleHost = new FakeWorkerHost({
      kind: 'multiple',
      proposals: [validProposal, validProposal],
    })
    await expect(new SessionConsolidationWorker(
      consolidator,
      multipleHost.agents,
      multipleHost.sessions,
    ).run(input, 2)).resolves.toMatchObject({ plan: { proposal: { outcome: 'changes' } } })
    expect(multipleHost.modelRequests).toBe(2)
    expect(multipleHost.disposed).toBe(1)
  })

  it('fails a prose-only response after the first step and still flushes the worker Session', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'missing' })
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: true },
    ).run(input, 1))
      .rejects.toEqual(expect.objectContaining<Partial<ConsolidationWorkerError>>({ code: 'missing-proposal' }))
    expect(host.modelRequests).toBe(2)
    expect(host.flushes).toHaveLength(1)
    expect(host.disposed).toBe(1)
  })

  it('fails when no persistence listener accepts the worker audit Session', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'valid', proposal: validProposal })
    const sessions = { flush: async () => false }
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      sessions,
      { persistWorkerSessions: true },
    ).run(input, 1))
      .rejects.toMatchObject({ name: 'ConsolidationWorkerRuntimeError', code: 'flush' })
    expect(host.disposed).toBe(1)
  })

  it('fails safely when the dedicated Workspace cannot be prepared or attached', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'valid', proposal: validProposal })
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: true },
      undefined,
      { async prepare() { throw new Error('workspace unavailable') } },
    ).run(input, 1)).rejects.toMatchObject({ code: 'workspace' })
    expect(host.createOptions).toHaveLength(0)

    const attachHost = new FakeWorkerHost({ kind: 'valid', proposal: validProposal })
    await expect(new SessionConsolidationWorker(
      consolidator,
      attachHost.agents,
      attachHost.sessions,
      { persistWorkerSessions: true },
      undefined,
      {
        async prepare() {
          return {
            cwd: '/work/memory-consolidation',
            attachSession: async () => { throw new Error('attach failed') },
          }
        },
      },
    ).run(input, 1)).rejects.toMatchObject({ code: 'workspace-attach' })
    expect(attachHost.flushes).toHaveLength(1)
    expect(attachHost.disposed).toBe(1)
  })

  it('preserves a contained agent error as a Provider failure', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'provider-failed', error: new Error('upstream unavailable') })
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: true },
    ).run(input, 1))
      .rejects.toMatchObject({ name: 'ConsolidationProviderError' })
    expect(host.flushes).toHaveLength(1)
    expect(host.disposed).toBe(1)
  })

  it('runs in stealth mode by default: skips flush/attach and cleans ephemeral artifacts after dispose', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'valid', proposal: validProposal })
    const order: string[] = []
    const originalCreate = host.agents.create.bind(host.agents)
    host.agents.create = async (options) => {
      const handle = await originalCreate(options)
      return {
        agent: handle.agent,
        async dispose() {
          await handle.dispose()
          order.push('dispose')
        },
      }
    }
    const attached: string[] = []
    const result = await new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      {},
      undefined,
      {
        async prepare() {
          return {
            cwd: '/work/memory-consolidation',
            attachSession: async (sessionId) => { attached.push(sessionId) },
          }
        },
      },
      undefined,
      (workerSessionId) => {
        order.push(`cleanup:${workerSessionId}`)
      },
    ).run(input, 1)

    expect(result.plan.preview.changed).toBe(true)
    expect(host.flushes).toHaveLength(0)
    expect(attached).toHaveLength(0)
    expect(host.disposed).toBe(1)
    expect(order).toEqual(['dispose', `cleanup:${result.workerSessionId}`])
  })

  it('rejects an oversized filtered input before creating an Agent', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'missing' })
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { maxInputBytes: 1 },
    ).run(input, 1)).rejects.toBeInstanceOf(ConsolidationEvidenceTooLargeError)
    expect(host.createOptions).toHaveLength(0)
    expect(host.modelRequests).toBe(0)
  })

  it('renders only review identity, evidence, Global content, and Workspace records as dynamic input', async () => {
    const { input } = await inputAndConsolidator()
    const rendered = renderConsolidationWorkerInput(input)
    expect(rendered).toContain(input.reviewId)
    expect(rendered).toContain(input.source.sessionId)
    expect(rendered).toContain('sourceEvidence')
    expect(rendered).toContain('globalMemory')
    expect(rendered).toContain('workspaceRecords')
    expect(rendered).not.toContain(input.workspace.scope.key)
    expect(rendered).not.toContain(input.workspace.scope.directory)
    expect(rendered).not.toContain(input.workspace.revision)
  })

  it('stops a looping worker when maxSteps is exceeded, records debug diagnostics, and cleans up ephemeral Sessions', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const debugRoot = mkdtempSync(join(tmpdir(), 'dsh-memory-worker-debug-'))
    roots.push(debugRoot)
    const debug = new ConsolidationDebugStore(debugRoot)
    const host = new FakeWorkerHost({ kind: 'loop', maxIterations: 10 })
    const cleaned: string[] = []
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { maxSteps: 3, persistWorkerSessions: false },
      debug,
      undefined,
      undefined,
      (workerSessionId) => { cleaned.push(workerSessionId) },
    ).run(input, 1))
      .rejects.toMatchObject({ name: 'ConsolidationWorkerError', code: 'max-steps' })
    expect(host.modelRequests).toBe(3)
    expect(host.disposed).toBe(1)
    expect(cleaned).toEqual([`session-memory-review-${'a'.repeat(64)}-attempt-1`])

    const logLines = readFileSync(debug.pathFor({ reviewId: input.reviewId, attempt: 1 }), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    expect(logLines).toContainEqual(expect.objectContaining({
      stage: 'worker-step-limit-exceeded',
      attemptedStep: 4,
      completedSteps: 3,
      maxSteps: 3,
    }))
  })

  it('allows a worker to finalize exactly on maxSteps without tripping the step limit', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'multiple', proposals: [validProposal, validProposal] })
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { maxSteps: 2 },
    ).run(input, 1)).resolves.toMatchObject({ plan: { proposal: { outcome: 'changes' } } })
    expect(host.modelRequests).toBe(2)
    expect(host.disposed).toBe(1)
  })

  it('validates explicit worker model and execution limits', () => {
    expect(resolveConsolidationWorkerConfig({})).toMatchObject({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      maxTokens: 8192,
      timeoutMs: 180000,
      maxInputBytes: 262144,
      maxSteps: 6,
    })
    expect(() => resolveConsolidationWorkerConfig({ provider: ' ' })).toThrow(/provider/)
    expect(() => resolveConsolidationWorkerConfig({ maxTokens: 0 })).toThrow(/maxTokens/)
    expect(() => resolveConsolidationWorkerConfig({ timeoutMs: 1.5 })).toThrow(/timeoutMs/)
    expect(() => resolveConsolidationWorkerConfig({ maxInputBytes: 0 })).toThrow(/maxInputBytes/)
    expect(() => resolveConsolidationWorkerConfig({ maxSteps: 0 })).toThrow(/maxSteps/)
    expect(() => resolveConsolidationWorkerConfig({ maxSteps: 1.5 })).toThrow(/maxSteps/)
  })

  it('uses direct ctx.llm.prepareCall in stealth mode without creating any Agent, Session, or workspace directory', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'missing' })
    let workspacePrepared = 0
    const prepareCalls: Array<{ provider: string; model: string; maxTokens?: number }> = []
    let step = 0
    const directLlm: ConsolidationDirectLlm = {
      async prepareCall(config) {
        prepareCalls.push(config)
        step += 1
        const currentStep = step
        return {
          config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
          async *stream(options) {
            expect(options.system).toBeTypeOf('string')
            expect(Array.isArray(options.tools)).toBe(true)
            expect(options.purpose).toBe('dsh-memory-consolidation')
            if (currentStep === 1) {
              // First turn emits invalid JSON arguments; worker must feed back tool error and let model recover.
              yield { type: 'block-start', index: 0, blockType: 'tool-call' }
              yield {
                type: 'tool-call-delta',
                index: 0,
                id: 'call-1',
                name: CONSOLIDATION_PROPOSAL_TOOL,
                argumentsDelta: '{ invalid json',
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: 'call-2',
                name: CONSOLIDATION_PROPOSAL_TOOL,
                arguments: JSON.stringify({ final: true, ...validProposal }),
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
          },
        }
      },
    }

    const result = await new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { provider: 'custom-provider', model: 'custom-flash', persistWorkerSessions: false },
      undefined,
      {
        async prepare() {
          workspacePrepared += 1
          return { cwd: '/should/not/be/called', attachSession: async () => undefined }
        },
      },
      undefined,
      undefined,
      directLlm,
    ).run(input, 1)

    expect(result.plan.preview.changed).toBe(true)
    expect(prepareCalls).toEqual([
      { provider: 'custom-provider', model: 'custom-flash', maxTokens: 8192 },
      { provider: 'custom-provider', model: 'custom-flash', maxTokens: 8192 },
    ])
    expect(host.createOptions).toHaveLength(0)
    expect(host.flushes).toHaveLength(0)
    expect(host.disposed).toBe(0)
    expect(workspacePrepared).toBe(0)
  })

  it('throws ConsolidationTimeoutError when direct LLM stealth consolidation times out', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'missing' })
    const directLlm: ConsolidationDirectLlm = {
      async prepareCall(config, signal) {
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
        })
        return { config: { ...config }, async *stream() {} }
      },
    }

    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { timeoutMs: 25, persistWorkerSessions: false },
      undefined,
      undefined,
      undefined,
      undefined,
      directLlm,
    ).run(input, 1)).rejects.toBeInstanceOf(ConsolidationTimeoutError)
    expect(host.createOptions).toHaveLength(0)
  })

  it('still uses Agent Session path when persistWorkerSessions is enabled even if directLlm is provided', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'valid', proposal: validProposal })
    let directCalls = 0
    const directLlm: ConsolidationDirectLlm = {
      async prepareCall() {
        directCalls += 1
        throw new Error('directLlm must not be called in audit mode')
      },
    }

    const result = await new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: true },
      undefined,
      undefined,
      undefined,
      undefined,
      directLlm,
    ).run(input, 1)

    expect(result.plan.preview.changed).toBe(true)
    expect(directCalls).toBe(0)
    expect(host.createOptions).toHaveLength(1)
    expect(host.flushes).toHaveLength(1)
    expect(host.disposed).toBe(1)
  })

  it('assembles multi-chunk tool-call-deltas without id on continuation chunks and surfaces stream error chunks', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'missing' })
    const serialized = JSON.stringify({ final: true, ...validProposal })
    const mid = Math.floor(serialized.length / 2)

    const chunkedLlm: ConsolidationDirectLlm = {
      async prepareCall(config) {
        return {
          config: { ...config },
          async *stream() {
            yield { type: 'block-start', index: 0, blockType: 'tool-call', id: 'call-chunked', name: CONSOLIDATION_PROPOSAL_TOOL }
            yield { type: 'tool-call-delta', index: 0, argumentsDelta: serialized.slice(0, mid) }
            // Continuation chunk with empty id must NOT wipe recorded id or be dropped.
            yield { type: 'tool-call-delta', index: 0, id: '', argumentsDelta: serialized.slice(mid) }
            yield { type: 'finish', reason: 'tool-calls' }
          },
        }
      },
    }

    const res = await new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: false },
      undefined,
      undefined,
      undefined,
      undefined,
      chunkedLlm,
    ).run(input, 1)
    expect(res.plan.preview.changed).toBe(true)

    const streamErrorLlm: ConsolidationDirectLlm = {
      async prepareCall(config) {
        return {
          config: { ...config },
          async *stream() {
            yield { type: 'error', error: new Error('rate limit exceeded') }
          },
        }
      },
    }
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: false },
      undefined,
      undefined,
      undefined,
      undefined,
      streamErrorLlm,
    ).run(input, 1)).rejects.toBeInstanceOf(ConsolidationProviderError)
  })

  it('does not nest ConsolidationTimeoutError during streaming timeout and prioritizes external AbortSignal', async () => {
    const { input, consolidator } = await inputAndConsolidator()
    const host = new FakeWorkerHost({ kind: 'missing' })

    const slowStreamLlm: ConsolidationDirectLlm = {
      async prepareCall(config) {
        return {
          config: { ...config },
          async *stream() {
            await new Promise(resolve => setTimeout(resolve, 60))
            yield { type: 'text-delta', index: 0, text: 'late' }
          },
        }
      },
    }
    let caughtTimeout: unknown
    try {
      await new SessionConsolidationWorker(
        consolidator,
        host.agents,
        host.sessions,
        { timeoutMs: 20, persistWorkerSessions: false },
        undefined,
        undefined,
        undefined,
        undefined,
        slowStreamLlm,
      ).run(input, 1)
    } catch (error: unknown) {
      caughtTimeout = error
    }
    expect(caughtTimeout).toBeInstanceOf(ConsolidationTimeoutError)
    expect((caughtTimeout as Error).cause).not.toBeInstanceOf(ConsolidationTimeoutError)

    const controller = new AbortController()
    controller.abort(new DOMException('cancelled by user', 'AbortError'))
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { timeoutMs: 5_000, persistWorkerSessions: false },
      undefined,
      undefined,
      undefined,
      undefined,
      slowStreamLlm,
    ).run(input, 1, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })

    const emptyLlm: ConsolidationDirectLlm = {
      async prepareCall(config) {
        return {
          config: { ...config },
          async *stream() {
            yield { type: 'finish', reason: 'stop' }
          },
        }
      },
    }
    await expect(new SessionConsolidationWorker(
      consolidator,
      host.agents,
      host.sessions,
      { persistWorkerSessions: false },
      undefined,
      undefined,
      undefined,
      undefined,
      emptyLlm,
    ).run(input, 1)).rejects.toMatchObject({ name: 'ConsolidationWorkerError', code: 'missing-proposal' })
  })
})
