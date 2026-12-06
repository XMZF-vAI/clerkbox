/**
 * 组合插件的真实注册宿主：把引擎的抽象 register/unregister 落到
 * skills-store、mcp-store、commands、agent-registry 和 session-hooks-store 的注册表上。
 *
 * 命名空间保证：注册 ID 一律是 `<包ID>:<组件名>`，与独立组件的 ID 空间不重叠；
 * 真撞上了（独立组件恰好用了同名的 slug）一律抛 collision，绝不覆盖。
 */
import { useSkillsStore } from '../stores/skills-store'
import { useSettingsStore } from '../stores/settings-store'
import { usePluginStore } from '../stores/plugin-store'
import { useChatStore } from '../stores/chat-store'
import { syncDesktopHooks, useSessionHooksStore } from '../stores/session-hooks-store'
import { syncMcpServersWithPlugins } from '../stores/mcp-store'
import { COMMANDS, hasPluginCommand, registerPluginCommand, unregisterPluginCommand } from './commands'
import { parseAgentFrontmatter, registerPluginAgent, unregisterPluginAgent } from './agent-registry'
import { PluginRegistrationError, installPluginBundle, planPluginInstall, restorePluginBundles, setPluginBundleEnabled, uninstallPluginBundle, type PluginInstallResult, type PluginRegistrationHost } from './plugin-bundle'
import { parsePluginManifestJson, pluginHookId } from './plugin-manifest'
import { beginPluginHookRestore, finishPluginHookRestore, registerPluginHookAvailability, unregisterPluginHookAvailability } from './session-hook-host'
import { ipc } from './ipc-client'
import i18n from '../i18n'
import type { AgentDefinition } from '../types/agent'
import type { McpServerConfig } from '../types/ipc'
import type { PluginAgentComponent, PluginCommandComponent, PluginInstallPlan, PluginMcpComponent, ResolvedPluginComponent } from '../types/plugin'
import type { SkillDefinition } from '../types/skills'

/** i18next 用 `:` 做命名空间分隔符，动态 key 里不能出现 */
function pluginCommandTitleKey(pluginId: string, componentName: string): string {
  return `commands.plugin.${pluginId}--${componentName}`
}

async function registerSkill(resolved: ResolvedPluginComponent): Promise<void> {
  const slug = resolved.registeredSlug
  if (!slug) {
    throw new PluginRegistrationError('failed', resolved.registeredId, 'skill component has no registered slug')
  }
  const skillMd = resolved.files.find((file) => file.path === 'SKILL.md' || file.path.endsWith('/SKILL.md'))
  if (!skillMd) {
    throw new PluginRegistrationError('failed', resolved.registeredId, 'skill component is missing SKILL.md')
  }
  const state = useSkillsStore.getState()
  if (state.skills.some((skill) => skill.id === resolved.registeredId || skill.slug === slug)) {
    throw new PluginRegistrationError('collision', resolved.registeredId, `skill "${slug}" is already registered`)
  }
  const skill: SkillDefinition = {
    id: resolved.registeredId,
    slug,
    name: resolved.component.name,
    description: resolved.component.description ?? '',
    icon: '',
    category: 'custom',
    skillMdContent: skillMd.content,
    source: 'custom',
    triggerKeywords: [],
    version: resolved.pluginVersion,
    author: resolved.registeredId.split(':')[0] ?? '',
    chainsTo: [],
    files: resolved.files,
  }
  try {
    await state.addPluginSkill(skill)
  } catch (error) {
    throw new PluginRegistrationError('failed', resolved.registeredId, (error as Error).message)
  }
}

