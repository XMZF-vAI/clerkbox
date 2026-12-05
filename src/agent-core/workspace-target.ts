/**
 * 工作区目标的纯逻辑层：模型、序列化、路径翻译、编码、能力矩阵、链接状态机、授权与主机身份。
 *
 * 全部是纯函数 / 纯数据，零 Electron 依赖，tests/workspace-target.test.ts 直接单测。
 * 宿主的执行面（electron/workspace-backends.ts）只负责按这里的判定去 spawn，
 * 判定本身不许在执行面里再写一份——两处判定必然漂移。
 */
import type {
  SshWorkspaceTarget,
  WorkspaceCapability,
  WorkspaceLinkEvent,
  WorkspaceLinkState,
  WorkspaceTarget,
  WorkspaceTargetErrorCode,
  WorkspaceTargetKind,
  WslWorkspaceTarget,
} from '../types/workspace-target'

export const LOCAL_TARGET_ID = 'local'

/** 目标错误：code 是稳定契约（UI/API 按 code 出文案，不解析 message）。 */
export class WorkspaceTargetError extends Error {
  readonly code: WorkspaceTargetErrorCode

  constructor(code: WorkspaceTargetErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'WorkspaceTargetError'
    this.code = code
  }
}

export function isWorkspaceTargetError(error: unknown, code?: WorkspaceTargetErrorCode): error is WorkspaceTargetError {
  return error instanceof WorkspaceTargetError && (!code || error.code === code)
}

// ── 身份 ──

/** FNV-1a：只用于把根路径折进目标 id，够稳定且无外部依赖。 */
function fnv1a(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function requireNonEmpty(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new WorkspaceTargetError('workspace-target-invalid', `${what} is required`)
  if (/[\u0000-\u001f]/.test(value)) throw new WorkspaceTargetError('workspace-target-invalid', `${what} contains control characters`)
  return value.trim()
}

/** 连接身份：同一台机器同一个根目录恒得同一个 id；不同连接身份永不相同。 */
function connectionIdentity(kind: WorkspaceTargetKind, parts: string[]): string {
  return `${kind}:${parts.map((p) => p.toLowerCase()).join('|')}`
}

/**
 * 目标 id = 连接身份 + 根路径指纹。
 * 「两个相同路径的不同目标」因此天然是两个 id：状态缓存按 id + 路径做键即可完全隔离。
 */
export function makeTargetId(kind: WorkspaceTargetKind, connection: string, rootPath: string): string {
  const identity = connectionIdentity(kind, [connection])
  if (kind === 'local') return LOCAL_TARGET_ID
  return `${identity}#${fnv1a(rootPath)}`
}

export function createLocalTarget(rootPath: string): WorkspaceTarget {
  const root = requireNonEmpty(rootPath, 'rootPath')
  return { id: LOCAL_TARGET_ID, kind: 'local', label: 'Local', rootPath: root, authorized: true }
}

export function createWslTarget(input: { distro: string; rootPath: string; label?: string; authorized?: boolean }): WslWorkspaceTarget {
  const distro = requireNonEmpty(input.distro, 'distro')
  const rootPath = requireNonEmpty(input.rootPath, 'rootPath')
  if (!isPosixAbsolutePath(rootPath)) {
    throw new WorkspaceTargetError('workspace-target-path-invalid', 'WSL root path must be a POSIX absolute path')
  }
  return {
    id: makeTargetId('wsl', distro, rootPath),
    kind: 'wsl',
    label: input.label?.trim() || `WSL · ${distro}`,
    rootPath,
    authorized: input.authorized === true,
    distro,
  }
}

const HOST_KEY_FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{16,}={0,2}$/

export function isHostKeyFingerprint(value: unknown): value is string {
  return typeof value === 'string' && HOST_KEY_FINGERPRINT.test(value.trim())
}

export function createSshTarget(input: {
  host: string
  user?: string
  port?: number
  rootPath: string
  label?: string
  hostKeyFingerprint?: string
  authorized?: boolean
}): SshWorkspaceTarget {
  const host = requireNonEmpty(input.host, 'host')
  if (/[\s@]/.test(host)) throw new WorkspaceTargetError('workspace-target-invalid', 'host must not contain whitespace or @')
  const user = input.user ? requireNonEmpty(input.user, 'user') : undefined
  if (user && /[\s@]/.test(user)) throw new WorkspaceTargetError('workspace-target-invalid', 'user must not contain whitespace or @')
  const port = input.port === undefined ? undefined : Number(input.port)
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new WorkspaceTargetError('workspace-target-invalid', 'port must be an integer between 1 and 65535')
  }
  const rootPath = requireNonEmpty(input.rootPath, 'rootPath')
  if (!isPosixAbsolutePath(rootPath)) {
    throw new WorkspaceTargetError('workspace-target-path-invalid', 'SSH root path must be a POSIX absolute path')
  }
  const fingerprint = input.hostKeyFingerprint?.trim()
  if (fingerprint !== undefined && !isHostKeyFingerprint(fingerprint)) {
    throw new WorkspaceTargetError('workspace-target-invalid', 'hostKeyFingerprint must look like SHA256:<base64>')
  }
  const connection = `${user ? `${user}@` : ''}${host}${port ? `:${port}` : ''}`
  return {
    id: makeTargetId('ssh', connection, rootPath),
    kind: 'ssh',
    label: input.label?.trim() || `SSH · ${connection}`,
    rootPath,
    authorized: input.authorized === true,
    host,
    user,
    port,
    hostKeyFingerprint: fingerprint,
  }
}

