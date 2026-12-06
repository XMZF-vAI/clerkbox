/**
 * 组合插件的安装引擎（纯逻辑：只依赖抽象的注册宿主，不碰任何 store / DOM）。
 *
 * 关键约束：
 * - 逐项注册，任何一项失败都必须把本次已注册的组件全部撤销，系统回到安装前；
 * - 更新（版本不同）先撤销旧组件再注册新组件，失败时把旧组件装回去；
 * - 同 ID + 同版本重复安装是幂等的：不重复注册、不产生重复条目。
 */
import type {
  InstalledPlugin,
  PluginFile,
  PluginInstallPlan,
  PluginManifest,
  ResolvedPluginComponent,
} from '../types/plugin'
import { PluginManifestError, diffPluginGrants, listGrantEntries, namespaceComponentId, namespaceComponentSlug } from './plugin-manifest'

export type PluginRegistrationErrorCode = 'collision' | 'failed'

/** 宿主在注册失败时抛出；collision 表示命名空间或独立组件被占用 */
export class PluginRegistrationError extends Error {
  readonly code: PluginRegistrationErrorCode
  readonly registeredId: string

  constructor(code: PluginRegistrationErrorCode, registeredId: string, message: string) {
    super(message)
    this.name = 'PluginRegistrationError'
    this.code = code
    this.registeredId = registeredId
  }
}

export type PluginInstallErrorCode =
  | 'invalid-plan'
  | 'component-registration-failed'
  | 'component-removal-failed'
  | 'rollback-failed'

export class PluginInstallError extends Error {
  readonly code: PluginInstallErrorCode
  readonly pluginId: string
  readonly componentId?: string
  /** 回滚是否完整成功；false 表示系统可能停在中间态，UI 必须显式提示 */
  readonly rolledBack: boolean

  constructor(
    code: PluginInstallErrorCode,
    pluginId: string,
    message: string,
    options: { componentId?: string; rolledBack: boolean; cause?: unknown } = { rolledBack: false }
  ) {
    super(message)
    this.name = 'PluginInstallError'
    this.code = code
    this.pluginId = pluginId
    this.componentId = options.componentId
    this.rolledBack = options.rolledBack
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause
  }
}

export interface PluginRegistrationHost {
  /** 注册一个组件；ID 已被占用必须抛 PluginRegistrationError('collision')，绝不允许覆盖 */
  register(pluginId: string, component: ResolvedPluginComponent): void | Promise<void>
  /** 撤销一个组件；未注册视为成功 */
  unregister(pluginId: string, component: ResolvedPluginComponent): void | Promise<void>
}

export interface PluginInstallResult {
  plugin: InstalledPlugin
  outcome: 'installed' | 'updated' | 'unchanged'
}

/** 组件 path 必须落在包根内：禁止绝对路径与 `..`（真正的 realpath 校验在读盘层） */
function assertRelativeInsideRoot(path: string, field: string): void {
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) {
    throw new PluginManifestError('invalid-field', field, 'component path must be relative to the bundle root')
  }
  if (path.split(/[\\/]/).some((segment) => segment === '..')) {
    throw new PluginManifestError('invalid-field', field, 'component path must not escape the bundle root')
  }
}

function normalizeBundlePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

/**
 * 收集组件引用的文件，并把路径重写成「相对组件根」。
 * 组件 path 可以指向目录（skill 目录）或单个文件（agent 的 .md）。
 */
function collectComponentFiles(
  componentPath: string,
  files: PluginFile[],
  field: string
): PluginFile[] {
  const target = normalizeBundlePath(componentPath)
  const exact = files.find((file) => normalizeBundlePath(file.path) === target)
  const nested = files.filter((file) => normalizeBundlePath(file.path).startsWith(`${target}/`))
  const collected = exact ? [exact, ...nested] : nested
  if (collected.length === 0) {
    throw new PluginManifestError('invalid-field', field, `component path "${componentPath}" does not exist in the bundle`)
  }
  const base = exact ? target.slice(0, Math.max(0, target.lastIndexOf('/'))) : target
  return collected.map((file) => {
    const normalized = normalizeBundlePath(file.path)
    const relative = base && normalized.startsWith(`${base}/`) ? normalized.slice(base.length + 1) : normalized
    return { path: relative, content: file.content }
  })
}

/**
 * 生成安装计划：解析每个组件的注册名与文件，并给出权限差异。
 * 计划阶段不做任何注册，UI 必须先把计划展示给用户确认。
 */
