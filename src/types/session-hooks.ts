/**
 * 会话钩子（session hook）类型。
 *
 * 钩子只在固定的具名事件上触发，入口固定为「一条命令 + 参数」，
 * 可传变量是一份封闭清单（不接受任意环境变量），每次调用都留审计记录。
 */

export const SESSION_HOOK_EVENTS = [
  'session.start',
  'user.message.submitted',
  'assistant.turn.finished',
  'tool.before',
  'tool.permission.requested',
  'tool.after',
  'tool.failed',
  'session.end',
] as const

export type SessionHookEvent = (typeof SESSION_HOOK_EVENTS)[number]
export type SessionHookExecution = 'shell' | 'process'

export const SESSION_HOOK_VARIABLES = [
  'sessionId',
  'messageId',
  'workingDir',
  'toolName',
  'eventName',
  'hookId',
] as const

export type SessionHookVariable = (typeof SESSION_HOOK_VARIABLES)[number]

const TOOL_EVENT_VARIABLES = ['sessionId', 'messageId', 'toolName', 'workingDir', 'eventName', 'hookId'] as const

/** 每个事件实际能提供的变量（未列出的变量在触发时视为不可用） */
export const SESSION_HOOK_EVENT_VARIABLES: Record<SessionHookEvent, readonly SessionHookVariable[]> = {
  'session.start': ['sessionId', 'workingDir', 'eventName', 'hookId'],
  'user.message.submitted': ['sessionId', 'messageId', 'workingDir', 'eventName', 'hookId'],
  'assistant.turn.finished': ['sessionId', 'messageId', 'workingDir', 'eventName', 'hookId'],
  'tool.before': TOOL_EVENT_VARIABLES,
  'tool.permission.requested': TOOL_EVENT_VARIABLES,
  'tool.after': TOOL_EVENT_VARIABLES,
  'tool.failed': TOOL_EVENT_VARIABLES,
  'session.end': ['sessionId', 'workingDir', 'eventName', 'hookId'],
}

export const HOOK_TIMEOUT_MIN_MS = 500
export const HOOK_TIMEOUT_MAX_MS = 120_000
export const HOOK_TIMEOUT_DEFAULT_MS = 30_000
export const HOOK_MATCHER_MAX_LENGTH = 256
export const HOOK_MAX_ARGUMENTS = 128
export const HOOK_MAX_ARGUMENT_LENGTH = 8_192
export const HOOK_MAX_COMMAND_LENGTH = 4_096

export interface SessionHookDefinition {
  id: string
  pluginId?: string
  event: SessionHookEvent
  /** Notify hooks are observational. Gate is opt-in and only applies to tool.before. */
  mode?: 'notify' | 'gate'
  /** 缺省沿用旧配置的 Shell 引用规则。 */
  execution?: SessionHookExecution
  /** 展示名（可选） */
  label?: string
  /** 可执行文件或 Shell 入口命令，参数逐项填写。 */
  command: string
  args: string[]
  /** 该钩子允许接收的变量（必须是封闭清单的子集） */
  variables: SessionHookVariable[]
  /** 可选的精确工具名过滤，仅适用于工具事件。 */
  toolNames?: string[]
  /** 工具事件的额外匹配表达式，和 toolNames 同时生效。 */
  matcher?: string
  /** 可选的单工作区范围。旧定义适用于任一已信任目录。 */
  workspaceDir?: string
  timeoutMs: number
  /** 默认停用：必须用户显式同意 + 工作区受信后才允许打开 */
  enabled: boolean
  /** 用户同意的时间戳；undefined = 未同意，任何事件都不会触发它 */
  consentedAt?: number
}

export interface SessionHookGateResult {
  blocked: boolean
  cancelled: boolean
  reason?: string
  records: SessionHookAuditRecord[]
}

export interface SessionHookContext {
  sessionId: string
  messageId?: string
  toolName?: string
  workingDir: string
}

export type SessionHookAuditStatus = 'started' | 'finished' | 'timeout' | 'error' | 'cancelled' | 'blocked'

export interface SessionHookAuditRecord {
  invocationId: string
  hookId: string
  pluginId?: string
  event: SessionHookEvent
  status: SessionHookAuditStatus
  sessionId?: string
  messageId?: string
  toolName?: string
  startedAt: number
  endedAt?: number
  exitCode?: number
  error?: string
  workingDir?: string
}

export interface SessionHookPending {
  invocationId: string
  hookId: string
  event: SessionHookEvent
  startedAt: number
}
