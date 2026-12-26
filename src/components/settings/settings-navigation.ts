import { BarChart3, Cpu, FolderKanban, Info, Keyboard, MessageSquare, Package, Palette, Plug, Server, Settings, User, Webhook, Wrench } from 'lucide-react'

export const SETTINGS_GROUPS = [
  { key: 'app', tabs: ['general', 'projects', 'appearance', 'shortcuts'] },
  { key: 'agent', tabs: ['api', 'agent', 'mcp', 'plugins', 'hooks', 'documentTools', 'workspaceTargets'] },
  { key: 'data', tabs: ['usage', 'account', 'about'] },
] as const

export type SettingsTab = typeof SETTINGS_GROUPS[number]['tabs'][number]
export const SETTINGS_TABS: SettingsTab[] = SETTINGS_GROUPS.flatMap(({ tabs }) => [...tabs])

export const SETTINGS_ICONS = {
  general: Settings,
  projects: FolderKanban,
  appearance: Palette,
  shortcuts: Keyboard,
  api: Cpu,
  agent: MessageSquare,
  mcp: Plug,
  plugins: Package,
  hooks: Webhook,
  documentTools: Wrench,
  workspaceTargets: Server,
  usage: BarChart3,
  account: User,
  about: Info,
} satisfies Record<SettingsTab, typeof Settings>
