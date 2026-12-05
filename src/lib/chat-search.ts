/**
 * 对话正文搜索的纯逻辑（主进程存储层与渲染层共用）。
 *
 * 命中策略显式写死，避免「库里用 LIKE、界面用 includes」两套口径：
 * - 大小写：统一 toLowerCase() 后比较（ASCII 折叠；中文无大小写，子串直接命中）
 * - 匹配：子串匹配，不做分词 —— 用户搜「纸箱」不该被拆成两个词而漏命中
 * - 摘录：以命中位置为中心取一段，两端超出时补省略号，并把换行折叠成空格
 */

export interface MessageSearchHit {
  sessionId: string
  messageId: string
  /** 命中所在的正文片段（已折叠换行） */
  excerpt: string
  /** 命中位置在摘录里的起始下标（界面高亮用） */
  matchIndex: number
  timestamp: number
}

export const EXCERPT_RADIUS = 40
export const MAX_QUERY_LENGTH = 120

/** 归一化查询串：去首尾空白、折叠内部空白、限长（超长输入直接截断，不报错） */
export function normalizeQuery(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LENGTH)
}

/** 命中位置（-1 = 未命中） */
export function findMatch(text: string, query: string): number {
  if (!query) return -1
  return text.toLowerCase().indexOf(query.toLowerCase())
}

/** 命中则返回摘录，否则返回 null */
export function buildExcerpt(text: string, query: string, radius = EXCERPT_RADIUS): { excerpt: string; matchIndex: number } | null {
  const index = findMatch(text, query)
  if (index < 0) return null
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + query.length + radius)
  const slice = text.slice(start, end).replace(/\s+/g, ' ').trim()
  const matchIndex = Math.max(0, findMatch(slice, query))
  return {
    excerpt: `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`,
    matchIndex: matchIndex + (start > 0 ? 1 : 0),
  }
}