export function isLocalTarget(target: WorkspaceTarget): boolean {
  return target.kind === 'local'
}

/** 目标环境的路径命名空间：Linux 目标恒为 POSIX，本机跟随宿主。 */
export function isPosixNamespace(target: WorkspaceTarget): boolean {
  return target.kind !== 'local'
}

// ── 序列化 ──

/** 任何看起来像凭据的字段都必须被拒绝：目标定义里永远不该出现密钥材料。 */
const CREDENTIAL_KEYS = [
  'password', 'passwd', 'passphrase', 'privatekey', 'private_key', 'identityfile', 'identity_file',
  'secret', 'token', 'apikey', 'api_key', 'credential', 'credentials', 'key', 'auth',
]

export function assertNoCredentialFields(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (CREDENTIAL_KEYS.includes(key.toLowerCase())) {
      throw new WorkspaceTargetError('workspace-target-credentials-rejected', `credential field '${key}' is not allowed in a workspace target`)
    }
  }
}

/** 落库/过 IPC 的唯一编码：纯 JSON，字段白名单，不含凭据。 */
export function serializeWorkspaceTarget(target: WorkspaceTarget): string {
  const base = {
    id: target.id,
    kind: target.kind,
    label: target.label,
    rootPath: target.rootPath,
    authorized: target.authorized,
    ...(target.authorizedAt === undefined ? {} : { authorizedAt: target.authorizedAt }),
  }
  const extra =
    target.kind === 'wsl'
      ? { distro: target.distro }
      : target.kind === 'ssh'
        ? { host: target.host, user: target.user, port: target.port, hostKeyFingerprint: target.hostKeyFingerprint }
        : {}
  return JSON.stringify({ ...base, ...extra })
}

/**
 * 解析并重建目标。id 一律按连接身份 + 根路径重算——落库的 id 只用于比对，
 * 采信它等于让一份被改过的 JSON 冒充另一个目标。
 */
