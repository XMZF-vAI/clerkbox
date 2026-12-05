/**
 * 跨组件的定位请求（搜索命中 / 会话目录点击 → 滚到那条消息）。
 *
 * 请求是「一次性的、可能晚于历史水合到达」：搜索命中后要先切会话，MessageList 才会按新会话
 * 挂载；水合未完成时目标消息可能还不在 turns 里 —— 所以这里保留请求直到被消费或过期，
 * 而不是发一次事件就丢。
 */

export interface MessageFocusRequest {
  sessionId: string
  messageId: string
  requestedAt: number
}

/** 请求有效期：超过它还没被消费（例如用户切走又没回来）就作废，避免很久以后突然跳动 */
const REQUEST_TTL_MS = 15_000

let pending: MessageFocusRequest | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

export function requestMessageFocus(sessionId: string, messageId: string): void {
  pending = { sessionId, messageId, requestedAt: Date.now() }
  notify()
}

export function peekMessageFocus(): MessageFocusRequest | null {
  if (pending && Date.now() - pending.requestedAt > REQUEST_TTL_MS) pending = null
  return pending
}

export function clearMessageFocus(): void {
  if (!pending) return
  pending = null
  notify()
}

export function subscribeMessageFocus(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
