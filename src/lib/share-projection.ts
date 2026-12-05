/**
 * 分享选集的纯投影逻辑：脱敏、投影、限额、快照校验与模式规则。
 *
 * 全部是字符串/数组运算，不碰 Electron、DOM 与 node:crypto，因此渲染层（确认界面预览）
 * 与主进程（发布前复核）跑的是**同一份实现**——预览看到的就是会发布出去的东西。
 * 需要摘要/随机数的地方一律留给 `src/lib/share-token.ts`（仅主进程与测试引用）。
 */
import type {
  ShareAccessResult,
  ShareAttachmentDraft,
  ShareAttachmentManifestEntry,
  ShareAttachmentPreview,
  ShareIssue,
  ShareLimits,
  ShareMessage,
  ShareMode,
  ShareRecord,
  ShareSnapshot,
  ShareToolCall,
  ShareToolResult,
} from '../types/share'

export const DEFAULT_SHARE_LIMITS: ShareLimits = {
  maxMessages: 200,
  maxTotalBytes: 512 * 1024,
  maxFiles: 20,
  maxFileBytes: 8 * 1024 * 1024,
  minTtlMs: 60 * 60 * 1000,
  maxTtlMs: 30 * 24 * 60 * 60 * 1000,
}

export const REDACTED_SECRET = '[redacted-secret]'
export const REDACTED_PATH = '[local-path]'

/** 主动内容：HTML / 脚本 / SVG / 可执行——永远按受控静态方式处理，不内联、不执行 */
const ACTIVE_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.shtml', '.hta', '.svg', '.svgz', '.xml',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vbs', '.vbe', '.wsf', '.wsh',
  '.ps1', '.psm1', '.bat', '.cmd', '.com', '.sh', '.bash', '.zsh', '.reg', '.lnk', '.url',
  '.exe', '.dll', '.msi', '.scr', '.jar', '.app', '.apk', '.dmg',
  '.py', '.rb', '.php', '.pl', '.lua',
])

const ACTIVE_MIME = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/javascript|text\/javascript|application\/x-msdownload|application\/x-sh|application\/vnd\.ms-htmlhelp|text\/xml)/i

const TEXT_PREVIEW_MIME = /^(?:text\/plain|text\/markdown|text\/csv|application\/json)/i

const RASTER_IMAGE_MIME = /^image\/(?:png|jpeg|jpg|gif|webp|bmp|avif)/i

// ── 脱敏 ──

const HIDDEN_BLOCKS: readonly RegExp[] = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<system-reminder>[\s\S]*$/gi,
  /<hidden-context>[\s\S]*?<\/hidden-context>/gi,
  /<hidden-context>[\s\S]*$/gi,
]

const SECRET_BLOCKS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
]

const SECRET_TOKENS: readonly RegExp[] = [
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/g,
]

/**
 * `key: value` 形态的凭据。值必须以非 `[` 开头：占位符本身以 `[` 开头，
 * 这条约束让 redactShareText 单次调用即幂等（第二次不会再把占位符当秘密重写）。
 */
const SECRET_KEY_VALUE =
  /\b((?:api[_-]?key|secret|token|password|passwd|access[_-]?key)\s*[:=]\s*)(["']?)(?!\[)[^\s"']{8,}\2/gi

/** 本机路径：Windows 盘符、UNC、file: URI、POSIX 常见根目录与 `~/` */
const LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  /file:\/\/\/?[^\s"'<>|)]+/gi,
  /\\\\[^\s"'<>|)]+/g,
  /\b[A-Za-z]:[\\/][^\s"'<>|)]*/g,
  /(?<![\w/\\])\/(?:home|Users|usr|var|opt|etc|tmp|mnt|srv|private|root|Volumes|proc|sys)\/[^\s"'<>|)]*/g,
  /(?<![\w~])~[\\/][^\s"'<>|)]*/g,
]

/**
 * 剥离本机路径、凭据与隐藏上下文。
 *
 * 幂等：同一个字符串脱敏两次结果不变，主进程复核时不会把预览里已经脱敏的内容再改一遍，
 * 「确认界面看到的就是会发布出去的」这条才成立。
 */
export function redactShareText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  let out = text
  for (const pattern of HIDDEN_BLOCKS) out = out.replace(pattern, '')
  for (const pattern of SECRET_BLOCKS) out = out.replace(pattern, REDACTED_SECRET)
  for (const pattern of SECRET_TOKENS) out = out.replace(pattern, REDACTED_SECRET)
  out = out.replace(SECRET_KEY_VALUE, `$1${REDACTED_SECRET}`)
  for (const pattern of LOCAL_PATH_PATTERNS) out = out.replace(pattern, REDACTED_PATH)
  return out
}

/** 内部权限 / 审批 / 远端设备身份：即使显式包含工具数据，这些键也一律不进分享 */
const DENIED_ARGUMENT_KEY = /^(?:permission|permissions|approval|approvals|approved|approve|grant|granted|allow|allowed|deny|denied|sandbox|device|deviceId|device_id|remoteDevice|remote_device|workspacePath|workspace_path|workingDir|working_dir|cwd)$/i

const MAX_ARGUMENT_DEPTH = 4

function sanitizeArgumentValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactShareText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= MAX_ARGUMENT_DEPTH) return undefined
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeArgumentValue(item, depth + 1)).filter((item) => item !== undefined)
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (DENIED_ARGUMENT_KEY.test(key)) continue
      const sanitized = sanitizeArgumentValue(child, depth + 1)
      if (sanitized !== undefined) out[key] = sanitized
    }
    return out
  }
  return undefined
}

