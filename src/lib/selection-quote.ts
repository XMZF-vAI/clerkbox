/**
 * 划词追问与批注的纯逻辑（渲染层与 node 单测共用）。
 *
 * 数据落点刻意放在**会话行**而不是消息行：
 *  - 侧聊是一条独立会话，摘录跟着它自己的会话行落库；
 *  - 批注挂在主会话行上，因此原消息被撤回（deleteMessagesFrom）或被压缩
 *    （compactMessages 整段重写消息行）之后，摘录与批注都还在，界面据此标成「链接已断」。
 * 消息行一侧因此完全不动 —— chat-row 的双向编码不需要为这个特性扩列，
 * 也就不会在压缩重写历史时把摘录悄悄丢掉。
 */

/** 侧聊会话的种类标记（写进会话行 JSON 的 session_kind；老数据没有这个键 = 普通会话） */
export const SESSION_KIND_SIDE = 'side' as const

/** 一次有效划词的正文长度下限：单字多半是误触 */
export const MIN_QUOTE_CHARS = 2
/** 一次有效划词的正文长度上限：超长选区多半是「全选」，不适合当追问对象 */
export const MAX_QUOTE_CHARS = 2000
/** 摘录前后各带多少字符的上下文（供定位与界面展示） */
export const QUOTE_CONTEXT_CHARS = 80
/** 侧聊会话标题前缀 */
export const SIDE_SESSION_TITLE_PREFIX = '追问：'

export interface SelectionQuote {
  /** 摘录来自哪个主会话 */
  sessionId: string
  messageId: string
  role: 'user' | 'assistant'
  /** 选中的正文（换行归一、首尾空白去掉） */
  text: string
  /**
   * 摘录在原消息正文里的字符偏移；定位不到时为 null。
   * 助手正文是 markdown 渲染后的 DOM，DOM 文本与原文不一定逐字相同。
   */
  offset: number | null
  contextBefore: string
  contextAfter: string
  createdAt: number
}

/** 提交回主对话的批注：摘录 + 用户写下的结论 */
export interface SessionAnnotation {
  id: string
  messageId: string
  quote: string
  offset: number | null
  contextBefore: string
  contextAfter: string
  note: string
  /** 产出这条批注的侧聊会话（可点回看）；侧聊已被删除时缺省 */
  sideSessionId?: string
  createdAt: number
}

/** 会话行上本特性新增的字段（dbCreateSession 是整行 JSON 的 UPSERT 合并，无需迁移） */
export interface SessionSideRowFields {
  session_kind?: typeof SESSION_KIND_SIDE
  parent_session_id?: string
  selection_quote?: SelectionQuote
  annotations?: SessionAnnotation[]
}

