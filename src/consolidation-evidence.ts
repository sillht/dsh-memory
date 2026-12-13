/** Deterministic, compact model-facing projection of one logical Session log. */

import { foldSurface } from '@deepseek-ai/dsh-session-store'

export const MAX_INLINE_CODE_BLOCK_BYTES = 4_096
export const MAX_PLAIN_TEXT_BLOCK_BYTES = 6_144
export const MAX_TOOL_ERROR_SUMMARY_CHARS = 300
const PLAIN_TEXT_EDGE_BYTES = 2_048

export interface ConsolidationEvidenceTool {
  readonly name: string
  readonly status: 'succeeded' | 'failed'
  readonly errorSummary?: string
}

/** One compact turn whose range remains anchored to the authoritative source log. */
export interface ConsolidationEvidenceTurn {
  readonly fromSeq: number
  readonly toSeq: number
  readonly user: readonly string[]
  readonly summaries: readonly string[]
  readonly assistantFinal: string | null
  readonly tools: readonly ConsolidationEvidenceTool[]
}

interface MutableTurn {
  fromSeq: number
  toSeq: number
  user: string[]
  summaries: string[]
  assistantFinal: string | null
  tools: ConsolidationEvidenceTool[]
}

/**
 * Keep only durable conversational evidence from the current DSH message surface.
 * Raw events remain Host-only for stability, receipt coverage, and audit.
 */
export function projectConsolidationEvidence(events: readonly unknown[]): ConsolidationEvidenceTurn[] {
  if (events.length === 0) return []
  const records = events.map((event, index) => requireEvent(event, index))
  const surfaceNodes = effectiveSurfaceNodes(records)
  const callNames = toolCallNames(records)
  const turns: ConsolidationEvidenceTurn[] = []
  let current: MutableTurn | undefined

  const finish = (): void => {
    if (current !== undefined && hasEvidence(current)) turns.push(freezeTurn(current))
    current = undefined
  }

  for (const event of records) {
    const seq = event.seq as number
    if (event.type === 'turn/start') {
      finish()
      current = emptyTurn(seq)
      continue
    }
    if (current !== undefined) current.toSeq = seq

    if (surfaceNodes.has(seq)) {
      const target = current ?? emptyTurn(seq)
      projectSurfaceEvent(event, target, callNames)
      if (current === undefined && hasEvidence(target)) turns.push(freezeTurn(target))
    }

    if (event.type === 'turn/end') finish()
  }
  finish()
  return turns
}

/** Text-only normalization that removes credentials, replaces oversized fenced code blocks, and folds huge plain text. */
export function sanitizeConsolidationEvidenceText(value: string): string {
  const foldedCode = redactCredentials(value).replace(/```[^\n]*\n[\s\S]*?```/gu, block => (
    Buffer.byteLength(block, 'utf8') > MAX_INLINE_CODE_BLOCK_BYTES
      ? `[omitted code block: ${Buffer.byteLength(block, 'utf8')} bytes]`
      : block
  ))
  return foldOversizedPlainText(foldedCode)
}

function effectiveSurfaceNodes(events: readonly Record<string, unknown>[]): Set<number> {
  const surfaceEvents = events.filter(event => isMessageEvent(event.type))
  if (surfaceEvents.every(event => event.surfaceOp === undefined)) {
    return new Set(surfaceEvents.map(event => event.seq as number))
  }
  const folded = foldSurface(events as never[])
  return new Set(folded.nodes)
}

function projectSurfaceEvent(
  event: Record<string, unknown>,
  turn: MutableTurn,
  callNames: ReadonlyMap<string, string>,
): void {
  const data = recordOf(event.data)
  if (event.type === 'user/message') {
    const texts = messageTexts(data, true)
    const source = recordOf(data?.source)
    if (source?.kind === 'user') turn.user.push(...texts)
    else if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') turn.summaries.push(...texts)
    return
  }
  if (event.type === 'assistant/message') {
    const text = messageTexts(recordOf(data?.message), false).join('\n').trim()
    if (text !== '') turn.assistantFinal = text
    return
  }
  if (event.type === 'tool/result') {
    const message = recordOf(data?.message)
    const source = recordOf(message?.source)
    const callId = typeof source?.callId === 'string' ? source.callId : undefined
    const name = callId === undefined ? undefined : callNames.get(callId)
    if (name !== undefined) {
      if (data?.error === undefined) {
        turn.tools.push({ name, status: 'succeeded' })
      } else {
        const errorSummary = summarizeToolError(data.error)
        turn.tools.push(errorSummary === undefined
          ? { name, status: 'failed' }
          : { name, status: 'failed', errorSummary })
      }
    }
  }
}