/** 工具入参：脱敏 + 去掉权限/设备/路径类键 */
export function sanitizeShareToolArguments(args: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  const sanitized = sanitizeArgumentValue(args, 0)
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? (sanitized as Record<string, unknown>)
    : {}
}

// ── Markdown 安全归一 ──

/** 找出围栏代码块与行内代码的范围，改写时跳过它们 */
function findCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let offset = 0
  let fenceStart = -1
  for (const line of text.split('\n')) {
    const lineStart = offset
    offset += line.length + 1
    if (/^\s*(?:```|~~~)/.test(line)) {
      if (fenceStart === -1) fenceStart = lineStart
      else {
        ranges.push([fenceStart, offset])
        fenceStart = -1
      }
      continue
    }
    if (fenceStart !== -1) continue
    for (const match of line.matchAll(/`[^`\n]*`/g)) {
      ranges.push([lineStart + (match.index ?? 0), lineStart + (match.index ?? 0) + match[0].length])
    }
  }
  if (fenceStart !== -1) ranges.push([fenceStart, text.length])
  return ranges
}

function isInside(ranges: Array<[number, number]>, index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end)
}

/**
 * 把远程图片语法降级成普通链接。
 *
 * 分享正文是发布者可控内容、读者是匿名的：内联远程 `<img>` 等于让读者一打开页面就向
 * 发布者指定的第三方发请求（IP / UA / Referer 泄漏）。只处理 http(s) 与协议相对 `//`；
 * `data:` 不走网络、相对路径落在自身 origin，保持原样；代码围栏内不改写。
 */
export function normalizeShareMarkdown(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  const ranges = findCodeRanges(text)
  return text.replace(/!\[([^\]]*)\]\((\S+?)(\s+"[^"]*")?\)/g, (match, alt: string, url: string, title: string | undefined, index: number) => {
    if (isInside(ranges, index)) return match
    if (!/^(?:https?:)?\/\//i.test(url)) return match
    return `[${alt}](${url}${title ?? ''})`
  })
}

// ── 附件分类 ──

export function classifyShareAttachment(name: string, mimeType: string): { inert: boolean; preview: ShareAttachmentPreview } {
  const safeName = typeof name === 'string' ? name : ''
  const safeMime = typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream'
  const dot = safeName.lastIndexOf('.')
  const ext = dot > 0 ? safeName.slice(dot).toLowerCase() : ''
  const inert = ACTIVE_EXTENSIONS.has(ext) || ACTIVE_MIME.test(safeMime)
  if (inert) return { inert: true, preview: 'none' }
  if (RASTER_IMAGE_MIME.test(safeMime)) return { inert: false, preview: 'image' }
  if (TEXT_PREVIEW_MIME.test(safeMime)) return { inert: false, preview: 'text' }
  return { inert: false, preview: 'none' }
}

// ── 选集投影 ──

export interface ShareSourceAttachment {
  id: string
  name: string
  mimeType?: string
  size?: number
  path?: string
  dataUrl?: string
}

export interface ShareSourceMessage {
  id: string
  role: string
  content: string
  timestamp: number
  attachments?: ShareSourceAttachment[]
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  toolResults?: Array<{ toolCallId: string; content: string; isError?: boolean }>
  /** 隐藏上下文（system 提示、隐藏注入、过程占位卡）：整条不进分享 */
  hidden?: boolean
}