export function parseWorkspaceTarget(raw: unknown): WorkspaceTarget {
  const value = typeof raw === 'string' ? safeJson(raw) : raw
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkspaceTargetError('workspace-target-invalid', 'workspace target must be an object')
  }
  assertNoCredentialFields(value)
  const row = value as Record<string, unknown>
  const kind = row.kind
  const rootPath = requireNonEmpty(row.rootPath, 'rootPath')
  const authorized = row.authorized === true
  const authorizedAt = typeof row.authorizedAt === 'number' && Number.isFinite(row.authorizedAt) ? row.authorizedAt : undefined
  const label = typeof row.label === 'string' ? row.label : undefined

  let target: WorkspaceTarget
  if (kind === 'local') {
    target = createLocalTarget(rootPath)
  } else if (kind === 'wsl') {
    target = createWslTarget({ distro: String(row.distro ?? ''), rootPath, label, authorized })
  } else if (kind === 'ssh') {
    target = createSshTarget({
      host: String(row.host ?? ''),
      user: typeof row.user === 'string' ? row.user : undefined,
      port: typeof row.port === 'number' ? row.port : undefined,
      rootPath,
      label,
      hostKeyFingerprint: typeof row.hostKeyFingerprint === 'string' ? row.hostKeyFingerprint : undefined,
      authorized,
    })
  } else {
    throw new WorkspaceTargetError('workspace-target-invalid', `unknown workspace target kind '${String(kind)}'`)
  }
  return authorizedAt === undefined ? target : { ...target, authorizedAt }
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new WorkspaceTargetError('workspace-target-invalid', 'workspace target is not valid JSON')
  }
}

// ── 路径翻译（Windows ↔ Linux） ──

export function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value)
}

export function isWindowsUncPath(value: string): boolean {
  return /^\\\\[^\\/]+/.test(value)
}

export function isPosixAbsolutePath(value: string): boolean {
  return value.startsWith('/') && !value.startsWith('//')
}

/** Windows 盘符路径 → WSL 挂载点（`C:\a b\中文` → `/mnt/c/a b/中文`）。 */
export function translateWindowsPathToWsl(value: string): string {
  if (isWindowsUncPath(value)) {
    throw new WorkspaceTargetError('workspace-target-path-invalid', 'UNC paths are not addressable inside a WSL distro')
  }
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(value)
  if (!match) throw new WorkspaceTargetError('workspace-target-path-invalid', 'not a Windows drive path')
  const drive = match[1].toLowerCase()
  const rest = match[2].split(/[\\/]+/).filter((segment) => segment && segment !== '.')
  return normalizePosixPath(`/mnt/${drive}/${rest.join('/')}`)
}

/** WSL 挂载点 → Windows 盘符路径（`/mnt/c/a` → `C:\a`），供界面回显。 */
export function translateWslPathToWindows(value: string): string {
  const match = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(normalizePosixPath(value))
  if (!match) throw new WorkspaceTargetError('workspace-target-path-invalid', 'not a WSL drive mount path')
  const rest = (match[2] ?? '').split('/').filter(Boolean)
  return rest.length ? `${match[1].toUpperCase()}:\\${rest.join('\\')}` : `${match[1].toUpperCase()}:\\`
}

/** 纯字符串的 POSIX 规范化（不解析符号链接、不做 IO）。 */
export function normalizePosixPath(value: string): string {
  const segments: string[] = []
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (segments.length) segments.pop()
      continue
    }
    segments.push(segment)
  }
  return `/${segments.join('/')}`
}

/**
 * 把工具入参解析成**目标环境自己命名空间**下的绝对路径。
 *
 * 关键点：Windows 风格的绝对路径在 SSH 目标上没有意义，必须显式报错，
 * 而不是被当成相对路径悄悄落到别处。
 */
