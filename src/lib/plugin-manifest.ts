/**
 * 组合插件 manifest 的解析、校验与命名空间规则（纯函数，无 IO）。
 *
 * 校验刻意是「严格」的：未知字段、未知组件类型、未知授权键、未知 manifestVersion
 * 一律抛错。宽松解析会让一个写了新字段的包在旧客户端上「看起来装上了」，而那条
 * 授权其实从未被评审过。
 */
import {
  PLUGIN_MANIFEST_VERSION,
  type PluginAgentComponent,
  type PluginCommandComponent,
  type PluginComponent,
  type PluginComponentKind,
  type PluginGrantDiff,
  type PluginGrantEntry,
  type PluginGrantKey,
  type PluginGrants,
  type PluginHookComponent,
  type PluginManifest,
  type PluginMcpComponent,
  type PluginSkillComponent,
  type PluginSource,
  type PluginSourceType,
} from '../types/plugin'
import { parseSessionHookDefinition, SessionHookError } from './session-hooks'

export type PluginManifestErrorCode =
  | 'invalid-manifest'
  | 'unsupported-manifest-version'
  | 'unknown-field'
  | 'invalid-field'
  | 'unknown-component-kind'
  | 'unknown-permission'
  | 'duplicate-component'

export class PluginManifestError extends Error {
  readonly code: PluginManifestErrorCode
  /** 出错字段路径，如 `components[2].grants.netwrok` */
  readonly field: string

  constructor(code: PluginManifestErrorCode, field: string, message: string) {
    super(message)
    this.name = 'PluginManifestError'
    this.code = code
    this.field = field
  }
}

export const PLUGIN_COMPONENT_KINDS: readonly PluginComponentKind[] = ['skill', 'mcp', 'command', 'agent', 'hook']
export const PLUGIN_GRANT_KEYS: readonly PluginGrantKey[] = ['filesystem', 'network', 'tools', 'commands']
export const PLUGIN_SOURCE_TYPES: readonly PluginSourceType[] = ['local', 'url', 'builtin']

const MANIFEST_FIELDS = ['manifestVersion', 'id', 'version', 'source', 'name', 'description', 'components'] as const
const SOURCE_FIELDS = ['type', 'location'] as const
const COMPONENT_BASE_FIELDS = ['kind', 'name', 'description', 'grants'] as const
const SKILL_FIELDS = [...COMPONENT_BASE_FIELDS, 'path'] as const
const AGENT_FIELDS = [...COMPONENT_BASE_FIELDS, 'path'] as const
const MCP_FIELDS = [...COMPONENT_BASE_FIELDS, 'transport', 'command', 'args', 'env', 'url', 'headers'] as const
const COMMAND_FIELDS = [...COMPONENT_BASE_FIELDS, 'prompt'] as const
const HOOK_FIELDS = [...COMPONENT_BASE_FIELDS, 'event', 'execution', 'command', 'args', 'variables', 'toolNames', 'matcher', 'timeoutMs'] as const

/** 包 ID：大小写无关的短标识，不含 `:`（命名空间分隔符）与路径分隔符 */
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** 组件名：允许大小写与点号下划线连字符，同样禁止 `:` 与路径分隔符 */
export const PLUGIN_COMPONENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const PLUGIN_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(code: PluginManifestErrorCode, field: string, message: string): never {
  throw new PluginManifestError(code, field, message)
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail('invalid-field', field, `${field} must be a non-empty string`)
  }
  return value
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail('invalid-field', field, `${field} must be a string`)
  return value
}

function optionalStringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) fail('invalid-field', field, `${field} must be an array of strings`)
  const out: string[] = []
  for (const [index, item] of value.entries()) {
    const text = requireString(item, `${field}[${index}]`)
    if (text.includes('\u0000')) fail('invalid-field', `${field}[${index}]`, `${field}[${index}] must not contain NUL`)
    out.push(text)
  }
  return out
}

function optionalStringMap(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('invalid-field', field, `${field} must be an object of strings`)
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') fail('invalid-field', `${field}.${key}`, `${field}.${key} must be a string`)
    out[key] = item
  }
  return out
}

