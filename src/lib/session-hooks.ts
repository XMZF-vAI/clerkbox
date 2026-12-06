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
import { isTrustableDirectory, normalizeTrustedDirectory } from './workspace-trust'
import {
  HOOK_MATCHER_MAX_LENGTH,
  HOOK_MAX_ARGUMENTS,
  HOOK_MAX_ARGUMENT_LENGTH,
  HOOK_MAX_COMMAND_LENGTH,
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
  type SessionHookGateResult,
  type SessionHookPending,
  type SessionHookVariable,
} from '../types/session-hooks'

export type SessionHookErrorCode =
  | 'invalid-hook'
  | 'invalid-matcher'
  | 'unsafe-matcher'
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

export const HOOK_GATE_MAX_STDOUT_BYTES = 8 * 1024
export const HOOK_GATE_MAX_REASON_LENGTH = 2000
const HOOK_FIELDS = ['id', 'pluginId', 'event', 'mode', 'execution', 'label', 'command', 'args', 'variables', 'toolNames', 'matcher', 'workspaceDir', 'timeoutMs', 'enabled', 'consentedAt'] as const
const HOOK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const VARIABLE_REFERENCE = /\$\{([A-Za-z][A-Za-z0-9_]*)\}/g
const EXACT_MATCHER = /^[A-Za-z0-9_|]+$/
const MAX_TOOL_NAME_LENGTH = 128

/** Bound synchronous backtracking by limiting branches, and allow a quantifier on one atom only. */
function isBoundedMatcher(pattern: string): boolean {
  let inClass = false
  let previousWasGroup = false
  let alternatives = 0
  let quantifiers = 0
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]
    if (character === '\\') {
      const escaped = pattern[++index]
      if (!inClass && escaped && /[0-9k]/.test(escaped)) return false
      previousWasGroup = false
      continue
    }
    if (inClass) {
      if (character === ']') inClass = false
      continue
    }
    if (character === '[') {
      inClass = true
      previousWasGroup = false
      continue
    }
    if (character === '(' && pattern[index + 1] === '?') {
      if (pattern[index + 2] !== ':') return false
      index += 2
      previousWasGroup = false
      continue
    }
    if (character === '|' && ++alternatives > 4) return false
    if (character === '*' || character === '+' || character === '?' || character === '{') {
      if (++quantifiers > 1 || previousWasGroup) return false
      if (character === '{') {
        const repeat = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index))
        if (!repeat || Number(repeat[1]) > MAX_TOOL_NAME_LENGTH || Number(repeat[2] || 0) > MAX_TOOL_NAME_LENGTH) return false
        index += repeat[0].length - 1
      }
      if (pattern[index + 1] === '?') index++
    }
    previousWasGroup = character === ')'
  }
  return true
}

function matchesToolMatcher(matcher: string | undefined, toolName: string | undefined): boolean {
  if (!matcher || matcher === '*') return true
  if (!toolName) return false
  if (EXACT_MATCHER.test(matcher)) return matcher.split('|').includes(toolName)
  return toolName.length <= MAX_TOOL_NAME_LENGTH && new RegExp(matcher).test(toolName)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeGateReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, HOOK_GATE_MAX_REASON_LENGTH)
  return normalized || undefined
}

