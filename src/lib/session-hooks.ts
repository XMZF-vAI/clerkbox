/**
 * 会话钩子的定义校验与运行时（纯逻辑：执行器与工作区信任判定都由外部注入）。
 *
 * 边界：
 * - 钩子只在固定的具名事件上触发，入口只有「命令 + 参数」这一种形态；
 * - 变量来自封闭清单，声明之外的 `${x}` 在定义期就报错，触发期缺值同样报错；
 * - 默认停用：没有用户同意、或工作区未被信任，钩子一律不执行；
 * - 每次调用都写审计（started + 终态），停用 / 撤销同意会取消待执行钩子。
 */
import { quote } from 'shell-quote'
import {
  HOOK_TIMEOUT_DEFAULT_MS,
  HOOK_TIMEOUT_MAX_MS,
  HOOK_TIMEOUT_MIN_MS,
  SESSION_HOOK_EVENTS,
  SESSION_HOOK_EVENT_VARIABLES,
  SESSION_HOOK_VARIABLES,
  type SessionHookAuditRecord,
  type SessionHookContext,
  type SessionHookDefinition,
  type SessionHookEvent,
  type SessionHookPending,
  type SessionHookVariable,
} from '../types/session-hooks'

export type SessionHookErrorCode =
  | 'invalid-hook'
  | 'unknown-event'
  | 'unknown-variable'
  | 'variable-unavailable'
  | 'invalid-timeout'
  | 'unsafe-argument'
  | 'consent-required'
  | 'workspace-untrusted'

export class SessionHookError extends Error {
  readonly code: SessionHookErrorCode
  readonly field: string

  constructor(code: SessionHookErrorCode, field: string, message: string) {
    super(message)
    this.name = 'SessionHookError'
    this.code = code
    this.field = field
  }
}

export type HookShellType = 'sh' | 'bash' | 'zsh' | 'cmd' | 'powershell'

const HOOK_FIELDS = ['id', 'event', 'label', 'command', 'args', 'variables', 'timeoutMs', 'enabled', 'consentedAt'] as const
const HOOK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const VARIABLE_REFERENCE = /\$\{([A-Za-z][A-Za-z0-9_]*)\}/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function referencesIn(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(VARIABLE_REFERENCE)) {
    if (match[1]) found.push(match[1])
  }
  return found
}

/** 严格解析一条钩子定义；未知字段 / 未知事件 / 未知变量 / 越界超时一律抛错 */
export function parseSessionHookDefinition(raw: unknown): SessionHookDefinition {
  if (!isRecord(raw)) throw new SessionHookError('invalid-hook', '', 'hook definition must be an object')
  for (const key of Object.keys(raw)) {
    if (!HOOK_FIELDS.includes(key as (typeof HOOK_FIELDS)[number])) {
      throw new SessionHookError('invalid-hook', key, `unknown field "${key}"`)
    }
  }

  const id = raw.id
  if (typeof id !== 'string' || !HOOK_ID_PATTERN.test(id)) {
    throw new SessionHookError('invalid-hook', 'id', 'hook id must match [A-Za-z0-9][A-Za-z0-9._-]*')
  }

  const event = raw.event
  if (typeof event !== 'string' || !SESSION_HOOK_EVENTS.includes(event as SessionHookEvent)) {
    throw new SessionHookError('unknown-event', 'event', `unknown session event "${String(event)}"`)
  }

  const command = raw.command
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new SessionHookError('invalid-hook', 'command', 'command must be a non-empty string')
  }
  if (/[\r\n]/.test(command)) {
    throw new SessionHookError('invalid-hook', 'command', 'command must not contain line breaks')
  }

  let args: string[] = []
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== 'string')) {
      throw new SessionHookError('invalid-hook', 'args', 'args must be an array of strings')
    }
    args = raw.args as string[]
  }
  if (args.some((item) => /[\r\n]/.test(item))) {
    throw new SessionHookError('invalid-hook', 'args', 'args must not contain line breaks')
  }

  let variables: SessionHookVariable[] = []
  if (raw.variables !== undefined) {
    if (!Array.isArray(raw.variables)) {
      throw new SessionHookError('invalid-hook', 'variables', 'variables must be an array')
    }
    const seen = new Set<string>()
    for (const item of raw.variables) {
      if (typeof item !== 'string' || !SESSION_HOOK_VARIABLES.includes(item as SessionHookVariable)) {
        throw new SessionHookError('unknown-variable', 'variables', `unknown variable "${String(item)}"`)
      }
      if (!SESSION_HOOK_EVENT_VARIABLES[event as SessionHookEvent].includes(item as SessionHookVariable)) {
        throw new SessionHookError(
          'variable-unavailable',
          'variables',
          `variable "${item}" is not available for event "${event}"`
        )
      }
      if (!seen.has(item)) {
        seen.add(item)
        variables.push(item as SessionHookVariable)
      }
    }
  }

  // 引用了未声明的变量：命令模板里出现 ${x} 就必须在 variables 里点名同意
  const declared = new Set<string>(variables)
  for (const token of [command, ...args]) {
    for (const reference of referencesIn(token)) {
      if (!declared.has(reference)) {
        throw new SessionHookError(
          'unknown-variable',
          'command',
          `variable "${reference}" is referenced but not declared in variables`
        )
      }
    }
  }

  let timeoutMs = HOOK_TIMEOUT_DEFAULT_MS
  if (raw.timeoutMs !== undefined) {
    const value = raw.timeoutMs
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new SessionHookError('invalid-timeout', 'timeoutMs', 'timeoutMs must be a finite number')
    }
    if (value < HOOK_TIMEOUT_MIN_MS || value > HOOK_TIMEOUT_MAX_MS) {
      throw new SessionHookError(
        'invalid-timeout',
        'timeoutMs',
        `timeoutMs must be between ${HOOK_TIMEOUT_MIN_MS} and ${HOOK_TIMEOUT_MAX_MS}`
      )
    }
    timeoutMs = Math.floor(value)
  }

  let enabled = false
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throw new SessionHookError('invalid-hook', 'enabled', 'enabled must be a boolean')
    }
    enabled = raw.enabled
  }

  let consentedAt: number | undefined
  if (raw.consentedAt !== undefined) {
    if (typeof raw.consentedAt !== 'number' || !Number.isFinite(raw.consentedAt)) {
      throw new SessionHookError('invalid-hook', 'consentedAt', 'consentedAt must be a finite number')
    }
    consentedAt = raw.consentedAt
  }

  let label: string | undefined
  if (raw.label !== undefined) {
    if (typeof raw.label !== 'string') {
      throw new SessionHookError('invalid-hook', 'label', 'label must be a string')
    }
    label = raw.label
  }

  const definition: SessionHookDefinition = {
    id,
    event: event as SessionHookEvent,
    ...(label !== undefined ? { label } : {}),
    command,
    args,
    variables,
    timeoutMs,
    enabled,
    ...(consentedAt !== undefined ? { consentedAt } : {}),
  }
  return definition
}

