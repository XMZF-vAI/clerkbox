/**
 * 组合插件（plugin bundle）类型。
 *
 * 一个包 = 一份版本化 manifest + 若干组件（skill / mcp / command / agent / hook）。
 * 组件在注册时一律带包命名空间前缀，绝不覆盖已有独立组件。
 */

import type { SessionHookDefinition } from './session-hooks'

/** 当前唯一受支持的 manifest 版本；出现别的版本必须显式报错，不得静默忽略 */
export const PLUGIN_MANIFEST_VERSION = 1

export type PluginComponentKind = 'skill' | 'mcp' | 'command' | 'agent' | 'hook'

/**
 * 组件授权（封闭集合）。未知键在解析期就被拒绝：
 * 「多写一个键试试」不能变成一条被忽略的授权。
 */
export interface PluginGrants {
  /** 允许触碰的文件系统根（相对包根或绝对路径，仅作声明与比对） */
  filesystem?: string[]
  /** 允许访问的网络主机名 */
  network?: string[]
  /** 允许调用的工具名 */
  tools?: string[]
  /** 是否允许执行命令 */
  commands?: boolean
}

export type PluginGrantKey = keyof PluginGrants

export interface PluginComponentBase {
  kind: PluginComponentKind
  /** 包内组件名；注册时前置包 ID 形成命名空间 */
  name: string
  description?: string
  grants: PluginGrants
}

/** Skill 组件：path 相对包根，指向含 SKILL.md 的目录或 SKILL.md 本身 */
export interface PluginSkillComponent extends PluginComponentBase {
  kind: 'skill'
  path: string
}

/** 子 Agent 组件：path 相对包根，指向带 frontmatter 的 .md 文件 */
export interface PluginAgentComponent extends PluginComponentBase {
  kind: 'agent'
  path: string
}

/** MCP 服务器组件 */
export interface PluginMcpComponent extends PluginComponentBase {
  kind: 'mcp'
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

/** 斜杠命令组件：prompt 为提交给模型的正文模板 */
export interface PluginCommandComponent extends PluginComponentBase {
  kind: 'command'
  prompt: string
}

/** 插件只声明钩子，启用和授权由使用者单独管理。 */
export interface PluginHookComponent extends PluginComponentBase {
  kind: 'hook'
  event: SessionHookDefinition['event']
  execution?: SessionHookDefinition['execution']
  command: string
  args: string[]
  variables: SessionHookDefinition['variables']
  toolNames?: string[]
  matcher?: string
  timeoutMs: number
}

export type PluginComponent =
  | PluginSkillComponent
  | PluginAgentComponent
  | PluginMcpComponent
  | PluginCommandComponent
  | PluginHookComponent

export type PluginSourceType = 'local' | 'url' | 'builtin'

export interface PluginSource {
  type: PluginSourceType
  /** local=磁盘路径；url=http(s) 地址；builtin=内置包标识 */
  location: string
}

export interface PluginManifest {
  manifestVersion: typeof PLUGIN_MANIFEST_VERSION
  id: string
  version: string
  source: PluginSource
  name?: string
  description?: string
  components: PluginComponent[]
}

/** 包内文件（path 相对包根，POSIX 分隔符） */
export interface PluginFile {
  path: string
  content: string
}

/** 安装计划里的一项：组件 + 解析后的文件 + 注册名 */
export interface ResolvedPluginComponent {
  component: PluginComponent
  /** 带包命名空间的注册 ID */
  registeredId: string
  /** 仅 skill 使用：文件系统安全的目录名 */
  registeredSlug?: string
  /** 所属包的版本（注册时写进组件元数据） */
  pluginVersion: string
  /** 组件引用的文件（path 型组件，路径相对组件根）；内容来自包目录 */
  files: PluginFile[]
}

/** 已安装包的持久化记录（重启后据此恢复注册） */
export interface InstalledPlugin {
  id: string
  version: string
  source: PluginSource
  rootPath: string
  enabled: boolean
  installedAt: number
  manifest: PluginManifest
  components: ResolvedPluginComponent[]
}

/** 单条授权的扁平化表示（评审与差异比对共用） */
export interface PluginGrantEntry {
  componentKind: PluginComponentKind
  componentName: string
  grantKey: PluginGrantKey
  value: string
}

/** 更新时的权限差异 */
export interface PluginGrantDiff {
  added: string[]
  removed: string[]
}

export interface PluginInstallPlan {
  manifest: PluginManifest
  rootPath: string
  components: ResolvedPluginComponent[]
  grants: PluginGrantEntry[]
  /** 同 ID 已安装且版本不同 → 走更新路径 */
  update: null | {
    fromVersion: string
    toVersion: string
    diff: PluginGrantDiff
    /** 权限有新增（或变更）时必须重新确认 */
    requiresConfirmation: boolean
  }
}