function messageTexts(message: Record<string, unknown> | undefined, placeholders: boolean): string[] {
  if (message === undefined) return []
  if (typeof message.content === 'string') {
    const text = sanitizeConsolidationEvidenceText(message.content).trim()
    return text === '' ? [] : [text]
  }
  if (!Array.isArray(message.content)) return []
  return message.content.flatMap((candidate) => {
    const block = recordOf(candidate)
    if (block?.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeConsolidationEvidenceText(block.text).trim()
      return text === '' ? [] : [text]
    }
    if (placeholders && typeof block?.type === 'string') return [`[omitted non-text content: ${block.type}]`]
    return []
  })
}

function toolCallNames(events: readonly Record<string, unknown>[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const data = recordOf(event.data)
    if (typeof data?.callId === 'string' && typeof data.name === 'string' && data.name.trim() !== '') {
      names.set(data.callId, data.name)
    }
  }
  return names
}

function requireEvent(value: unknown, index: number): Record<string, unknown> & { seq: number; type: string } {
  const event = recordOf(value)
  if (event === undefined || !Number.isSafeInteger(event.seq) || event.seq !== index || typeof event.type !== 'string') {
    throw new TypeError(`sourceEvents[${index}] must have contiguous seq and a string type`)
  }
  return event as Record<string, unknown> & { seq: number; type: string }
}

function emptyTurn(seq: number): MutableTurn {
  return { fromSeq: seq, toSeq: seq, user: [], summaries: [], assistantFinal: null, tools: [] }
}

function hasEvidence(turn: MutableTurn): boolean {
  return turn.user.length > 0 || turn.summaries.length > 0 || turn.assistantFinal !== null || turn.tools.length > 0
}

function freezeTurn(turn: MutableTurn): ConsolidationEvidenceTurn {
  return {
    fromSeq: turn.fromSeq,
    toSeq: turn.toSeq,
    user: [...turn.user],
    summaries: [...turn.summaries],
    assistantFinal: turn.assistantFinal,
    tools: turn.tools.map(tool => ({ ...tool })),
  }
}

function isMessageEvent(type: unknown): boolean {
  return type === 'user/message' || type === 'assistant/message' || type === 'tool/result'
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function redactCredentials(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/(?:sk|key|token)-[A-Za-z0-9._-]{8,}/gu, '[REDACTED]')
    .replace(/((?:api[_-]?key|authorization|token)\s*[:=]\s*)[^\s,;]+/giu, '$1[REDACTED]')
}

function summarizeToolError(error: unknown): string | undefined {
  let raw = ''
  if (typeof error === 'string') {
    raw = error
  } else if (error instanceof Error) {
    raw = error.message
  } else {
    const record = recordOf(error)
    if (record !== undefined) {
      if (typeof record.message === 'string') raw = record.message
      else if (typeof record.error === 'string') raw = record.error
      else {
        try { raw = JSON.stringify(record) } catch { raw = String(error) }
      }
    } else if (error !== null && error !== undefined) {
      raw = String(error)
    }
  }
  const cleaned = redactCredentials(raw).replace(/\s+/gu, ' ').trim()
  if (cleaned === '') return undefined
  if (cleaned.length <= MAX_TOOL_ERROR_SUMMARY_CHARS) return cleaned
  return cleaned.slice(-MAX_TOOL_ERROR_SUMMARY_CHARS)
}

function foldOversizedPlainText(value: string): string {
  const totalBytes = Buffer.byteLength(value, 'utf8')
  if (totalBytes <= MAX_PLAIN_TEXT_BLOCK_BYTES) return value
  const head = takeUtf8Prefix(value, PLAIN_TEXT_EDGE_BYTES)
  const tail = takeUtf8Suffix(value, PLAIN_TEXT_EDGE_BYTES)
  const omittedBytes = Math.max(0, totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'))
  return `${head}\n[omitted long text: ${omittedBytes} bytes]\n${tail}`
}

function takeUtf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0
  let result = ''
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > maxBytes) break
    result += ch
    bytes += size
  }
  return result
}

function takeUtf8Suffix(value: string, maxBytes: number): string {
  const chars = Array.from(value)
  let bytes = 0
  let start = chars.length
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const size = Buffer.byteLength(chars[i]!, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    start = i
  }
  return chars.slice(start).join('')
}