export interface ShareExtraFile {
  id: string
  path: string
  name?: string
  mimeType?: string
  size?: number
}

export interface ShareSelectionInput {
  title: string
  mode: ShareMode
  messages: readonly ShareSourceMessage[]
  selectedMessageIds: readonly string[]
  /** 显式勾选的消息附件；未勾选的一律不进分享 */
  selectedAttachmentIds?: readonly string[]
  /** FilesPanel 里显式勾选的文件（只走 manifest，不插消息行） */
  extraFiles?: readonly ShareExtraFile[]
  /** 工具数据默认排除，只有显式勾选才带上 */
  includeToolData?: boolean
  now: number
  limits?: ShareLimits
}

export interface ShareProjection {
  title: string
  mode: ShareMode
  createdAt: number
  messages: ShareMessage[]
  attachments: ShareAttachmentDraft[]
}

export type ShareProjectionResult =
  | { ok: true; projection: ShareProjection }
  | { ok: false; issues: ShareIssue[] }

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length
}

function basename(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1]! : value
}

function normalizeDedupKey(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
}

function toDraft(source: ShareSourceAttachment): ShareAttachmentDraft {
  const name = basename(source.name || 'file')
  const mimeType = source.mimeType && source.mimeType.trim() ? source.mimeType : 'application/octet-stream'
  const { inert, preview } = classifyShareAttachment(name, mimeType)
  return {
    id: source.id,
    name,
    mimeType,
    size: typeof source.size === 'number' && Number.isFinite(source.size) && source.size >= 0 ? source.size : 0,
    inert,
    preview,
    ...(source.path ? { path: source.path } : {}),
    ...(source.dataUrl ? { dataUrl: source.dataUrl } : {}),
  }
}

function isShareableRole(role: string, includeToolData: boolean): role is ShareMessage['role'] {
  if (role === 'user' || role === 'assistant') return true
  // tool 行本身就是工具数据：默认排除，只有显式勾选才出现
  return includeToolData && role === 'tool'
}

/**
 * 把「选中的消息 + 显式选中的文件」投影成可发布选集。
 *
 * 只会输出被选中的内容；system / 隐藏上下文整条丢弃；工具数据默认丢弃；
 * 正文与工具入参一律脱敏；超限返回带实际值与上限的 issues（不是笼统的「超过限制」）。
 */