export function resolveTargetPath(target: WorkspaceTarget, input: unknown): string {
  const requested = String(input ?? '')
  if (!requested) throw new WorkspaceTargetError('workspace-target-path-invalid', 'path is required')
  if (/[\u0000]/.test(requested)) throw new WorkspaceTargetError('workspace-target-path-invalid', 'path contains NUL')

  if (target.kind === 'local') {
    if (isWindowsDrivePath(requested) || isWindowsUncPath(requested) || requested.startsWith('/')) return requested
    const separator = target.rootPath.includes('\\') ? '\\' : '/'
    return `${target.rootPath.replace(/[\\/]+$/, '')}${separator}${requested}`
  }

  if (isWindowsDrivePath(requested)) {
    if (target.kind !== 'wsl') {
      throw new WorkspaceTargetError('workspace-target-path-invalid', 'a Windows drive path has no meaning on an SSH target')
    }
    return translateWindowsPathToWsl(requested)
  }
  if (isWindowsUncPath(requested)) {
    throw new WorkspaceTargetError('workspace-target-path-invalid', 'UNC paths are not addressable on a remote target')
  }
  if (requested.startsWith('/')) return normalizePosixPath(requested)
  return normalizePosixPath(`${target.rootPath}/${requested.replace(/\\/g, '/')}`)
}

/** 目标根目录内的归属判定（审批预览与回滚都以它为准）。 */
export function isPathInsideTargetRoot(target: WorkspaceTarget, candidate: string): boolean {
  const root = target.kind === 'local' ? target.rootPath.replace(/\\/g, '/').replace(/\/+$/, '') : normalizePosixPath(target.rootPath)
  const value = target.kind === 'local' ? candidate.replace(/\\/g, '/').replace(/\/+$/, '') : normalizePosixPath(candidate)
  const caseInsensitive = target.kind === 'local' && /^[A-Za-z]:\//.test(root)
  const a = caseInsensitive ? value.toLowerCase() : value
  const b = caseInsensitive ? root.toLowerCase() : root
  return a === b || a.startsWith(`${b}/`)
}

/**
 * 状态缓存键：目标 id + 路径。
 * 只按路径做键会让两个「同路径不同目标」互相读到对方的快照——那是静默的数据串台。
 */
export function targetStateKey(target: WorkspaceTarget, path: string): string {
  return `${target.id}\u0000${path}`
}

// ── 编码与换行 ──

export type LineEnding = 'lf' | 'crlf'

/** 新建文件时该用的换行：Linux 目标恒为 LF；本机跟随宿主平台。 */
export function lineEndingForTarget(target: WorkspaceTarget, hostPlatform: string): LineEnding {
  return target.kind === 'local' && hostPlatform === 'win32' ? 'crlf' : 'lf'
}

export function detectLineEnding(text: string): LineEnding | 'mixed' | 'none' {
  const crlf = (text.match(/\r\n/g) || []).length
  const lf = (text.replace(/\r\n/g, '').match(/\n/g) || []).length
  if (crlf && lf) return 'mixed'
  if (crlf) return 'crlf'
  if (lf) return 'lf'
  return 'none'
}

export function applyLineEnding(text: string, ending: LineEnding): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  return ending === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized
}

/**
 * 写入前的文本整形：内容恒为 UTF-8；换行只在**新建**（existing 为 null）时按目标默认取，
 * 已有文件保留它自己的换行——把一个 CRLF 的远端文件改写成 LF 是静默的全文件 diff。
 */
export function prepareTextForTarget(
  text: string,
  target: WorkspaceTarget,
  hostPlatform: string,
  existing: string | null = null,
): string {
  if (existing !== null) {
    const detected = detectLineEnding(existing)
    if (detected === 'crlf' || detected === 'lf') return applyLineEnding(text, detected)
  }
  return applyLineEnding(text, lineEndingForTarget(target, hostPlatform))
}

/**
 * 读回文本。远端目标一律**严格** UTF-8：GBK 兜底会把 Linux 上的 UTF-8 中文读成乱码，
 * 而「乱码后照常写回」正是最难查的一类损坏。本机目标保留既有的宽松解码。
 */
export function decodeTargetText(bytes: Uint8Array, target: WorkspaceTarget): string {
  if (target.kind === 'local') return Buffer.from(bytes).toString('utf8')
  return decodeStrictUtf8(bytes)
}

