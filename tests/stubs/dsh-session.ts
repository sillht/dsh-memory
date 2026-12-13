export type SessionId = string & { readonly __sessionId: unique symbol }

export function SessionId(value: string): SessionId {
  return value as SessionId
}