export function projectShareSelection(input: ShareSelectionInput): ShareProjectionResult {
  const limits = input.limits ?? DEFAULT_SHARE_LIMITS
  const selectedMessages = new Set(input.selectedMessageIds)
  const selectedAttachments = new Set(input.selectedAttachmentIds ?? [])
  const includeToolData = input.includeToolData === true

  const messages: ShareMessage[] = []
  const drafts: ShareAttachmentDraft[] = []
  const seenKeys = new Set<string>()
  const issues: ShareIssue[] = []
  let contentBytes = 0

  const pushDraft = (draft: ShareAttachmentDraft): void => {
    const key = draft.path ? `path:${normalizeDedupKey(draft.path)}` : `id:${draft.id}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    drafts.push(draft)
  }

  for (const source of input.messages) {
    if (!selectedMessages.has(source.id)) continue
    if (source.hidden === true) continue
    if (!isShareableRole(source.role, includeToolData)) continue

    const content = normalizeShareMarkdown(redactShareText(source.content ?? ''))
    const attachmentIds: string[] = []
    for (const attachment of source.attachments ?? []) {
      if (!selectedAttachments.has(attachment.id)) continue
      const draft = toDraft(attachment)
      pushDraft(draft)
      if (!attachmentIds.includes(draft.id)) attachmentIds.push(draft.id)
    }

    const projected: ShareMessage = {
      id: source.id,
      role: source.role,
      content,
      timestamp: typeof source.timestamp === 'number' && Number.isFinite(source.timestamp) ? source.timestamp : 0,
      attachmentIds,
    }

    if (includeToolData) {
      const toolCalls: ShareToolCall[] = (source.toolCalls ?? [])
        .filter((call) => call && typeof call.id === 'string' && typeof call.name === 'string')
        .map((call) => ({ id: call.id, name: call.name, arguments: sanitizeShareToolArguments(call.arguments) }))
      const toolResults: ShareToolResult[] = (source.toolResults ?? [])
        .filter((result) => result && typeof result.toolCallId === 'string')
        .map((result) => ({
          toolCallId: result.toolCallId,
          content: redactShareText(typeof result.content === 'string' ? result.content : ''),
          ...(typeof result.isError === 'boolean' ? { isError: result.isError } : {}),
        }))
      if (toolCalls.length > 0) projected.toolCalls = toolCalls
      if (toolResults.length > 0) projected.toolResults = toolResults
    }

    contentBytes += utf8ByteLength(JSON.stringify(projected))
    messages.push(projected)
  }

  for (const file of input.extraFiles ?? []) {
    if (!file || typeof file.path !== 'string' || !file.path) continue
    pushDraft(toDraft({
      id: file.id,
      name: file.name || basename(file.path),
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      ...(typeof file.size === 'number' ? { size: file.size } : {}),
      path: file.path,
    }))
  }

  if (messages.length === 0 && drafts.length === 0) {
    issues.push({ code: 'empty_selection', actual: 0, limit: 0 })
  }
  if (messages.length > limits.maxMessages) {
    issues.push({ code: 'message_count_limit', actual: messages.length, limit: limits.maxMessages })
  }
  if (contentBytes > limits.maxTotalBytes) {
    issues.push({ code: 'content_size_limit', actual: contentBytes, limit: limits.maxTotalBytes })
  }
  if (drafts.length > limits.maxFiles) {
    issues.push({ code: 'file_count_limit', actual: drafts.length, limit: limits.maxFiles })
  }
  for (const draft of drafts) {
    if (draft.size > limits.maxFileBytes) {
      issues.push({ code: 'file_size_limit', actual: draft.size, limit: limits.maxFileBytes, name: draft.name })
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    projection: {
      title: redactShareText(input.title ?? '').slice(0, 120) || 'Shared conversation',
      mode: input.mode,
      createdAt: input.now,
      messages,
      attachments: drafts,
    },
  }
}

/**
 * 主进程对渲染层送来的投影再跑一遍脱敏与限额。
 *
 * 脱敏是幂等的，所以已经预览过的内容不会被改写；但如果调用方绕过界面塞了未脱敏的正文，
 * 这里仍然会把它剥干净——所有者授权只决定「谁能创建」，不决定「内容可以带什么」。
 */
export function sanitizeIncomingProjection(raw: unknown, limits: ShareLimits = DEFAULT_SHARE_LIMITS): ShareProjectionResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: [{ code: 'invalid_snapshot', actual: 0, limit: 0 }] }
  }
  const value = raw as Record<string, unknown>
  const mode = value.mode === 'import' ? 'import' : value.mode === 'view' ? 'view' : null
  if (!mode) return { ok: false, issues: [{ code: 'invalid_snapshot', actual: 0, limit: 0 }] }

  const messages: ShareMessage[] = []
  const rawMessages = Array.isArray(value.messages) ? value.messages : []
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, issues: [{ code: 'invalid_snapshot', actual: 0, limit: 0 }] }
    }
    const message = item as Record<string, unknown>
    if (typeof message.id !== 'string' || !message.id) {
      return { ok: false, issues: [{ code: 'invalid_snapshot', actual: 0, limit: 0 }] }
    }
    const role = message.role
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') {
      return { ok: false, issues: [{ code: 'invalid_snapshot', actual: 0, limit: 0 }] }
    }
    const projected: ShareMessage = {
      id: message.id,
      role,
      content: normalizeShareMarkdown(redactShareText(typeof message.content === 'string' ? message.content : '')),
      timestamp: typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : 0,
      attachmentIds: Array.isArray(message.attachmentIds)
        ? message.attachmentIds.filter((id): id is string => typeof id === 'string' && !!id)
        : [],
    }
    if (Array.isArray(message.toolCalls)) {
      const toolCalls: ShareToolCall[] = []
      for (const call of message.toolCalls) {
        if (!call || typeof call !== 'object') continue
        const record = call as Record<string, unknown>
        if (typeof record.id !== 'string' || typeof record.name !== 'string') continue
        toolCalls.push({
          id: record.id,
          name: record.name,
          arguments: sanitizeShareToolArguments(record.arguments as Record<string, unknown> | undefined),
        })
      }
      if (toolCalls.length > 0) projected.toolCalls = toolCalls
    }
    if (Array.isArray(message.toolResults)) {
      const toolResults: ShareToolResult[] = []
      for (const result of message.toolResults) {
        if (!result || typeof result !== 'object') continue
        const record = result as Record<string, unknown>
        if (typeof record.toolCallId !== 'string') continue
        toolResults.push({
          toolCallId: record.toolCallId,
          content: redactShareText(typeof record.content === 'string' ? record.content : ''),
          ...(typeof record.isError === 'boolean' ? { isError: record.isError } : {}),
        })
      }
      if (toolResults.length > 0) projected.toolResults = toolResults
    }
    messages.push(projected)
  }

  const attachments: ShareAttachmentDraft[] = []
  const rawAttachments = Array.isArray(value.attachments) ? value.attachments : []
  for (const item of rawAttachments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, issues: [{ code: 'invalid_snapshot', actual: 0, limit: 0 }] }
    }
    const attachment = item as Record<string, unknown>
    if (typeof attachment.id !== 'string' || !attachment.id) {
      return { ok: false, issues: [{ code: 'invalid_snapshot', actual: 0, limit: 0 }] }
    }
    const name = basename(typeof attachment.name === 'string' && attachment.name ? attachment.name : 'file')
    const mimeType = typeof attachment.mimeType === 'string' && attachment.mimeType ? attachment.mimeType : 'application/octet-stream'
    const { inert, preview } = classifyShareAttachment(name, mimeType)
    attachments.push({
      id: attachment.id,
      name,
      mimeType,
      size: typeof attachment.size === 'number' && Number.isFinite(attachment.size) && attachment.size >= 0 ? attachment.size : 0,
      inert,
      preview,
      ...(typeof attachment.path === 'string' && attachment.path ? { path: attachment.path } : {}),
      ...(typeof attachment.dataUrl === 'string' && attachment.dataUrl ? { dataUrl: attachment.dataUrl } : {}),
    })
  }

  const issues: ShareIssue[] = []
  let contentBytes = 0
  for (const message of messages) contentBytes += utf8ByteLength(JSON.stringify(message))
  if (messages.length === 0 && attachments.length === 0) {
    issues.push({ code: 'empty_selection', actual: 0, limit: 0 })
  }
  if (messages.length > limits.maxMessages) {
    issues.push({ code: 'message_count_limit', actual: messages.length, limit: limits.maxMessages })
  }
  if (contentBytes > limits.maxTotalBytes) {
    issues.push({ code: 'content_size_limit', actual: contentBytes, limit: limits.maxTotalBytes })
  }
  if (attachments.length > limits.maxFiles) {
    issues.push({ code: 'file_count_limit', actual: attachments.length, limit: limits.maxFiles })
  }
  for (const draft of attachments) {
    if (draft.size > limits.maxFileBytes) {
      issues.push({ code: 'file_size_limit', actual: draft.size, limit: limits.maxFileBytes, name: draft.name })
    }
  }
  if (issues.length > 0) return { ok: false, issues }

  return {
    ok: true,
    projection: {
      title: redactShareText(typeof value.title === 'string' ? value.title : '').slice(0, 120) || 'Shared conversation',
      mode,
      createdAt: typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : 0,
      messages,
      attachments,
    },
  }
}

// ── 快照 ──

/** 快照的规范化序列化（固定键序）：摘要只对这一份算，避免 JSON.stringify 的键序漂移 */
export function canonicalShareSnapshotPayload(snapshot: Omit<ShareSnapshot, 'snapshotSha256'>): string {
  return JSON.stringify({
    schemaVersion: snapshot.schemaVersion,
    title: snapshot.title,
    createdAt: snapshot.createdAt,
    mode: snapshot.mode,
    messages: snapshot.messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      timestamp: message.timestamp,
      attachmentIds: message.attachmentIds,
      ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolResults ? { toolResults: message.toolResults } : {}),
    })),
    attachments: snapshot.attachments.map((entry) => ({
      id: entry.id,
      name: entry.name,
      mimeType: entry.mimeType,
      size: entry.size,
      sha256: entry.sha256,
      storedName: entry.storedName,
      inert: entry.inert,
      preview: entry.preview,
    })),
  })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 快照校验：白名单重建。
 *
 * 只认契约里声明过的字段，未知字段一律丢掉——这样即便磁盘上的选集被塞了额外内容，
 * 也只会少不会多地进入读取与导入路径。
 */
export function validateShareSnapshot(raw: unknown): ShareSnapshot | null {
  if (!isPlainRecord(raw)) return null
  if (raw.schemaVersion !== 1) return null
  if (raw.mode !== 'view' && raw.mode !== 'import') return null
  if (typeof raw.title !== 'string') return null
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return null
  if (typeof raw.snapshotSha256 !== 'string' || raw.snapshotSha256.length !== 64) return null
  if (!Array.isArray(raw.messages) || !Array.isArray(raw.attachments)) return null

  const attachments: ShareAttachmentManifestEntry[] = []
  for (const item of raw.attachments) {
    if (!isPlainRecord(item)) return null
    if (typeof item.id !== 'string' || !item.id) return null
    if (typeof item.name !== 'string' || !item.name) return null
    if (typeof item.mimeType !== 'string' || !item.mimeType) return null
    if (typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0) return null
    if (typeof item.sha256 !== 'string' || item.sha256.length !== 64) return null
    if (typeof item.storedName !== 'string' || !item.storedName || item.storedName.includes('/') || item.storedName.includes('\\')) return null
    if (item.preview !== 'image' && item.preview !== 'text' && item.preview !== 'none') return null
    const { inert, preview } = classifyShareAttachment(item.name, item.mimeType)
    // 分类以本端为准：磁盘上被改成 inert=false 的主动内容在这里重新变回受控静态
    attachments.push({
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      sha256: item.sha256,
      storedName: item.storedName,
      inert: inert || item.inert === true,
      preview: inert ? 'none' : preview,
    })
  }

  const attachmentIds = new Set(attachments.map((entry) => entry.id))
  const messages: ShareMessage[] = []
  for (const item of raw.messages) {
    if (!isPlainRecord(item)) return null
    if (typeof item.id !== 'string' || !item.id) return null
    if (item.role !== 'user' && item.role !== 'assistant' && item.role !== 'tool') return null
    if (typeof item.content !== 'string') return null
    if (typeof item.timestamp !== 'number' || !Number.isFinite(item.timestamp)) return null
    const ids = Array.isArray(item.attachmentIds)
      ? item.attachmentIds.filter((id): id is string => typeof id === 'string' && attachmentIds.has(id))
      : []
    const message: ShareMessage = { id: item.id, role: item.role, content: item.content, timestamp: item.timestamp, attachmentIds: ids }
    if (Array.isArray(item.toolCalls)) {
      const toolCalls: ShareToolCall[] = []
      for (const call of item.toolCalls) {
        if (!isPlainRecord(call) || typeof call.id !== 'string' || typeof call.name !== 'string') continue
        toolCalls.push({ id: call.id, name: call.name, arguments: isPlainRecord(call.arguments) ? call.arguments : {} })
      }
      if (toolCalls.length > 0) message.toolCalls = toolCalls
    }
    if (Array.isArray(item.toolResults)) {
      const toolResults: ShareToolResult[] = []
      for (const result of item.toolResults) {
        if (!isPlainRecord(result) || typeof result.toolCallId !== 'string') continue
        toolResults.push({
          toolCallId: result.toolCallId,
          content: typeof result.content === 'string' ? result.content : '',
          ...(typeof result.isError === 'boolean' ? { isError: result.isError } : {}),
        })
      }
      if (toolResults.length > 0) message.toolResults = toolResults
    }
    messages.push(message)
  }

  return {
    schemaVersion: 1,
    title: raw.title,
    createdAt: raw.createdAt,
    mode: raw.mode,
    messages,
    attachments,
    snapshotSha256: raw.snapshotSha256,
  }
}

// ── 访问与模式规则 ──

/**
 * 每次读取正文、每次读取附件前都要过这一关。
 *
 * 撤销优先于过期（撤销是所有者的明确动作，语义上更该被报告）；两者都返回拒绝，
 * 调用方据此同时关掉正文与附件——附件不是「先拿到链接就永久可用」。
 */
export function evaluateShareAccess(record: ShareRecord | null, now: number): ShareAccessResult {
  if (!record) return { ok: false, reason: 'not_found' }
  if (typeof record.revokedAt === 'number') return { ok: false, reason: 'revoked' }
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt) || now >= record.expiresAt) {
    return { ok: false, reason: 'expired' }
  }
  return { ok: true, record }
}

/** 只有 import 模式允许收件人创建新会话；view 模式永远只读 */
export function canImportFromShare(mode: ShareMode): boolean {
  return mode === 'import'
}

export function isShareMode(value: unknown): value is ShareMode {
  return value === 'view' || value === 'import'
}