/** 远端目标的唯一解码方式：严格 UTF-8，非法字节显式失败。 */
export function decodeStrictUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new WorkspaceTargetError('workspace-target-encoding-unsupported', 'target output is not valid UTF-8')
  }
}

export function encodeTargetText(text: string): Uint8Array {
  return Buffer.from(text, 'utf8')
}

// ── 能力矩阵 ──

/** 第二阶段能力：按目标能力上线；不支持就如实回报，绝不伪造或降级到本机。 */
export const PHASE2_CAPABILITIES: readonly WorkspaceCapability[] = ['files.preview', 'rewind.snapshot', 'worktree.managed']

export const ALL_CAPABILITIES: readonly WorkspaceCapability[] = [
  'files.read', 'files.write', 'files.preview',
  'shell.exec', 'terminal',
  'git.read', 'git.write',
  'rewind.snapshot', 'worktree.managed',
]

/**
 * 能力矩阵。第一阶段（文件 / shell / 终端 / Git）三种目标全部具备；
 * 第二阶段（远端文件预览、撤回快照、受管 worktree）目前只有本机目标上线。
 */
export function targetCapabilities(target: WorkspaceTarget): Record<WorkspaceCapability, boolean> {
  const remote = target.kind !== 'local'
  return {
    'files.read': true,
    'files.write': true,
    'files.preview': !remote,
    'shell.exec': true,
    terminal: true,
    'git.read': true,
    'git.write': true,
    'rewind.snapshot': !remote,
    'worktree.managed': !remote,
  }
}

export function isCapabilitySupported(target: WorkspaceTarget, capability: WorkspaceCapability): boolean {
  return targetCapabilities(target)[capability] === true
}

export function unsupportedCapabilities(target: WorkspaceTarget): WorkspaceCapability[] {
  const matrix = targetCapabilities(target)
  return ALL_CAPABILITIES.filter((capability) => !matrix[capability])
}

export function assertCapability(target: WorkspaceTarget, capability: WorkspaceCapability): void {
  if (!isCapabilitySupported(target, capability)) {
    throw new WorkspaceTargetError(
      'workspace-target-capability-unsupported',
      `${capability} is not supported on ${target.kind} targets`,
    )
  }
}

// ── 授权 ──

export function authorizeTarget(target: WorkspaceTarget, at = Date.now()): WorkspaceTarget {
  return { ...target, authorized: true, authorizedAt: at }
}

export function revokeTarget(target: WorkspaceTarget): WorkspaceTarget {
  const { authorizedAt: _dropped, ...rest } = target
  return { ...rest, authorized: false }
}

/** 未经显式授权的目标一律不可用——配对授权与目标授权是两道彼此独立的门。 */
export function assertAuthorized(target: WorkspaceTarget): void {
  if (!target.authorized) {
    throw new WorkspaceTargetError('workspace-target-unauthorized', `workspace target '${target.id}' is not authorized`)
  }
}

// ── 主机身份 ──

export type HostKeyVerdict =
  | { ok: true; fingerprint: string }
  | { ok: false; reason: 'unpinned'; presented: string }
  | { ok: false; reason: 'changed'; presented: string; expected: string }

/**
 * 主机密钥校验。
 * - 非 SSH 目标没有主机密钥概念，直接通过；
 * - 未钉住指纹：拒绝（TOFU 必须由用户显式授权并钉住，不做静默信任）；
 * - 指纹不一致：主机身份变更，拒绝且不重试。
 */
export function verifyHostKey(target: WorkspaceTarget, presentedFingerprint: string): HostKeyVerdict {
  const presented = String(presentedFingerprint ?? '').trim()
  if (target.kind !== 'ssh') return { ok: true, fingerprint: presented }
  const expected = target.hostKeyFingerprint?.trim()
  if (!expected) return { ok: false, reason: 'unpinned', presented }
  if (!presented || presented !== expected) return { ok: false, reason: 'changed', presented, expected }
  return { ok: true, fingerprint: expected }
}

