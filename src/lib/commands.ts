/**
 * 命令与快捷键唯一事实源（对标 ZCode shared/shortcutCommands.ts）。
 *
 * 一份命令表同时喂三个消费方：
 * 1. 全局快捷键钩子（use-global-shortcuts.ts）
 * 2. 命令面板（CommandPalette.tsx，展示 + 检索 + 快捷键提示）
 * 3. 设置页的快捷键录制（ShortcutsSection.tsx）
 *
 * 约定：
 * - 命令 ID 稳定不变：改键按 ID 存 override，命令改名或调整顺序都不丢用户的键位
 * - when() 返回 false 时命令在面板隐藏、快捷键不生效（如未完成引导时禁用会话类命令）
 * - 键位的判定/展示/冲突/作用域全部在 shortcuts.ts，这里只负责「默认值 + override」的合并
 */
import { useChatStore } from '../stores/chat-store'
import { useSettingsStore } from '../stores/settings-store'
import { useUIStore } from '../stores/ui-store'
import { useVibeStore } from '../stores/vibe-store'
import { getVoiceController } from './voice-control'
import {
  formatShortcut as formatShortcutFor,
  sanitizeShortcutOverrides,
  shortcutMatches as matchesFor,
  type ShortcutBinding,
  type ShortcutEventLike,
  type ShortcutOverride,
} from './shortcuts'

export type CommandShortcut = ShortcutBinding

export interface CommandDef {
  id: string
  /** i18n key（commands.* 命名空间） */
  titleKey: string
  /** 搜索关键词（英文/拼音，标题之外的补充命中面） */
  keywords?: string[]
  shortcut?: CommandShortcut
  /** 当前是否可用；面板与快捷键共用同一判定 */
  when?: () => boolean
  run: () => void
}

const onboardingDone = () => useSettingsStore.getState().hasCompletedOnboarding

