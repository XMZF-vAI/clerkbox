/**
 * 会话目录的纯逻辑：按「真实用户提问」列骨架。
 *
 * 合成消息（压缩摘要 / 压缩附件 / 撤回回执 / 子 Agent 通知 / 目标事件）不构成目录项：
 * 它们不是用户提出的问题，列进去只会让目录与真实对话节奏对不上。
 */

export interface OutlineEntry {
  messageId: string
  /** 从 1 起的序号，界面上与正文顺序一一对应 */
  index: number
  text: string
}

export const OUTLINE_PREVIEW_CHARS = 120

interface OutlineCandidate {
  id: string
  role: string
  content: string
  isCompactSummary?: boolean
  isCompactAttachment?: boolean
  isRewindNotice?: boolean
  isSubAgentNotice?: boolean
  isSubAgentCard?: boolean
  subAgentId?: string
  goalEvent?: unknown
}

export function buildOutline(messages: OutlineCandidate[]): OutlineEntry[] {
  const entries: OutlineEntry[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    if (message.isCompactSummary || message.isCompactAttachment || message.isRewindNotice || message.isSubAgentNotice) continue
    if (message.subAgentId || message.isSubAgentCard || message.goalEvent) continue
    const text = message.content.replace(/\s+/g, ' ').trim()
    if (!text) continue
    entries.push({
      messageId: message.id,
      index: entries.length + 1,
      text: text.length > OUTLINE_PREVIEW_CHARS ? `${text.slice(0, OUTLINE_PREVIEW_CHARS)}…` : text,
    })
  }
  return entries
}