export function planPluginInstall(input: {
  manifest: PluginManifest
  rootPath: string
  files: PluginFile[]
  installed?: InstalledPlugin | null
}): PluginInstallPlan {
  const { manifest, rootPath, files } = input
  const components: ResolvedPluginComponent[] = manifest.components.map((component, index) => {
    const field = `components[${index}].path`
    const registeredId = namespaceComponentId(manifest.id, component.name)
    if (component.kind === 'skill' || component.kind === 'agent') {
      assertRelativeInsideRoot(component.path, field)
      const componentFiles = collectComponentFiles(component.path, files, field)
      return {
        component,
        registeredId,
        ...(component.kind === 'skill' ? { registeredSlug: namespaceComponentSlug(manifest.id, component.name) } : {}),
        pluginVersion: manifest.version,
        files: componentFiles,
      }
    }
    return { component, registeredId, pluginVersion: manifest.version, files: [] }
  })

  const installed = input.installed ?? null
  const isUpdate = !!installed && installed.id === manifest.id && installed.version !== manifest.version
  const diff = installed && isUpdate ? diffPluginGrants(installed.manifest, manifest) : null
  const update = diff && installed
    ? {
        fromVersion: installed.version,
        toVersion: manifest.version,
        diff,
        // 只改非权限字段（版本号、描述、文件内容）不得重新打扰用户
        requiresConfirmation: diff.added.length > 0,
      }
    : null

  return { manifest, rootPath, components, grants: listGrantEntries(manifest), update }
}

async function rollbackRegistered(
  host: PluginRegistrationHost,
  pluginId: string,
  registered: ResolvedPluginComponent[]
): Promise<boolean> {
  let clean = true
  for (const component of [...registered].reverse()) {
    try {
      await host.unregister(pluginId, component)
    } catch {
      clean = false
    }
  }
  return clean
}

async function rollbackUnregistered(
  host: PluginRegistrationHost,
  pluginId: string,
  removed: ResolvedPluginComponent[]
): Promise<boolean> {
  let clean = true
  for (const component of removed) {
    try {
      await host.register(pluginId, component)
    } catch {
      clean = false
    }
  }
  return clean
}

function registrationOrder(components: ResolvedPluginComponent[]): ResolvedPluginComponent[] {
  return [
    ...components.filter((component) => component.component.kind !== 'hook'),
    ...components.filter((component) => component.component.kind === 'hook'),
  ]
}

/**
 * 按计划逐项注册。失败即原子回滚：本次已注册的组件全部撤销；
 * 若这是一次更新，已撤销的旧组件也会装回去。
 */
export async function installPluginBundle(input: {
  plan: PluginInstallPlan
  existing?: InstalledPlugin | null
  host: PluginRegistrationHost
  now?: () => number
}): Promise<PluginInstallResult> {
  const { plan, host } = input
  const existing = input.existing ?? null
  const pluginId = plan.manifest.id

  if (existing && existing.id === pluginId && existing.version === plan.manifest.version) {
    return { plugin: existing, outcome: 'unchanged' }
  }
  if (plan.components.length === 0) {
    throw new PluginInstallError('invalid-plan', pluginId, 'install plan has no components', { rolledBack: true })
  }

  const removedPrevious: ResolvedPluginComponent[] = []
  if (existing && existing.id === pluginId) {
    for (const component of existing.components) {
      try {
        await host.unregister(pluginId, component)
      } catch (error) {
        const restored = await rollbackUnregistered(host, pluginId, removedPrevious)
        throw new PluginInstallError(
          'component-removal-failed',
          pluginId,
          `failed to remove previous component "${component.registeredId}": ${(error as Error).message}`,
          { componentId: component.registeredId, rolledBack: restored, cause: error }
        )
      }
      removedPrevious.push(component)
    }
  }

  const registered: ResolvedPluginComponent[] = []
  for (const component of registrationOrder(plan.components)) {
    try {
      await host.register(pluginId, component)
    } catch (error) {
      const cleanNew = await rollbackRegistered(host, pluginId, registered)
      const cleanOld = await rollbackUnregistered(host, pluginId, removedPrevious)
      throw new PluginInstallError(
        'component-registration-failed',
        pluginId,
        `failed to register "${component.registeredId}": ${(error as Error).message}`,
        {
          componentId: component.registeredId,
          rolledBack: cleanNew && cleanOld,
          cause: error,
        }
      )
    }
    registered.push(component)
  }

  const plugin: InstalledPlugin = {
    id: pluginId,
    version: plan.manifest.version,
    source: plan.manifest.source,
    rootPath: plan.rootPath,
    enabled: true,
    installedAt: (input.now ?? Date.now)(),
    manifest: plan.manifest,
    components: plan.components,
  }
  return { plugin, outcome: existing && existing.id === pluginId ? 'updated' : 'installed' }
}