function parseGateDecision(stdout: string): { blocked: boolean; reason?: string; error?: string } {
  if (new TextEncoder().encode(stdout).byteLength > HOOK_GATE_MAX_STDOUT_BYTES) {
    return { blocked: false, error: 'gate-stdout-too-large' }
  }
  const trimmed = stdout.trim()
  if (!trimmed.startsWith('{')) return { blocked: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { blocked: false, error: 'gate-invalid-json' }
  }
  if (!isRecord(parsed)) return { blocked: false, error: 'gate-invalid-decision' }
  if (parsed.decision !== 'block') return { blocked: false }
  if (Object.keys(parsed).some((key) => key !== 'decision' && key !== 'reason')) {
    return { blocked: false, error: 'gate-unknown-decision-field' }
  }
  if (parsed.reason !== undefined && typeof parsed.reason !== 'string') {
    return { blocked: false, error: 'gate-invalid-reason' }
  }
  return { blocked: true, ...(normalizeGateReason(parsed.reason) ? { reason: normalizeGateReason(parsed.reason) } : {}) }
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

  const mode = raw.mode ?? 'notify'
  if (mode !== 'notify' && mode !== 'gate') {
    throw new SessionHookError('invalid-hook', 'mode', 'mode must be notify or gate')
  }
  if (mode === 'gate' && event !== 'tool.before') {
    throw new SessionHookError('invalid-hook', 'mode', 'gate mode is only available for tool.before')
  }
  const execution = raw.execution === undefined ? 'shell' : raw.execution
  if (execution !== 'shell' && execution !== 'process') {
    throw new SessionHookError('invalid-hook', 'execution', 'execution must be shell or process')
  }

  const command = raw.command
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new SessionHookError('invalid-hook', 'command', 'command must be a non-empty string')
  }
  if (command.length > HOOK_MAX_COMMAND_LENGTH || /[\u0000\r\n]/.test(command)) {
    throw new SessionHookError('invalid-hook', 'command', 'command must not contain line breaks')
  }

  let args: string[] = []
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.length > HOOK_MAX_ARGUMENTS ||
      Array.from(raw.args).some((item) => typeof item !== 'string' || item.length > HOOK_MAX_ARGUMENT_LENGTH)) {
      throw new SessionHookError('invalid-hook', 'args', 'args must be an array of strings')
    }
    args = raw.args as string[]
  }
  if (args.some((item) => /[\u0000\r\n]/.test(item))) {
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
    if (typeof raw.label !== 'string' || raw.label.length > 160) {
      throw new SessionHookError('invalid-hook', 'label', 'label must be a string')
    }
    label = raw.label
  }

  let toolNames: string[] | undefined
  const supportsToolFilter = SESSION_HOOK_EVENT_VARIABLES[event as SessionHookEvent].includes('toolName')
  if (raw.toolNames !== undefined) {
    if (!Array.isArray(raw.toolNames) || raw.toolNames.length > 32 ||
        raw.toolNames.some((name) => typeof name !== 'string' || name.length > MAX_TOOL_NAME_LENGTH || !/^[A-Za-z0-9_.:-]+$/.test(name)) ||
        (raw.toolNames.length > 0 && !supportsToolFilter)) {
      throw new SessionHookError('invalid-hook', 'toolNames', 'toolNames must contain valid tool names for a tool event')
    }
    if (raw.toolNames.length) toolNames = [...new Set<string>(raw.toolNames)].sort()
  }
  const matcher = raw.matcher
  if (matcher !== undefined) {
    if (typeof matcher !== 'string' || matcher.length > HOOK_MATCHER_MAX_LENGTH || /[\u0000\r\n]/.test(matcher) ||
        (matcher.length > 0 && !supportsToolFilter)) {
      throw new SessionHookError('invalid-matcher', 'matcher', 'matcher must be a valid expression for a tool event')
    }
    if (matcher && matcher !== '*' && !EXACT_MATCHER.test(matcher)) {
      try {
        new RegExp(matcher)
      } catch {
        throw new SessionHookError('invalid-matcher', 'matcher', 'matcher is not a valid regular expression')
      }
      if (!isBoundedMatcher(matcher)) {
        throw new SessionHookError('unsafe-matcher', 'matcher', 'matcher uses unsupported regular expression constructs')
      }
    }
  }
  const workspaceDir = raw.workspaceDir
  if (workspaceDir !== undefined && (!isTrustableDirectory(workspaceDir) || workspaceDir.length > 4096 || /[\u0000\r\n]/.test(workspaceDir))) {
    throw new SessionHookError('invalid-hook', 'workspaceDir', 'workspaceDir must be an absolute path')
  }

  if (raw.pluginId !== undefined && (typeof raw.pluginId !== 'string' || raw.pluginId.length === 0 || raw.pluginId.length > 160)) {
    throw new SessionHookError('invalid-hook', 'pluginId', 'invalid plugin owner')
  }
  const definition: SessionHookDefinition = {
    id,
    ...(typeof raw.pluginId === 'string' ? { pluginId: raw.pluginId } : {}),
    event: event as SessionHookEvent,
    mode,
    ...(execution === 'process' ? { execution } : {}),
    ...(label !== undefined ? { label } : {}),
    command,
    args,
    variables,
    ...(toolNames ? { toolNames } : {}),
    ...(matcher ? { matcher } : {}),
    ...(typeof workspaceDir === 'string' ? { workspaceDir } : {}),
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

function buildHookInput(hook: SessionHookDefinition, context: SessionHookContext): string {
  const values = Object.fromEntries(
    hook.variables.map((variable) => [variable, variableValue(variable, hook, context)]),
  )
  return JSON.stringify(values) + '\n'
}

function resolveHookTokens(hook: SessionHookDefinition, context: SessionHookContext): [string, ...string[]] {
  const declared = new Set<string>(hook.variables)
  const substitute = (token: string): string =>
    token.replace(VARIABLE_REFERENCE, (_match, name: string) => {
      if (!declared.has(name)) {
        throw new SessionHookError('unknown-variable', 'command', `variable "${name}" is not declared for this hook`)
      }
      return variableValue(name as SessionHookVariable, hook, context)
    })
  return [substitute(hook.command), ...hook.args.map(substitute)]
}

/** 把钩子定义 + 上下文渲染成一条可交给已批准入口执行的命令字符串 */
export function buildHookCommand(hook: SessionHookDefinition, context: SessionHookContext, shell: HookShellType): string {
  return resolveHookTokens(hook, context).map((token) => quoteHookToken(token, shell)).join(' ')
}

export interface HookExecutionRequest {
  hookId: string
  event: SessionHookEvent
  command: string
  argv?: string[]
  stdin: string
  cwd: string
  timeoutMs: number
  signal: AbortSignal
}

export interface HookExecutor {
  /** 走宿主已批准的入口执行；signal.aborted 时必须尽快终止子进程 */
  run(request: HookExecutionRequest): Promise<{ exitCode: number; stdout?: string; stderr?: string }>
}

export interface SessionHookRuntimeOptions {
  executor: HookExecutor
  isWorkspaceTrusted: (workingDir: string) => boolean
  isHookAvailable?: (hook: SessionHookDefinition) => boolean
  now?: () => number
  /** 审计记录上限（超出丢弃最旧的） */
  maxAuditRecords?: number
}

const DEFAULT_MAX_AUDIT_RECORDS = 500

interface InFlight {
  pending: SessionHookPending
  workingDir: string
  abort: () => void
}

let invocationSequence = 0
const runtimeInstanceId = Math.random().toString(36).slice(2, 10)

function nextInvocationId(hookId: string): string {
  invocationSequence += 1
  return `${hookId}#${runtimeInstanceId}#${invocationSequence}`
}

export function hasSameSessionHookEntryPoint(previous: SessionHookDefinition, next: SessionHookDefinition): boolean {
  return previous.pluginId === next.pluginId && previous.event === next.event &&
    (previous.mode ?? 'notify') === (next.mode ?? 'notify') &&
    (previous.execution ?? 'shell') === (next.execution ?? 'shell') &&
    previous.command === next.command &&
    previous.args.join('\u0000') === next.args.join('\u0000') &&
    previous.variables.join(',') === next.variables.join(',') &&
    (previous.toolNames ?? []).join(',') === (next.toolNames ?? []).join(',') &&
    (previous.matcher ?? '*') === (next.matcher ?? '*') &&
    previous.workspaceDir === next.workspaceDir && previous.timeoutMs === next.timeoutMs
}

export class SessionHookRuntime {
  private readonly executor: HookExecutor
  private readonly isWorkspaceTrusted: (workingDir: string) => boolean
  private readonly isHookAvailable: (hook: SessionHookDefinition) => boolean
  private readonly now: () => number
  private readonly maxAuditRecords: number
  private hooks = new Map<string, SessionHookDefinition>()
  private readonly inFlight = new Map<string, InFlight>()
  private readonly audit: SessionHookAuditRecord[] = []
  private readonly listeners = new Set<(records: SessionHookAuditRecord[]) => void>()

  constructor(options: SessionHookRuntimeOptions) {
    this.executor = options.executor
    this.isWorkspaceTrusted = options.isWorkspaceTrusted
    this.isHookAvailable = options.isHookAvailable ?? (() => true)
    this.now = options.now ?? Date.now
    this.maxAuditRecords = options.maxAuditRecords ?? DEFAULT_MAX_AUDIT_RECORDS
  }

  list(): SessionHookDefinition[] {
    return [...this.hooks.values()]
  }

  listAvailable(): SessionHookDefinition[] {
    return this.list().filter(this.isHookAvailable)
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
    if (previous && !hasSameSessionHookEntryPoint(previous, next)) {
      next.consentedAt = undefined
      next.enabled = false
    }
    this.hooks.set(next.id, next)
    if (!next.enabled || next.consentedAt === undefined) this.cancelPendingFor(next.id)
    return next
  }

  /** Installs a validated snapshot from the authority that recorded consent. */
  replaceSnapshot(hooks: readonly SessionHookDefinition[]): void {
    const previous = this.hooks
    this.hooks = new Map(hooks.map((hook) => [hook.id, hook]))
    for (const entry of this.inFlight.values()) {
      const id = entry.pending.hookId
      const before = previous.get(id)
      const after = this.hooks.get(id)
      if (!before || !after?.enabled || after.consentedAt === undefined ||
          before.consentedAt !== after.consentedAt || !hasSameSessionHookEntryPoint(before, after)) {
        entry.abort()
      }
    }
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
    if (!this.isWorkspaceTrusted(hook.workspaceDir ?? options.workingDir)) return { ok: false, reason: 'workspace-untrusted' }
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

  cancelUntrusted(): void {
    for (const entry of this.inFlight.values()) {
      if (!this.isWorkspaceTrusted(entry.workingDir)) entry.abort()
    }
  }

  private cancelPendingFor(hookId: string): void {
    for (const entry of [...this.inFlight.values()]) {
      if (entry.pending.hookId === hookId) entry.abort()
    }
  }

  private record(entry: SessionHookAuditRecord, sink?: SessionHookAuditRecord[]): SessionHookAuditRecord {
    const withSource = entry.pluginId === undefined && this.hooks.get(entry.hookId)?.pluginId
      ? { ...entry, pluginId: this.hooks.get(entry.hookId)?.pluginId }
      : entry
    this.audit.push(withSource)
    if (this.audit.length > this.maxAuditRecords) this.audit.splice(0, this.audit.length - this.maxAuditRecords)
    sink?.push(withSource)
    for (const listener of this.listeners) {
      try { listener([withSource]) } catch { /* 日志订阅者不影响钩子收尾。 */ }
    }
    return withSource
  }

  /**
   * 触发一个具名事件。返回本次产生的全部审计记录（每个被触发的钩子一条 started + 一条终态）。
   * 未同意 / 未受信 / 已停用的钩子不会执行任何东西。
   */
  async emit(event: SessionHookEvent, context: SessionHookContext, shell: HookShellType = 'sh', signal?: AbortSignal): Promise<SessionHookAuditRecord[]> {
    if (signal?.aborted || !isTrustableDirectory(context.workingDir)) return []
    const matching = this.listAvailable().filter((hook) => hook.event === event && hook.mode !== 'gate' &&
      (!hook.toolNames?.length || (context.toolName !== undefined && hook.toolNames.includes(context.toolName))) &&
      (!hook.workspaceDir || normalizeTrustedDirectory(hook.workspaceDir) === normalizeTrustedDirectory(context.workingDir)))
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
          ...context,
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
          ...context,
        }, records)
        continue
      }
      if (!matchesToolMatcher(hook.matcher, context.toolName)) continue
      runs.push(this.invoke(hook, context, shell, records, signal).then(() => undefined))
    }
    await Promise.all(runs)
    return records
  }

  /**
   * An opted-in tool gate can only deny a tool, and only after the definition
   * is enabled and consented. Notify hooks use emit() after tool permission checks.
   */
  async emitBeforeTool(
    context: SessionHookContext,
    shell: HookShellType = 'sh',
    signal?: AbortSignal,
  ): Promise<SessionHookGateResult> {
    const result: SessionHookGateResult = { blocked: false, cancelled: signal?.aborted === true, records: [] }
    if (result.cancelled || !isTrustableDirectory(context.workingDir) || !context.toolName) return result
    const { toolName } = context
    const matching = this.listAvailable().filter((hook) => hook.event === 'tool.before' && hook.mode === 'gate' &&
      (!hook.toolNames?.length || hook.toolNames.includes(toolName)) &&
      (!hook.workspaceDir || normalizeTrustedDirectory(hook.workspaceDir) === normalizeTrustedDirectory(context.workingDir)))
    const gates: Array<Promise<{ blocked: boolean; reason?: string }>> = []
    for (const hook of matching) {
      if (!hook.enabled) continue
      if (hook.consentedAt === undefined) {
        this.record({
          invocationId: nextInvocationId(hook.id), hookId: hook.id, event: hook.event, status: 'blocked',
          startedAt: this.now(), endedAt: this.now(), error: 'consent-required', ...context,
        }, result.records)
        continue
      }
      if (!this.isWorkspaceTrusted(context.workingDir)) {
        this.record({
          invocationId: nextInvocationId(hook.id), hookId: hook.id, event: hook.event, status: 'blocked',
          startedAt: this.now(), endedAt: this.now(), error: 'workspace-untrusted', ...context,
        }, result.records)
        continue
      }
      if (!matchesToolMatcher(hook.matcher, context.toolName)) continue
      gates.push(this.invoke(hook, context, shell, result.records, signal, true).then((outcome) => ({
        blocked: outcome.blocked === true,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      })))
    }
    const decisions = await Promise.all(gates)
    if (signal?.aborted) return { ...result, cancelled: true }
    const blocked = decisions.find((decision) => decision.blocked)
    return blocked ? { ...result, blocked: true, reason: blocked.reason } : result
  }

  private async invoke(
    hook: SessionHookDefinition,
    context: SessionHookContext,
    shell: HookShellType,
    sink: SessionHookAuditRecord[],
    signal?: AbortSignal,
    gateDecision = false,
  ): Promise<{ record: SessionHookAuditRecord; blocked?: boolean; reason?: string }> {
    const invocationId = nextInvocationId(hook.id)
    const startedAt = this.now()
    const controller = new AbortController()
    const inFlight: InFlight = {
      pending: { invocationId, hookId: hook.id, event: hook.event, startedAt },
      workingDir: context.workingDir,
      abort: () => controller.abort(),
    }
    this.inFlight.set(invocationId, inFlight)
    this.record({
      invocationId,
      hookId: hook.id,
      event: hook.event,
      status: 'started',
      startedAt,
      ...context,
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
        ...context,
        ...extra,
      }, sink)
    }

    let execution: Pick<HookExecutionRequest, 'command' | 'argv'>
    let stdin: string
    try {
      if (hook.execution === 'process') {
        const [command, ...argv] = resolveHookTokens(hook, context)
        execution = { command, argv }
      } else {
        execution = { command: buildHookCommand(hook, context, shell) }
      }
      stdin = buildHookInput(hook, context)
    } catch (error) {
      return { record: finish('error', { error: (error as Error).message }) }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const abortRequest = () => controller.abort()
    signal?.addEventListener('abort', abortRequest, { once: true })
    let rejectAbort: () => void = () => undefined
    const interruption = new Promise<never>((_resolve, reject) => {
      rejectAbort = () => reject(new Error('aborted'))
      controller.signal.addEventListener('abort', rejectAbort, { once: true })
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, hook.timeoutMs)
    })
    if (signal?.aborted || controller.signal.aborted) {
      abortRequest()
      rejectAbort()
    }

    try {
      const result = await Promise.race([
        this.executor.run({
          hookId: hook.id,
          event: hook.event,
          ...execution,
          stdin,
          cwd: context.workingDir,
          timeoutMs: hook.timeoutMs,
          signal: controller.signal,
        }),
        interruption,
      ])
      if (controller.signal.aborted) return { record: finish('cancelled', { error: 'aborted' }) }
      if (gateDecision && result.exitCode === 2) {
        const reason = normalizeGateReason(result.stderr) || 'Hook requested blocking the tool.'
        return { record: finish('blocked', { exitCode: result.exitCode, error: reason }), blocked: true, reason }
      }
      if (gateDecision && result.exitCode === 0) {
        const decision = parseGateDecision(result.stdout ?? '')
        if (decision.error) return { record: finish('error', { exitCode: 0, error: decision.error }) }
        if (decision.blocked) {
          const reason = decision.reason || 'Hook requested blocking the tool.'
          return { record: finish('blocked', { exitCode: 0, error: reason }), blocked: true, reason }
        }
      }
      return result.exitCode === 0
        ? { record: finish('finished', { exitCode: result.exitCode }) }
        : { record: finish('error', { exitCode: result.exitCode }) }
    } catch (error) {
      if (timedOut) return { record: finish('timeout', { error: `hook exceeded ${hook.timeoutMs}ms` }) }
      if (controller.signal.aborted) return { record: finish('cancelled', { error: (error as Error).message }) }
      return { record: finish('error', { error: (error as Error).message }) }
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', abortRequest)
      controller.signal.removeEventListener('abort', rejectAbort)
    }
  }
}
