import { describe, expect, it } from 'vitest'
import {
  MAX_INLINE_CODE_BLOCK_BYTES,
  MAX_PLAIN_TEXT_BLOCK_BYTES,
  MAX_TOOL_ERROR_SUMMARY_CHARS,
  projectConsolidationEvidence,
  sanitizeConsolidationEvidenceText,
} from '../src/consolidation-evidence.ts'

describe('consolidation evidence projection', () => {
  it('keeps human text, the final assistant answer, and tool status while dropping runtime and event noise', () => {
    const hugeResult = 'tool-output-that-must-not-leak'.repeat(1_000)
    const evidence = projectConsolidationEvidence([
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'request/header', data: { secretConfig: hugeResult } },
      {
        seq: 2,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'plugin', plugin: 'dsh-memory' },
          content: [{ type: 'text', text: 'Previously injected memory must not be relearned.' }],
        },
      },
      {
        seq: 3,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'text', text: 'Prefer focused tests. api_key=secret-value' },
            { type: 'image', data: hugeResult },
          ],
        },
      },
      {
        seq: 4,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'I am still checking.' }] } },
      },
      { seq: 5, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'read_file', arguments: hugeResult } },
      {
        seq: 6,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: { source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: hugeResult }] },
        },
      },
      {
        seq: 7,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Use the smallest relevant unit test.' }] } },
      },
      { seq: 8, type: 'assistant/chunk', data: { chunk: hugeResult } },
      { seq: 9, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ])

    expect(evidence).toEqual([{
      fromSeq: 0,
      toSeq: 9,
      user: ['Prefer focused tests. api_key=[REDACTED]', '[omitted non-text content: image]'],
      summaries: [],
      assistantFinal: 'Use the smallest relevant unit test.',
      tools: [{ name: 'read_file', status: 'succeeded' }],
    }])
    const rendered = JSON.stringify(evidence)
    expect(rendered).not.toContain('Previously injected memory')
    expect(rendered).not.toContain('tool-output-that-must-not-leak')
    expect(rendered).not.toContain('I am still checking')
  })

  it('uses a surface replacement summary instead of its shadowed messages', () => {
    const evidence = projectConsolidationEvidence([
      {
        seq: 0,
        type: 'user/message',
        surfaceOp: 'append',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Long original question.' }] },
      },
      {
        seq: 1,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'Long original answer.' }] } },
      },
      {
        seq: 2,
        type: 'user/message',
        surfaceOp: { op: 'replace', start: 0, end: 1 },
        sourceEventSeqs: [0, 1],
        data: {
          source: { kind: 'plugin', plugin: 'compact' },
          content: [{ type: 'text', text: 'The user chose focused verification.' }],
        },
      },
    ])

    expect(evidence).toEqual([{
      fromSeq: 2,
      toSeq: 2,
      user: [],
      summaries: ['The user chose focused verification.'],
      assistantFinal: null,
      tools: [],
    }])
  })

  it('returns no evidence for lifecycle-only logs and replaces oversized fenced code', () => {
    expect(projectConsolidationEvidence([
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ])).toEqual([])

    const code = `\`\`\`text\n${'x'.repeat(MAX_INLINE_CODE_BLOCK_BYTES + 1)}\n\`\`\``
    expect(sanitizeConsolidationEvidenceText(`before\n${code}\nafter`)).toMatch(/omitted code block: \d+ bytes/u)
  })

  it('captures redacted tail errorSummary for failed tools including Error instances', () => {
    const longPrefix = 'stack-line '.repeat(60)
    const errInstance = new Error(`${longPrefix}api_key=super-secret-token EPERM: permission denied at final step`)
    const evidence = projectConsolidationEvidence([
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'tool/call', data: { callId: 'call-err', name: 'run_cmd' } },
      {
        seq: 2,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          message: { source: { kind: 'tool', callId: 'call-err' }, content: [] },
          error: errInstance,
        },
      },
      { seq: 3, type: 'turn/end', data: { turn: 1 } },
    ])

    expect(evidence).toHaveLength(1)
    const tool = evidence[0]!.tools[0]!
    expect(tool.name).toBe('run_cmd')
    expect(tool.status).toBe('failed')
    expect(tool.errorSummary).toBeDefined()
    expect(tool.errorSummary!.length).toBeLessThanOrEqual(MAX_TOOL_ERROR_SUMMARY_CHARS)
    expect(tool.errorSummary).toContain('api_key=[REDACTED]')
    expect(tool.errorSummary).toContain('EPERM: permission denied at final step')
    expect(tool.errorSummary).not.toContain('super-secret-token')
  })

  it('folds oversized plain text safely on UTF-8 boundaries for Chinese text', () => {
    const chineseText = `开头标记-${'中文日志内容'.repeat(600)}-结尾标记`
    expect(Buffer.byteLength(chineseText, 'utf8')).toBeGreaterThan(MAX_PLAIN_TEXT_BLOCK_BYTES)

    const sanitized = sanitizeConsolidationEvidenceText(chineseText)
    expect(sanitized).toMatch(/^开头标记-/u)
    expect(sanitized).toMatch(/\[omitted long text: \d+ bytes\]/u)
    expect(sanitized).toMatch(/-结尾标记$/u)
    expect(sanitized).not.toContain('\uFFFD')
  })
})