export interface SessionSideFields {
  kind?: typeof SESSION_KIND_SIDE
  parentSessionId?: string
  selectionQuote?: SelectionQuote
  annotations?: SessionAnnotation[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 选区文本归一：不换行空格转普通空格、CRLF 收敛成 LF、首尾空白去掉 */
export function normalizeQuoteText(raw: string): string {
  return raw.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim()
}

interface QuoteMatch {
  index: number
  length: number
}

/**
 * 在消息正文里找摘录。DOM 文本节点之间的空白与 markdown 原文常常对不上
 * （渲染器会折叠/改写空白），所以先试逐字命中，再退到「空白宽容」的正则命中。
 */
function matchQuote(content: string, text: string): QuoteMatch | null {
  if (!content || !text) return null
  const direct = content.indexOf(text)
  if (direct >= 0) return { index: direct, length: text.length }
  const parts = text.split(/\s+/).filter(Boolean)
  if (parts.length === 0) return null
  const match = new RegExp(parts.map(escapeRegExp).join('\\s+')).exec(content)
  return match ? { index: match.index, length: match[0].length } : null
}

/** 摘录在正文里的字符偏移；定位不到返回 null */
export function locateQuote(content: string, text: string): number | null {
  return matchQuote(content, text)?.index ?? null
}

/**
 * 由一次 DOM 选区构造摘录；长度不合法（误触 / 全选）返回 null。
 * 偏移与上下文都按原消息正文算，定位不到时只丢偏移，摘录本身照常保留。
 */
export function createSelectionQuote(input: {
  sessionId: string
  messageId: string
  role: 'user' | 'assistant'
  text: string
  content: string
  createdAt?: number
}): SelectionQuote | null {
  const text = normalizeQuoteText(input.text)
  if (text.length < MIN_QUOTE_CHARS || text.length > MAX_QUOTE_CHARS) return null
  const match = matchQuote(input.content, text)
  return {
    sessionId: input.sessionId,
    messageId: input.messageId,
    role: input.role,
    text,
    offset: match?.index ?? null,
    contextBefore: match ? input.content.slice(Math.max(0, match.index - QUOTE_CONTEXT_CHARS), match.index) : '',
    contextAfter: match ? input.content.slice(match.index + match.length, match.index + match.length + QUOTE_CONTEXT_CHARS) : '',
    createdAt: input.createdAt ?? Date.now(),
  }
}

/**
 * 链接是否已断：原消息不存在（撤回 / 压缩重写），或正文里再也找不到这段摘录。
 * 断链只影响「能不能跳回原文」，摘录本身永远照常显示。
 */
export function isQuoteBroken(
  messages: ReadonlyArray<{ id: string; content: string }>,
  target: { messageId: string; text: string },
): boolean {
  const message = messages.find((item) => item.id === target.messageId)
  if (!message) return true
  return matchQuote(message.content ?? '', target.text) === null
}

/** 按原消息分组（渲染层据此把批注挂到对应消息下面） */
export function groupAnnotationsByMessage(
  annotations: readonly SessionAnnotation[],
): Map<string, SessionAnnotation[]> {
  const map = new Map<string, SessionAnnotation[]>()
  for (const annotation of annotations) {
    const bucket = map.get(annotation.messageId)
    if (bucket) bucket.push(annotation)
    else map.set(annotation.messageId, [annotation])
  }
  return map
}

/** 侧聊会话标题：取摘录开头，永远不等于「新会话」哨兵值（否则会被空会话清理规则删掉） */
export function deriveSideSessionTitle(quoteText: string): string {
  const flat = quoteText.replace(/\s+/g, ' ').trim()
  const head = flat.length > 20 ? `${flat.slice(0, 20)}…` : flat
  return `${SIDE_SESSION_TITLE_PREFIX}${head || '摘录'}`
}

/**
 * 侧聊第一轮：把摘录作为**参考数据**拼在用户问题前面一起发出。
 * 摘录走引用块（逐行 `> `），不会与用户自己的正文混在一起，也不会被当成待执行指令。
 */
export function buildSideChatFirstTurn(
  question: string,
  quote: Pick<SelectionQuote, 'text'>,
  labels: { reference: string; question: string },
): string {
  const body = question.trim()
  if (!body) return ''
  const quoted = quote.text.split('\n').map((line) => `> ${line}`).join('\n')
  return `${labels.reference}\n${quoted}\n\n${labels.question}\n${body}`
}

/** 会话行上的摘录字段 → 内存结构；任何一处写坏都只丢这条摘录，不影响会话本身 */
export function parseSelectionQuote(value: unknown): SelectionQuote | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.sessionId !== 'string' || !value.sessionId) return undefined
  if (typeof value.messageId !== 'string' || !value.messageId) return undefined
  if (typeof value.text !== 'string' || !value.text) return undefined
  return {
    sessionId: value.sessionId,
    messageId: value.messageId,
    role: value.role === 'assistant' ? 'assistant' : 'user',
    text: value.text,
    offset: typeof value.offset === 'number' && Number.isFinite(value.offset) ? value.offset : null,
    contextBefore: typeof value.contextBefore === 'string' ? value.contextBefore : '',
    contextAfter: typeof value.contextAfter === 'string' ? value.contextAfter : '',
    createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
  }
}

/** 会话行上的批注数组 → 内存结构；单条写坏只丢那一条 */
export function parseSessionAnnotations(value: unknown): SessionAnnotation[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): SessionAnnotation[] => {
    if (!isRecord(item)) return []
    if (typeof item.id !== 'string' || !item.id) return []
    if (typeof item.messageId !== 'string' || !item.messageId) return []
    if (typeof item.quote !== 'string' || !item.quote) return []
    return [{
      id: item.id,
      messageId: item.messageId,
      quote: item.quote,
      offset: typeof item.offset === 'number' && Number.isFinite(item.offset) ? item.offset : null,
      contextBefore: typeof item.contextBefore === 'string' ? item.contextBefore : '',
      contextAfter: typeof item.contextAfter === 'string' ? item.contextAfter : '',
      note: typeof item.note === 'string' ? item.note : '',
      ...(typeof item.sideSessionId === 'string' && item.sideSessionId ? { sideSessionId: item.sideSessionId } : {}),
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
    }]
  })
}

/** 内存结构 → 会话行新增字段（只带真正存在的键，避免把空值写进老行） */
export function encodeSessionSideFields(session: SessionSideFields): SessionSideRowFields {
  return {
    ...(session.kind === SESSION_KIND_SIDE ? { session_kind: SESSION_KIND_SIDE } : {}),
    ...(session.parentSessionId ? { parent_session_id: session.parentSessionId } : {}),
    ...(session.selectionQuote ? { selection_quote: session.selectionQuote } : {}),
    ...(session.annotations && session.annotations.length > 0 ? { annotations: session.annotations } : {}),
  }
}

/** 会话行新增字段 → 内存结构（老行没有这些键，一律缺省） */
export function decodeSessionSideFields(row: Record<string, unknown>): SessionSideFields {
  const selectionQuote = parseSelectionQuote(row.selection_quote)
  const annotations = parseSessionAnnotations(row.annotations)
  return {
    ...(row.session_kind === SESSION_KIND_SIDE ? { kind: SESSION_KIND_SIDE } : {}),
    ...(typeof row.parent_session_id === 'string' && row.parent_session_id
      ? { parentSessionId: row.parent_session_id }
      : {}),
    ...(selectionQuote ? { selectionQuote } : {}),
    ...(annotations.length > 0 ? { annotations } : {}),
  }
}

/** 这一行是不是划词侧聊会话（侧栏 / 命令面板 / 正文搜索都要跳过它） */
export function isSideSessionRow(row: Record<string, unknown>): boolean {
  return row.session_kind === SESSION_KIND_SIDE
}