/** 整包启用 / 禁用：禁用时撤销全部组件（记录保留，可再启用），失败回滚 */
export async function setPluginBundleEnabled(
  plugin: InstalledPlugin,
  enabled: boolean,
  host: PluginRegistrationHost
): Promise<InstalledPlugin> {
  if (plugin.enabled === enabled) return plugin
  if (enabled) {
    const registered: ResolvedPluginComponent[] = []
    for (const component of registrationOrder(plugin.components)) {
      try {
        await host.register(plugin.id, component)
      } catch (error) {
        const clean = await rollbackRegistered(host, plugin.id, registered)
        throw new PluginInstallError(
          'component-registration-failed',
          plugin.id,
          `failed to enable "${component.registeredId}": ${(error as Error).message}`,
          { componentId: component.registeredId, rolledBack: clean, cause: error }
        )
      }
      registered.push(component)
    }
    return { ...plugin, enabled: true }
  }

  const removed: ResolvedPluginComponent[] = []
  for (const component of plugin.components) {
    try {
      await host.unregister(plugin.id, component)
    } catch (error) {
      const clean = await rollbackUnregistered(host, plugin.id, removed)
      throw new PluginInstallError(
        'component-removal-failed',
        plugin.id,
        `failed to disable "${component.registeredId}": ${(error as Error).message}`,
        { componentId: component.registeredId, rolledBack: clean, cause: error }
      )
    }
    removed.push(component)
  }
  return { ...plugin, enabled: false }
}

/** 整包卸载：撤销全部组件。失败时把已撤销的装回去，保证不留半卸载状态 */
export async function uninstallPluginBundle(
  plugin: InstalledPlugin,
  host: PluginRegistrationHost
): Promise<void> {
  const removed: ResolvedPluginComponent[] = []
  for (const component of plugin.components) {
    try {
      await host.unregister(plugin.id, component)
    } catch (error) {
      const clean = await rollbackUnregistered(host, plugin.id, removed)
      throw new PluginInstallError(
        'component-removal-failed',
        plugin.id,
        `failed to uninstall "${component.registeredId}": ${(error as Error).message}`,
        { componentId: component.registeredId, rolledBack: clean, cause: error }
      )
    }
    removed.push(component)
  }
}

/**
 * 重启后恢复：先清掉每个包在注册表里的残留（技能等注册表自身有持久化，
 * 不清就会与重新注册冲突），再把仍启用的包注册回来。
 * 单个包失败不影响其它包（记录保留，用户可在 UI 里看到失败原因）。
 */
export async function restorePluginBundles(
  plugins: InstalledPlugin[],
  host: PluginRegistrationHost
): Promise<{ restored: InstalledPlugin[]; failed: Array<{ id: string; error: string }> }> {
  const restored: InstalledPlugin[] = []
  const failed: Array<{ id: string; error: string }> = []
  for (const plugin of plugins) {
    for (const component of plugin.components) {
      // 已授权的插件钩子会校验归属和执行定义后原位恢复，保留相同定义的授权。
      if (plugin.enabled && component.component.kind === 'hook') continue
      try {
        await host.unregister(plugin.id, component)
      } catch {
        // 残留清理失败不致命：真正的判定在下面的注册阶段
      }
    }
    if (!plugin.enabled) continue
    const registered: ResolvedPluginComponent[] = []
    let failure: string | null = null
    for (const component of registrationOrder(plugin.components)) {
      try {
        await host.register(plugin.id, component)
        registered.push(component)
      } catch (error) {
        failure = (error as Error).message
        break
      }
    }
    if (failure === null) {
      restored.push(plugin)
      continue
    }
    // 先撤销所有持久钩子，再回滚其他组件。未完成恢复的钩子也可能已有持久化定义。
    const pluginHooks = plugin.components.filter((component) => component.component.kind === 'hook')
    const registeredNonHooks = registered.filter((component) => component.component.kind !== 'hook')
    await rollbackRegistered(host, plugin.id, [...registeredNonHooks, ...pluginHooks])
    failed.push({ id: plugin.id, error: failure })
  }
  return { restored, failed }
}