/** 钉住指纹只对已授权目标开放；否则等于用一次连接替用户做了信任决定。 */
export function pinHostKey(target: WorkspaceTarget, fingerprint: string): WorkspaceTarget {
  if (target.kind !== 'ssh') return target
  assertAuthorized(target)
  const trimmed = String(fingerprint ?? '').trim()
  if (!isHostKeyFingerprint(trimmed)) {
    throw new WorkspaceTargetError('workspace-target-invalid', 'hostKeyFingerprint must look like SHA256:<base64>')
  }
  return { ...target, hostKeyFingerprint: trimmed }
}

// ── 链接状态机 ──

const LINK_TRANSITIONS: Record<WorkspaceLinkState, Partial<Record<WorkspaceLinkEvent, WorkspaceLinkState>>> = {
  idle: { connect: 'connecting', abort: 'disconnected' },
  connecting: { connected: 'connected', failed: 'disconnected', 'host-key-changed': 'host-identity-changed', abort: 'disconnected', disconnect: 'disconnected' },
  connected: { disconnect: 'disconnected', 'host-key-changed': 'host-identity-changed', abort: 'disconnected', reconnect: 'connecting' },
  disconnected: { reconnect: 'connecting', connect: 'connecting' },
  // 主机身份变更后不允许直接重连：必须由用户显式重新授权并重新钉住指纹。
  'host-identity-changed': {},
}

/**
 * 状态迁移。非法迁移抛错而不是「保持原状」——
 * 静默保持原状会让调用方以为状态变了，从而在本机错误重试。
 */
export function nextLinkState(state: WorkspaceLinkState, event: WorkspaceLinkEvent): WorkspaceLinkState {
  const next = LINK_TRANSITIONS[state]?.[event]
  if (!next) {
    if (state === 'host-identity-changed') {
      throw new WorkspaceTargetError(
        'workspace-target-host-identity-changed',
        'host identity changed: explicit re-authorization is required before reconnecting',
      )
    }
    throw new WorkspaceTargetError('workspace-target-invalid', `cannot apply '${event}' while '${state}'`)
  }
  return next
}

/** 只有 connected 且已授权的目标可以执行；断连/身份变更一律显式失败，绝不回落到本机。 */
export function assertTargetUsable(target: WorkspaceTarget, state: WorkspaceLinkState): void {
  assertAuthorized(target)
  if (state === 'connected') return
  if (state === 'host-identity-changed') {
    throw new WorkspaceTargetError('workspace-target-host-identity-changed', 'host identity changed for this target')
  }
  throw new WorkspaceTargetError('workspace-target-disconnected', `workspace target '${target.id}' is ${state}`)
}

/**
 * 执行面入口：把「目标 + 状态 + 能力」一次性判定完。
 * 任何一项不满足都抛错——**没有任何分支会返回本机目标**，这是「绝不静默降级到本机」的落点。
 */
export function assertExecutable(target: WorkspaceTarget, state: WorkspaceLinkState, capability: WorkspaceCapability): void {
  assertTargetUsable(target, state)
  assertCapability(target, capability)
}

/** 远端操作失败时的处置：永远是显式错误，不存在「退而求其次在本机跑一次」。 */
export function remoteFailure(error: unknown): WorkspaceTargetError {
  if (error instanceof WorkspaceTargetError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(message)) {
    return new WorkspaceTargetError('workspace-target-host-identity-changed', message)
  }
  if (/Permission denied \(publickey|permission denied, please try again/i.test(message)) {
    return new WorkspaceTargetError('workspace-target-unauthorized', message)
  }
  if (/Connection (closed|reset|refused|timed out)|Broken pipe|client_loop: send disconnect|Connection to .* closed/i.test(message)) {
    return new WorkspaceTargetError('workspace-target-disconnected', message)
  }
  return new WorkspaceTargetError('workspace-target-disconnected', message)
}