/** 未知字段一律报错：多出来的键可能是新版本才认识的授权，静默忽略等于漏审 */
function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail('unknown-field', prefix ? `${prefix}.${key}` : key, `unknown field "${key}"`)
    }
  }
}

function parseGrants(value: unknown, field: string): PluginGrants {
  if (value === undefined) return {}
  if (!isRecord(value)) fail('invalid-field', field, `${field} must be an object`)
  for (const key of Object.keys(value)) {
    if (!PLUGIN_GRANT_KEYS.includes(key as PluginGrantKey)) {
      fail('unknown-permission', `${field}.${key}`, `unknown permission "${key}"`)
    }
  }
  const grants: PluginGrants = {}
  const filesystem = optionalStringList(value.filesystem, `${field}.filesystem`)
  if (filesystem) grants.filesystem = filesystem
  const network = optionalStringList(value.network, `${field}.network`)
  if (network) grants.network = network
  const tools = optionalStringList(value.tools, `${field}.tools`)
  if (tools) grants.tools = tools
  if (value.commands !== undefined) {
    if (typeof value.commands !== 'boolean') {
      fail('invalid-field', `${field}.commands`, `${field}.commands must be a boolean`)
    }
    grants.commands = value.commands
  }
  return grants
}

function parseSource(value: unknown, field: string): PluginSource {
  if (!isRecord(value)) fail('invalid-field', field, `${field} must be an object`)
  rejectUnknownFields(value, SOURCE_FIELDS, field)
  const type = requireString(value.type, `${field}.type`)
  if (!PLUGIN_SOURCE_TYPES.includes(type as PluginSourceType)) {
    fail('invalid-field', `${field}.type`, `unknown source type "${type}"`)
  }
  const location = requireString(value.location, `${field}.location`)
  if (type === 'url' && !/^https?:\/\//i.test(location)) {
    fail('invalid-field', `${field}.location`, 'url source location must be an http(s) URL')
  }
  return { type: type as PluginSourceType, location }
}