function registerMcp(resolved: ResolvedPluginComponent): void {
  const component = resolved.component as PluginMcpComponent
  const id = resolved.registeredId
  const userServers = useSettingsStore.getState().mcpServers ?? []
  const pluginServers = usePluginStore.getState().mcpServers
  if (userServers.some((server) => server.id === id) || pluginServers.some((server) => server.id === id)) {
    throw new PluginRegistrationError('collision', id, `mcp server "${id}" is already registered`)
  }
  const config: McpServerConfig = {
    id,
    name: id,
    transport: component.transport,
    enabled: true,
    ...(component.command ? { command: component.command } : {}),
    ...(component.args ? { args: component.args } : {}),
    ...(component.env ? { env: component.env } : {}),
    ...(component.url ? { url: component.url } : {}),
    ...(component.headers ? { headers: component.headers } : {}),
  }
  usePluginStore.getState().setMcpServers([...pluginServers, config])
}

function registerCommand(pluginId: string, resolved: ResolvedPluginComponent): void {
  const component = resolved.component as PluginCommandComponent
  const id = resolved.registeredId
  if (COMMANDS.some((command) => command.id === id) || hasPluginCommand(id)) {
    throw new PluginRegistrationError('collision', id, `command "${id}" is already registered`)
  }
  const titleKey = pluginCommandTitleKey(pluginId, component.name)
  const title = component.description || component.name
  for (const language of ['zh-CN', 'en'] as const) {
    i18n.addResource(language, 'translation', titleKey, title)
  }
  try {
    registerPluginCommand({
      id,
      titleKey,
      keywords: [component.name, pluginId],
      run: () => {
        const chat = useChatStore.getState()
        const sessionId = chat.activeSessionId
        if (!sessionId) return
        chat.updateDraft(sessionId, { content: component.prompt })
      },
    })
  } catch (error) {
    throw new PluginRegistrationError('collision', id, (error as Error).message)
  }
}

function registerAgent(resolved: ResolvedPluginComponent): void {
  const component = resolved.component as PluginAgentComponent
  const id = resolved.registeredId
  const file = resolved.files[0]
  if (!file) {
    throw new PluginRegistrationError('failed', id, 'agent component has no file')
  }
  const { frontmatter, body } = parseAgentFrontmatter(file.content)
  const readString = (key: string): string | undefined =>
    typeof frontmatter[key] === 'string' ? (frontmatter[key] as string) : undefined
  const readList = (key: string): string[] | undefined =>
    Array.isArray(frontmatter[key]) ? (frontmatter[key] as string[]) : undefined
  const description = readString('description') ?? component.description ?? ''
  const agent: AgentDefinition = {
    // agentType 固定用命名空间 ID：包里的 frontmatter name 不能把 agent 挪出命名空间
    agentType: id,
    name: readString('name') ?? component.name,
    whenToUse: readString('whenToUse') ?? description,
    description,
    ...(readList('tools') ? { tools: readList('tools') } : {}),
    ...(readList('disallowedTools') ? { disallowedTools: readList('disallowedTools') } : {}),
    systemPrompt: body,
    source: 'custom',
    origin: 'user',
  }
  try {
    registerPluginAgent(agent)
  } catch (error) {
    throw new PluginRegistrationError('collision', id, (error as Error).message)
  }
}

