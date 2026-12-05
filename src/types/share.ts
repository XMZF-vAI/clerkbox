/**
 * 会话分享（handoff 第 7 项）的跨进程类型。
 *
 * 刻意与 `src/remote/protocol` 的私有远控配对完全分开：远控是「设备配对后长期持有本机
 * 能力」，分享是「一次性、只读、带有效期的不可变选集」。两者的所有者授权模型不同，
 * 混用一份类型迟早会把远控的设备身份带进分享载荷。
 */

/** 两种显式权限模式：view=只读查看；import=收件人经本人确认后可创建新会话 */
export type ShareMode = 'view' | 'import'

/** 附件在分享预览里的呈现方式；active 内容永远是 'none' */
export type ShareAttachmentPreview = 'image' | 'text' | 'none'

/** 发布前（投影阶段）的附件草稿：仍带发布端读取字节所需的来源，但快照里不会有 */
export interface ShareAttachmentDraft {
  id: string
  /** 展示名：只保留 basename，本机目录不入快照 */
  name: string
  mimeType: string
  /** 声明字节数；发布端读到真实字节后会复核 */
  size: number
  /** 主动内容（HTML / 脚本 / SVG / 可执行）：一律受控静态处理，不内联、不执行 */
  inert: boolean
  preview: ShareAttachmentPreview
  /** 本机绝对路径（仅发布端读字节用，绝不写入快照） */
  path?: string
  /** 图片附件的内联 data URL（仅发布端读字节用，绝不写入快照） */
  dataUrl?: string
}

/** 快照里的附件清单项：不可变、无本机路径、带内容摘要 */
export interface ShareAttachmentManifestEntry {
  id: string
  name: string
  mimeType: string
  size: number
  sha256: string
  /** 分享目录内的随机存储名（不含原始路径与原始文件名） */
  storedName: string
  inert: boolean
  preview: ShareAttachmentPreview
}

export interface ShareToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ShareToolResult {
  toolCallId: string
  content: string
  isError?: boolean
}

export interface ShareMessage {
  id: string
  /** system 角色（隐藏上下文）在投影阶段就被丢弃，快照里不可能出现 */
  role: 'user' | 'assistant' | 'tool'
  content: string
  timestamp: number
  /** 引用的附件 id（闭包于同一份 manifest） */
  attachmentIds: string[]
  /** 仅在发布者显式勾选「包含工具数据」时存在 */
  toolCalls?: ShareToolCall[]
  toolResults?: ShareToolResult[]
}

/** 创建时冻结的不可变选集 */
export interface ShareSnapshot {
  schemaVersion: 1
  title: string
  createdAt: number
  mode: ShareMode
  messages: ShareMessage[]
  attachments: ShareAttachmentManifestEntry[]
  /** 快照自身的 sha256：读取与导入前复核，防止磁盘上的选集被改写 */
  snapshotSha256: string
}

export interface ShareRecord {
  id: string
  /** 随机访问令牌的 sha256 摘要；原始令牌只在创建时回给所有者一次，绝不落盘 */
  tokenDigest: string
  mode: ShareMode
  createdAt: number
  expiresAt: number
  /** 非 null = 已撤销；撤销与过期同样关闭正文与附件访问 */
  revokedAt: number | null
  snapshot: ShareSnapshot
}

export interface ShareLimits {
  maxMessages: number
  /** 选集正文（消息 + 工具数据）的总 UTF-8 字节上限 */
  maxTotalBytes: number
  maxFiles: number
  maxFileBytes: number
  minTtlMs: number
  maxTtlMs: number
}

export type ShareIssueCode =
  | 'empty_selection'
  | 'message_count_limit'
  | 'content_size_limit'
  | 'file_count_limit'
  | 'file_size_limit'
  | 'ttl_out_of_range'
  | 'invalid_snapshot'
  | 'unknown_attachment'

export interface ShareIssue {
  code: ShareIssueCode
  actual: number
  limit: number
  /** 仅 basename，用于「哪个文件超限」的定位 */
  name?: string
}

export type ShareAccessDenial = 'not_found' | 'expired' | 'revoked'

export type ShareAccessResult =
  | { ok: true; record: ShareRecord }
  | { ok: false; reason: ShareAccessDenial }

/** 创建成功后的回执：原始令牌只在这里出现一次 */
export interface ShareCreateResult {
  id: string
  token: string
  /** 分享服务的只读地址；分享服务未在运行时为 null（不伪造 URL） */
  url: string | null
  mode: ShareMode
  createdAt: number
  expiresAt: number
}

export interface ShareSummary {
  id: string
  mode: ShareMode
  title: string
  createdAt: number
  expiresAt: number
  revokedAt: number | null
  messageCount: number
  attachmentCount: number
}

/** 导入落库的目标（主进程注入 ChatStore 的最小面） */
export interface ShareImportTarget {
  createSession(row: Record<string, unknown>): Promise<void>
  /** 整批原子写入（ChatStore.compactMessages） */
  writeMessages(sessionId: string, rows: Record<string, unknown>[]): Promise<void>
  deleteSession(sessionId: string): Promise<void>
}

/**
 * 可插拔发布后端（未来的托管分享服务）。
 *
 * 本地实现不使用它；契约先定下来是为了让「分享部署」独立于私有远控单独确定，
 * 且不在这轮凭空捏造一个托管端点。
 */
export interface SharePublisher {
  publish(input: { snapshot: ShareSnapshot; blobs: Array<{ storedName: string; bytes: Uint8Array }> }): Promise<void>
  revoke(shareId: string): Promise<void>
}