function parseComponent(value: unknown, field: string): PluginComponent {
  if (!isRecord(value)) fail('invalid-field', field, `${field} must be an object`)
  const kind = requireString(value.kind, `${field}.kind`)
  if (!PLUGIN_COMPONENT_KINDS.includes(kind as PluginComponentKind)) {
    fail('unknown-component-kind', `${field}.kind`, `unknown component kind "${kind}"`)
  }
  const name = requireString(value.name, `${field}.name`)
  if (!PLUGIN_COMPONENT_NAME_PATTERN.test(name)) {
    fail('invalid-field', `${field}.name`, `component name "${name}" is not allowed`)
  }
  const base = {
    name,
    ...(optionalString(value.description, `${field}.description`) !== undefined
      ? { description: value.description as string }
      : {}),
    grants: parseGrants(value.grants, `${field}.grants`),
  }

  if (kind === 'skill' || kind === 'agent') {
    rejectUnknownFields(value, kind === 'skill' ? SKILL_FIELDS : AGENT_FIELDS, field)
    const path = requireString(value.path, `${field}.path`)
    if (path.includes('\u0000')) fail('invalid-field', `${field}.path`, 'path must not contain NUL')
    const component: PluginSkillComponent | PluginAgentComponent = {
      ...base,
      kind,
      path,
    }
    return component
  }

  if (kind === 'mcp') {
    rejectUnknownFields(value, MCP_FIELDS, field)
    const transport = requireString(value.transport, `${field}.transport`)
    if (transport !== 'stdio' && transport !== 'http') {
      fail('invalid-field', `${field}.transport`, `unknown transport "${transport}"`)
    }
    const component: PluginMcpComponent = {
      ...base,
      kind: 'mcp',
      transport,
      ...(optionalString(value.command, `${field}.command`) !== undefined ? { command: value.command as string } : {}),
      ...(optionalStringList(value.args, `${field}.args`) !== undefined ? { args: value.args as string[] } : {}),
      ...(optionalStringMap(value.env, `${field}.env`) !== undefined ? { env: value.env as Record<string, string> } : {}),
      ...(optionalString(value.url, `${field}.url`) !== undefined ? { url: value.url as string } : {}),
      ...(optionalStringMap(value.headers, `${field}.headers`) !== undefined
        ? { headers: value.headers as Record<string, string> }
        : {}),
    }
    if (transport === 'stdio' && !component.command) {
      fail('invalid-field', `${field}.command`, 'stdio mcp component requires command')
    }
    if (transport === 'http' && !component.url) {
      fail('invalid-field', `${field}.url`, 'http mcp component requires url')
    }
    return component
  }

  if (kind === 'hook') {
    rejectUnknownFields(value, HOOK_FIELDS, field)
    if (base.grants.commands !== true) {
      fail('invalid-field', `${field}.grants.commands`, 'hook components require an explicit commands grant')
    }
    try {
      const hook = parseSessionHookDefinition({
        id: name,
        event: value.event,
        execution: value.execution,
        command: value.command,
        args: value.args,
        variables: value.variables,
        toolNames: value.toolNames,
        matcher: value.matcher,
        timeoutMs: value.timeoutMs,
      })
      const component: PluginHookComponent = {
        ...base, kind, event: hook.event, command: hook.command, args: hook.args, variables: hook.variables,
        ...(hook.execution ? { execution: hook.execution } : {}),
        ...(hook.toolNames ? { toolNames: hook.toolNames } : {}),
        ...(hook.matcher ? { matcher: hook.matcher } : {}),
        timeoutMs: hook.timeoutMs,
      }
      return component
    } catch (error) {
      if (!(error instanceof SessionHookError)) throw error
      fail('invalid-field', `${field}.${error.field}`, error.message)
    }
  }

  rejectUnknownFields(value, COMMAND_FIELDS, field)
  const prompt = requireString(value.prompt, `${field}.prompt`)
  const component: PluginCommandComponent = { ...base, kind: 'command', prompt }
  return component
}

/**
 * 解析并校验 manifest。raw 为已 JSON.parse 的值；非法输入抛 PluginManifestError。
 * 调用方负责 JSON.parse（语法错误由上层转成 invalid-manifest）。
 */
export function parsePluginManifest(raw: unknown): PluginManifest {
  if (!isRecord(raw)) fail('invalid-manifest', '', 'manifest must be a JSON object')
  rejectUnknownFields(raw, MANIFEST_FIELDS, '')

  const manifestVersion = raw.manifestVersion
  if (typeof manifestVersion !== 'number') {
    fail('invalid-field', 'manifestVersion', 'manifestVersion must be a number')
  }
  if (manifestVersion !== PLUGIN_MANIFEST_VERSION) {
    fail(
      'unsupported-manifest-version',
      'manifestVersion',
      `manifestVersion ${manifestVersion} is not supported (supported: ${PLUGIN_MANIFEST_VERSION})`
    )
  }

  const id = requireString(raw.id, 'id')
  if (!PLUGIN_ID_PATTERN.test(id)) fail('invalid-field', 'id', `plugin id "${id}" is not allowed`)
  const version = requireString(raw.version, 'version')
  if (!PLUGIN_SEMVER_PATTERN.test(version)) {
    fail('invalid-field', 'version', `plugin version "${version}" is not a valid semver`)
  }

  if (!Array.isArray(raw.components)) fail('invalid-field', 'components', 'components must be an array')
  if (raw.components.length === 0) fail('invalid-field', 'components', 'components must not be empty')

  const components: PluginComponent[] = []
  const seen = new Set<string>()
  for (const [index, value] of raw.components.entries()) {
    const field = `components[${index}]`
    const component = parseComponent(value, field)
    const key = `${component.kind}:${component.name}`
    if (seen.has(key)) {
      fail('duplicate-component', `${field}.name`, `duplicate component "${key}"`)
    }
    seen.add(key)
    components.push(component)
  }

  const manifest: PluginManifest = {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    id,
    version,
    source: parseSource(raw.source, 'source'),
    ...(optionalString(raw.name, 'name') !== undefined ? { name: raw.name as string } : {}),
    ...(optionalString(raw.description, 'description') !== undefined
      ? { description: raw.description as string }
      : {}),
    components,
  }
  return manifest
}

