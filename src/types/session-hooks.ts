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
  'tool.after',
  'session.end',
] as const

export type SessionHookEvent = (typeof SESSION_HOOK_EVENTS)[number]

export const SESSION_HOOK_VARIABLES = [
  'sessionId',
  'messageId',
  'workingDir',
  'toolName',
  'eventName',
  'hookId',
] as const

export type SessionHookVariable = (typeof SESSION_HOOK_VARIABLES)[number]

/** 每个事件实际能提供的变量（未列出的变量在触发时视为不可用） */
export const SESSION_HOOK_EVENT_VARIABLES: Record<SessionHookEvent, readonly SessionHookVariable[]> = {
  'session.start': ['sessionId', 'workingDir', 'eventName', 'hookId'],
  'user.message.submitted': ['sessionId', 'messageId', 'workingDir', 'eventName', 'hookId'],
  'assistant.turn.finished': ['sessionId', 'messageId', 'workingDir', 'eventName', 'hookId'],
  'tool.before': ['sessionId', 'messageId', 'toolName', 'workingDir', 'eventName', 'hookId'],
  'tool.after': ['sessionId', 'messageId', 'toolName', 'workingDir', 'eventName', 'hookId'],
  'session.end': ['sessionId', 'workingDir', 'eventName', 'hookId'],
}

export const HOOK_TIMEOUT_MIN_MS = 500
export const HOOK_TIMEOUT_MAX_MS = 120_000
export const HOOK_TIMEOUT_DEFAULT_MS = 30_000

export interface SessionHookDefinition {
  id: string
  event: SessionHookEvent
  /** 展示名（可选） */
  label?: string
  /** 入口命令（argv[0]），走已批准的宿主命令入口执行 */
  command: string
  args: string[]
  /** 该钩子允许接收的变量（必须是封闭清单的子集） */
  variables: SessionHookVariable[]
  timeoutMs: number
  /** 默认停用：必须用户显式同意 + 工作区受信后才允许打开 */
  enabled: boolean
  /** 用户同意的时间戳；undefined = 未同意，任何事件都不会触发它 */
  consentedAt?: number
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
  event: SessionHookEvent
  status: SessionHookAuditStatus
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