export const COMMANDS: CommandDef[] = [
  {
    id: 'palette.open',
    titleKey: 'commands.palette',
    keywords: ['command', 'palette', 'mingling', 'cmdk'],
    shortcut: { key: 'k' },
    run: () => useUIStore.getState().setCommandPaletteOpen(!useUIStore.getState().commandPaletteOpen),
  },
  {
    id: 'session.new',
    titleKey: 'commands.newSession',
    keywords: ['new', 'session', 'xinjian', 'create'],
    shortcut: { key: 'n' },
    when: onboardingDone,
    run: () => {
      const ui = useUIStore.getState()
      ui.setShowSkillStore(false)
      ui.setShowScheduledTasks(false)
      useChatStore.getState().createSession({ activate: true })
    },
  },
  {
    id: 'settings.open',
    titleKey: 'commands.openSettings',
    keywords: ['settings', 'preferences', 'shezhi'],
    shortcut: { key: ',' },
    run: () => useSettingsStore.getState().updateSettings({ showSettings: true }),
  },
  {
    id: 'sidebar.toggle',
    titleKey: 'commands.toggleSidebar',
    keywords: ['sidebar', 'cebianlan'],
    shortcut: { key: 'b' },
    when: onboardingDone,
    run: () => {
      const ui = useUIStore.getState()
      if (useVibeStore.getState().isVibeMode) ui.toggleVibeSidebar()
      else ui.toggleSidebar()
    },
  },
  {
    id: 'theme.toggle',
    titleKey: 'commands.toggleTheme',
    keywords: ['theme', 'dark', 'light', 'zhuti'],
    shortcut: { key: 'l', shift: true },
    run: () => {
      const s = useSettingsStore.getState()
      // system 跟随当前实际生效的暗色状态翻转，避免 system 下按了没反应
      const isDark =
        s.theme === 'dark' ||
        (s.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      s.updateSettings({ theme: isDark ? 'light' : 'dark' })
    },
  },
  {
    id: 'skillStore.open',
    titleKey: 'commands.openSkillStore',
    keywords: ['skill', 'store', 'jineng'],
    when: onboardingDone,
    run: () => useUIStore.getState().setShowSkillStore(true),
  },
  {
    id: 'scheduledTasks.open',
    titleKey: 'commands.openScheduledTasks',
    keywords: ['schedule', 'task', 'dingshi'],
    when: onboardingDone,
    run: () => useUIStore.getState().setShowScheduledTasks(true),
  },
  {
    id: 'voice.toggle',
    titleKey: 'commands.voiceToggle',
    keywords: ['voice', 'record', 'microphone', 'yuyin', 'luyin'],
    shortcut: { key: 'v', alt: true },
    // 没有输入框在场（按钮未挂载）时不可用：避免快捷键在无处可插字的地方启动录音
    when: () => getVoiceController() !== null,
    run: () => {
      const controller = getVoiceController()
      if (!controller) return
      if (controller.isRecording()) controller.stop()
      else controller.start()
    },
  },
]

/**
 * 默认值 + 用户改键的合并结果。
 * override 为 null 表示用户主动清除了这条命令的键位（命令本身仍在面板里）。
 */
export function resolveCommands(overrides?: Record<string, ShortcutOverride>): CommandDef[] {
  const table = sanitizeShortcutOverrides(overrides)
  if (Object.keys(table).length === 0) return COMMANDS
  return COMMANDS.map((command) => {
    if (!(command.id in table)) return command
    return { ...command, shortcut: table[command.id] ?? undefined }
  })
}

/** 按当前设置解析出的命令表（钩子、面板、设置页共用） */
export function currentCommands(): CommandDef[] {
  return resolveCommands(useSettingsStore.getState().shortcutOverrides)
}

/** 当前可用的命令列表（面板与快捷键共用；不传 overrides 时取设置里的当前改键） */
export function availableCommands(overrides?: Record<string, ShortcutOverride>): CommandDef[] {
  const resolved = overrides ? resolveCommands(overrides) : currentCommands()
  return [...resolved, ...listPluginCommands()].filter((c) => !c.when || c.when())
}

/** 写入/清除单条改键；undefined = 恢复该命令的默认键位 */
export function saveShortcutOverride(id: string, override: ShortcutOverride | undefined): void {
  const store = useSettingsStore.getState()
  const next = { ...sanitizeShortcutOverrides(store.shortcutOverrides) }
  if (override === undefined) delete next[id]
  else next[id] = override
  store.updateSettings({ shortcutOverrides: next })
}

/** 全部恢复默认 */
export function resetShortcutOverrides(): void {
  useSettingsStore.getState().updateSettings({ shortcutOverrides: {} })
}

export function isMacPlatform(): boolean {
  if (typeof window !== 'undefined' && window.clerkbox?.platform) {
    return window.clerkbox.platform === 'darwin'
  }
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
}

/** 键盘事件是否命中快捷键（mod = Ctrl 或 macOS Cmd；shift/alt 须精确一致） */
export function shortcutMatches(event: ShortcutEventLike, shortcut: CommandShortcut): boolean {
  return matchesFor(event, shortcut, isMacPlatform())
}

/** 快捷键的展示文案（mac 用符号，其余用 Ctrl+ 前缀） */
export function formatShortcut(shortcut: CommandShortcut): string {
  return formatShortcutFor(shortcut, isMacPlatform())
}

// ── 组合插件的斜杠命令（包命名空间，与内置命令表互不覆盖） ──

const pluginCommandRegistry = new Map<string, CommandDef>()

/** 注册一条插件命令；ID 已被内置命令或其它插件占用时抛错，绝不覆盖 */
export function registerPluginCommand(command: CommandDef): void {
  if (COMMANDS.some((existing) => existing.id === command.id) || pluginCommandRegistry.has(command.id)) {
    throw new Error(`command "${command.id}" is already registered`)
  }
  pluginCommandRegistry.set(command.id, command)
}

/** 撤销一条插件命令；未注册视为成功 */
export function unregisterPluginCommand(id: string): void {
  pluginCommandRegistry.delete(id)
}

export function listPluginCommands(): CommandDef[] {
  return [...pluginCommandRegistry.values()]
}

export function hasPluginCommand(id: string): boolean {
  return pluginCommandRegistry.has(id)
}