/** JSON 文本 → manifest；语法错误统一成 invalid-manifest */
export function parsePluginManifestJson(text: string): PluginManifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    fail('invalid-manifest', '', `manifest is not valid JSON: ${(error as Error).message}`)
  }
  return parsePluginManifest(raw)
}

/**
 * 注册 ID：`<包ID>:<组件名>`。带 `:` 的 ID 天然不会与
 * 独立组件撞名（独立 skill id / MCP id / agentType 都不含 `:`）。
 */
export function namespaceComponentId(pluginId: string, componentName: string): string {
  return `${pluginId}:${componentName}`
}

/**
 * Skill 目录名：`<包ID>--<组件名>`。
 * `:` 在 Windows 路径段里非法，技能要落盘就必须换成文件系统安全的形式；
 * 与独立 skill 的 slug 撞名时由注册层报错而不是覆盖。
 */
export function namespaceComponentSlug(pluginId: string, componentName: string): string {
  return `${pluginId}--${componentName}`
}

/** 钩子的持久 ID 受 64 字符限制，完整包 ID 和组件名参与哈希。 */
export async function pluginHookId(pluginId: string, componentName: string): Promise<string> {
  const data = new TextEncoder().encode(namespaceComponentId(pluginId, componentName))
  const digest = await crypto.subtle.digest('SHA-256', data)
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `plugin-${hex.slice(0, 57)}`
}

/** 把 manifest 的全部授权摊平成可比对的字符串条目 */
export function listGrantEntries(manifest: PluginManifest): PluginGrantEntry[] {
  const entries: PluginGrantEntry[] = []
  for (const component of manifest.components) {
    const grants = component.grants
    for (const key of PLUGIN_GRANT_KEYS) {
      const value = grants[key]
      if (value === undefined) continue
      if (key === 'commands') {
        if (value === true) {
          entries.push({ componentKind: component.kind, componentName: component.name, grantKey: key, value: 'true' })
        }
        continue
      }
      for (const item of value as string[]) {
        entries.push({ componentKind: component.kind, componentName: component.name, grantKey: key, value: item })
      }
    }
  }
  return entries
}

function grantKey(entry: PluginGrantEntry): string {
  return `${entry.componentKind}:${entry.componentName}:${entry.grantKey}=${entry.value}`
}

/**
 * 权限差异：added 非空即视为「权限升级」，必须重新确认。
 * removed 只做展示（收回权限不需要重新授权）。
 */
export function diffPluginGrants(previous: PluginManifest, next: PluginManifest): PluginGrantDiff {
  const before = new Set(listGrantEntries(previous).map(grantKey))
  const after = new Set(listGrantEntries(next).map(grantKey))
  const added = [...after].filter((key) => !before.has(key)).sort()
  const removed = [...before].filter((key) => !after.has(key)).sort()
  return { added, removed }
}

/** 安装前评审用的组件清单（按类型分组） */
export function summarizePluginComponents(manifest: PluginManifest): {
  skills: PluginSkillComponent[]
  mcpServers: PluginMcpComponent[]
  commands: PluginCommandComponent[]
  agents: PluginAgentComponent[]
  hooks: PluginHookComponent[]
} {
  return {
    skills: manifest.components.filter((c): c is PluginSkillComponent => c.kind === 'skill'),
    mcpServers: manifest.components.filter((c): c is PluginMcpComponent => c.kind === 'mcp'),
    commands: manifest.components.filter((c): c is PluginCommandComponent => c.kind === 'command'),
    agents: manifest.components.filter((c): c is PluginAgentComponent => c.kind === 'agent'),
    hooks: manifest.components.filter((c): c is PluginHookComponent => c.kind === 'hook'),
  }
}