/**
 * 按目标 shell 给单个 argv 元素加引号。
 * cmd.exe 没有通用的转义方案，遇到 `%` `!` `"` 一律拒绝（fail-closed）。
 */
export function quoteHookToken(token: string, shell: HookShellType): string {
  if (shell === 'cmd') {
    if (/["%!\r\n]/.test(token)) {
      throw new SessionHookError('unsafe-argument', 'args', 'argument contains characters cmd.exe cannot quote safely')
    }
    return `"${token}"`
  }
  if (shell === 'powershell') {
    if (/[\r\n]/.test(token)) {
      throw new SessionHookError('unsafe-argument', 'args', 'argument must not contain line breaks')
    }
    return `'${token.replace(/'/g, "''")}'`
  }
  if (/[\r\n]/.test(token)) {
    throw new SessionHookError('unsafe-argument', 'args', 'argument must not contain line breaks')
  }
  try {
    return quote([token])
  } catch {
    throw new SessionHookError('unsafe-argument', 'args', 'argument could not be quoted for the target shell')
  }
}

function variableValue(
  variable: SessionHookVariable,
  hook: SessionHookDefinition,
  context: SessionHookContext
): string {
  switch (variable) {
    case 'hookId':
      return hook.id
    case 'eventName':
      return hook.event
    case 'sessionId':
      return context.sessionId
    case 'workingDir':
      return context.workingDir
    case 'messageId':
      if (context.messageId === undefined) {
        throw new SessionHookError('variable-unavailable', 'messageId', 'messageId is not available for this invocation')
      }
      return context.messageId
    case 'toolName':
      if (context.toolName === undefined) {
        throw new SessionHookError('variable-unavailable', 'toolName', 'toolName is not available for this invocation')
      }
      return context.toolName
    default:
      throw new SessionHookError('unknown-variable', variable, `unknown variable "${String(variable)}"`)
  }
}

/** 把钩子定义 + 上下文渲染成一条可交给已批准入口执行的命令字符串 */
export function buildHookCommand(
  hook: SessionHookDefinition,
  context: SessionHookContext,
  shell: HookShellType
): string {
  const declared = new Set<string>(hook.variables)
  const substitute = (token: string): string =>
    token.replace(VARIABLE_REFERENCE, (_match, name: string) => {
      if (!declared.has(name)) {
        throw new SessionHookError('unknown-variable', 'command', `variable "${name}" is not declared for this hook`)
      }
      return variableValue(name as SessionHookVariable, hook, context)
    })
  const tokens = [substitute(hook.command), ...hook.args.map(substitute)]
  return tokens.map((token) => quoteHookToken(token, shell)).join(' ')
}

export interface HookExecutionRequest {
  hookId: string
  event: SessionHookEvent
  command: string
  cwd: string
  timeoutMs: number
  signal: AbortSignal
}

export interface HookExecutor {
  /** 走宿主已批准的入口执行；signal.aborted 时必须尽快终止子进程 */
  run(request: HookExecutionRequest): Promise<{ exitCode: number }>
}

export interface SessionHookRuntimeOptions {
  executor: HookExecutor
  isWorkspaceTrusted: (workingDir: string) => boolean
  now?: () => number
  /** 审计记录上限（超出丢弃最旧的） */
  maxAuditRecords?: number
}

const DEFAULT_MAX_AUDIT_RECORDS = 500

interface InFlight {
  pending: SessionHookPending
  abort: () => void
}

let invocationSequence = 0

function nextInvocationId(hookId: string): string {
  invocationSequence += 1
  return `${hookId}#${invocationSequence}`
}

export class SessionHookRuntime {
  private readonly executor: HookExecutor
  private readonly isWorkspaceTrusted: (workingDir: string) => boolean
  private readonly now: () => number
  private readonly maxAuditRecords: number
  private readonly hooks = new Map<string, SessionHookDefinition>()
  private readonly inFlight = new Map<string, InFlight>()
  private readonly audit: SessionHookAuditRecord[] = []
  private readonly listeners = new Set<(records: SessionHookAuditRecord[]) => void>()

  constructor(options: SessionHookRuntimeOptions) {
    this.executor = options.executor
    this.isWorkspaceTrusted = options.isWorkspaceTrusted
    this.now = options.now ?? Date.now
    this.maxAuditRecords = options.maxAuditRecords ?? DEFAULT_MAX_AUDIT_RECORDS
  }

  list(): SessionHookDefinition[] {
    return [...this.hooks.values()]
  }

  get(id: string): SessionHookDefinition | undefined {
    return this.hooks.get(id)
  }

  /**
   * 新增 / 覆盖一条定义。
   * 入口（event / command / args / variables）变了就等于换了一条钩子：同意必须重新给。
   */
  upsert(raw: unknown): SessionHookDefinition {
    const next = parseSessionHookDefinition(raw)
    const previous = this.hooks.get(next.id)
    if (previous) {
      const sameEntryPoint =
        previous.event === next.event &&
        previous.command === next.command &&
        previous.args.join('\u0000') === next.args.join('\u0000') &&
        previous.variables.join(',') === next.variables.join(',')
      if (!sameEntryPoint) {
        next.consentedAt = undefined
        next.enabled = false
      }
    }
    this.hooks.set(next.id, next)
    if (!next.enabled || next.consentedAt === undefined) this.cancelPendingFor(next.id)
    return next
  }

  remove(id: string): void {
    this.cancelPendingFor(id)
    this.hooks.delete(id)
  }

  grantConsent(id: string, at?: number): SessionHookDefinition {
    const hook = this.hooks.get(id)
    if (!hook) throw new SessionHookError('invalid-hook', 'id', `unknown hook "${id}"`)
    const next: SessionHookDefinition = { ...hook, consentedAt: at ?? this.now() }
    this.hooks.set(id, next)
    return next
  }

  /** 撤销同意：立即停用并取消待执行钩子 */
  revokeConsent(id: string): SessionHookDefinition {
    const hook = this.hooks.get(id)
    if (!hook) throw new SessionHookError('invalid-hook', 'id', `unknown hook "${id}"`)
    const next: SessionHookDefinition = { ...hook, consentedAt: undefined, enabled: false }
    this.hooks.set(id, next)
    this.cancelPendingFor(id)
    return next
  }

  /** 启用必须同时满足「用户已同意」与「工作区受信」；禁用永远成功并取消待执行钩子 */
  setEnabled(
    id: string,
    enabled: boolean,
    options: { workingDir: string }
  ): { ok: true; hook: SessionHookDefinition } | { ok: false; reason: SessionHookErrorCode } {
    const hook = this.hooks.get(id)
    if (!hook) throw new SessionHookError('invalid-hook', 'id', `unknown hook "${id}"`)
    if (!enabled) {
      const next: SessionHookDefinition = { ...hook, enabled: false }
      this.hooks.set(id, next)
      this.cancelPendingFor(id)
      return { ok: true, hook: next }
    }
    if (hook.consentedAt === undefined) return { ok: false, reason: 'consent-required' }
    if (!this.isWorkspaceTrusted(options.workingDir)) return { ok: false, reason: 'workspace-untrusted' }
    const next: SessionHookDefinition = { ...hook, enabled: true }
    this.hooks.set(id, next)
    return { ok: true, hook: next }
  }

  pending(): SessionHookPending[] {
    return [...this.inFlight.values()].map((entry) => entry.pending)
  }

  auditLog(): SessionHookAuditRecord[] {
    return [...this.audit]
  }

  subscribe(listener: (records: SessionHookAuditRecord[]) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 取消全部待执行钩子（停用 / 撤销同意 / 宿主退出时调用） */
  cancelPending(): void {
    for (const entry of [...this.inFlight.values()]) entry.abort()
  }

  private cancelPendingFor(hookId: string): void {
    for (const entry of [...this.inFlight.values()]) {
      if (entry.pending.hookId === hookId) entry.abort()
    }
  }

  private record(entry: SessionHookAuditRecord, sink?: SessionHookAuditRecord[]): SessionHookAuditRecord {
    this.audit.push(entry)
    if (this.audit.length > this.maxAuditRecords) this.audit.splice(0, this.audit.length - this.maxAuditRecords)
    sink?.push(entry)
    for (const listener of this.listeners) listener([entry])
    return entry
  }

  /**
   * 触发一个具名事件。返回本次产生的全部审计记录（每个被触发的钩子一条 started + 一条终态）。
   * 未同意 / 未受信 / 已停用的钩子不会执行任何东西。
   */
  async emit(event: SessionHookEvent, context: SessionHookContext, shell: HookShellType = 'sh'): Promise<SessionHookAuditRecord[]> {
    const matching = this.list().filter((hook) => hook.event === event)
    const records: SessionHookAuditRecord[] = []
    const runs: Array<Promise<void>> = []
    for (const hook of matching) {
      if (!hook.enabled) continue
      if (hook.consentedAt === undefined) {
        this.record({
          invocationId: nextInvocationId(hook.id),
          hookId: hook.id,
          event,
          status: 'blocked',
          startedAt: this.now(),
          endedAt: this.now(),
          error: 'consent-required',
          workingDir: context.workingDir,
        }, records)
        continue
      }
      if (!this.isWorkspaceTrusted(context.workingDir)) {
        this.record({
          invocationId: nextInvocationId(hook.id),
          hookId: hook.id,
          event,
          status: 'blocked',
          startedAt: this.now(),
          endedAt: this.now(),
          error: 'workspace-untrusted',
          workingDir: context.workingDir,
        }, records)
        continue
      }
      runs.push(this.invoke(hook, context, shell, records).then(() => undefined))
    }
    await Promise.all(runs)
    return records
  }

  private async invoke(
    hook: SessionHookDefinition,
    context: SessionHookContext,
    shell: HookShellType,
    sink: SessionHookAuditRecord[]
  ): Promise<SessionHookAuditRecord> {
    const invocationId = nextInvocationId(hook.id)
    const startedAt = this.now()
    const controller = new AbortController()
    const inFlight: InFlight = {
      pending: { invocationId, hookId: hook.id, event: hook.event, startedAt },
      abort: () => controller.abort(),
    }
    this.inFlight.set(invocationId, inFlight)
    this.record({
      invocationId,
      hookId: hook.id,
      event: hook.event,
      status: 'started',
      startedAt,
      workingDir: context.workingDir,
    }, sink)

    const finish = (status: SessionHookAuditRecord['status'], extra: Partial<SessionHookAuditRecord> = {}) => {
      this.inFlight.delete(invocationId)
      return this.record({
        invocationId,
        hookId: hook.id,
        event: hook.event,
        status,
        startedAt,
        endedAt: this.now(),
        workingDir: context.workingDir,
        ...extra,
      }, sink)
    }

    let command: string
    try {
      command = buildHookCommand(hook, context, shell)
    } catch (error) {
      return finish('error', { error: (error as Error).message })
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(new Error('hook-timeout'))
      }, hook.timeoutMs)
    })
    // 执行器先完成时定时器仍会 reject；挂一个处理器避免 unhandled rejection
    timeout.catch(() => undefined)

    try {
      const result = await Promise.race([
        this.executor.run({
          hookId: hook.id,
          event: hook.event,
          command,
          cwd: context.workingDir,
          timeoutMs: hook.timeoutMs,
          signal: controller.signal,
        }),
        timeout,
      ])
      if (controller.signal.aborted) return finish('cancelled', { error: 'aborted' })
      return finish('finished', { exitCode: result.exitCode })
    } catch (error) {
      if (timedOut) return finish('timeout', { error: `hook exceeded ${hook.timeoutMs}ms` })
      if (controller.signal.aborted) return finish('cancelled', { error: (error as Error).message })
      return finish('error', { error: (error as Error).message })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