export const pluginRegistrationHost: PluginRegistrationHost = {
  register: async (pluginId, component) => {
    switch (component.component.kind) {
      case 'skill':
        await registerSkill(component)
        return
      case 'mcp':
        registerMcp(component)
        await syncMcpServersWithPlugins()
        return
      case 'command':
        registerCommand(pluginId, component)
        return
      case 'agent':
        registerAgent(component)
        return
      case 'hook': {
        const { event, execution, command, args, variables, toolNames, matcher, timeoutMs, name } = component.component
        const id = await pluginHookId(pluginId, name)
        const hooks = useSessionHooksStore.getState()
        if (hooks.hooks.some((hook) => hook.id === id && hook.pluginId !== pluginId)) {
          throw new PluginRegistrationError('collision', component.registeredId, 'plugin hook id is already in use')
        }
        hooks.savePluginHook({ id, label: name, event, execution, command, args, variables, toolNames, matcher, timeoutMs }, pluginId)
        registerPluginHookAvailability(id, pluginId, component.pluginVersion)
        return
      }
      default:
        throw new PluginRegistrationError('failed', component.registeredId, 'unknown component kind')
    }
  },

  unregister: async (pluginId, component) => {
    const id = component.registeredId
    switch (component.component.kind) {
      case 'skill':
        await useSkillsStore.getState().removePluginSkill(id)
        return
      case 'mcp': {
        const servers = usePluginStore.getState().mcpServers
        if (!servers.some((server) => server.id === id)) return
        usePluginStore.getState().setMcpServers(servers.filter((server) => server.id !== id))
        await syncMcpServersWithPlugins()
        return
      }
      case 'command':
        unregisterPluginCommand(id)
        return
      case 'agent':
        unregisterPluginAgent(id)
        return
      case 'hook': {
        const hookId = await pluginHookId(pluginId, component.component.name)
        unregisterPluginHookAvailability(hookId, pluginId)
        useSessionHooksStore.getState().deletePluginHook(hookId, pluginId)
        return
      }
      default:
        return
    }
  },
}

/** 读盘 + 解析 + 生成安装计划（不做任何注册，供 UI 评审） */
export async function readPluginInstallPlan(dir: string): Promise<PluginInstallPlan> {
  const payload = await ipc.pluginReadBundle(dir)
  if (!payload.ok) throw new Error(payload.error.message)
  const manifest = parsePluginManifestJson(payload.manifestRaw)
  const installed = usePluginStore.getState().installed.find((plugin) => plugin.id === manifest.id) ?? null
  return planPluginInstall({ manifest, rootPath: payload.root, files: payload.files, installed })
}

/** 用户确认后执行安装 / 更新（内部失败即原子回滚） */
export function confirmPluginInstall(plan: PluginInstallPlan): Promise<PluginInstallResult> {
  return queuePluginOperation(async () => {
    const existing = usePluginStore.getState().installed.find((plugin) => plugin.id === plan.manifest.id) ?? null
    const result = await installPluginBundle({ plan, existing, host: pluginRegistrationHost })
    usePluginStore.getState().upsertInstalled(result.plugin)
    return result
  })
}

export function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  return queuePluginOperation(async () => {
    const plugin = usePluginStore.getState().installed.find((item) => item.id === id)
    if (!plugin) return
    const next = await setPluginBundleEnabled(plugin, enabled, pluginRegistrationHost)
    usePluginStore.getState().upsertInstalled(next)
  })
}

export function uninstallPlugin(id: string): Promise<void> {
  return queuePluginOperation(async () => {
    const plugin = usePluginStore.getState().installed.find((item) => item.id === id)
    if (!plugin) return
    await uninstallPluginBundle(plugin, pluginRegistrationHost)
    usePluginStore.getState().removeInstalled(id)
  })
}

/** 重启后按持久化记录恢复注册 */
export function restoreInstalledPlugins(): Promise<{ restored: string[]; failed: Array<{ id: string; error: string }> }> {
  return queuePluginOperation(async () => {
    if (beginPluginHookRestore()) {
      await syncDesktopHooks().catch((error) => console.error('[session-hooks] sync failed:', error))
    }
    const result = await restorePluginBundles(usePluginStore.getState().installed, pluginRegistrationHost)
    const restored = result.restored.map((plugin) => plugin.id)
    finishPluginHookRestore(new Set(restored))
    useSessionHooksStore.getState().removeUnregisteredPluginHooks()
    if (result.failed.length > 0) {
      console.error('[plugin-host] restore failed:', result.failed)
    }
    return { restored, failed: result.failed }
  })
}

// 恢复收尾会清理未登记的钩子，因此不能和安装、启用或卸载交叉执行。
let pluginOperationQueue: Promise<unknown> = Promise.resolve()

function queuePluginOperation<Result>(operation: () => Promise<Result>): Promise<Result> {
  const next = pluginOperationQueue.catch(() => {}).then(operation)
  pluginOperationQueue = next
  return next
}
