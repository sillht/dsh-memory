let nextMessageId = 0

export function createUserMessage(input: {
  content: Array<{ type: 'text'; text: string }>
  source: { kind: `plugin:${string}` }
}): unknown {
  nextMessageId += 1
  return { id: `message-${nextMessageId}`, role: 'user', ...input }
}

export function createAssistantMessage(input: {
  content: readonly unknown[]
  source: { provider: string; model: string; replayState?: unknown }
}): unknown {
  nextMessageId += 1
  return { id: `message-${nextMessageId}`, role: 'assistant', content: input.content, source: { kind: 'model', ...input.source } }
}

export function createToolResultMessage(input: {
  callId: string
  content: readonly { type: 'text'; text: string }[]
  isError: boolean
}): unknown {
  nextMessageId += 1
  return {
    id: `message-${nextMessageId}`,
    role: 'tool',
    toolCallId: input.callId,
    source: { kind: 'tool', callId: input.callId },
    content: input.content,
    isError: input.isError,
  }
}
