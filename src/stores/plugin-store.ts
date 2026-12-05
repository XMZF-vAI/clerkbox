/**
 * 组合插件的持久化状态。
 *
 * `installed` 记录包 ID / 版本 / 来源 / 组件与授权，重启后据此重新注册；
 * `mcpServers` 是「当前已注册的插件 MCP 服务器」，注册与撤销直接改它，
 * 由 mcp-store 合并进主进程同步列表。
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { sharedStorage } from '../lib/shared-storage'
import type { McpServerConfig } from '../types/ipc'
import type { InstalledPlugin } from '../types/plugin'

interface PluginState {
  installed: InstalledPlugin[]
  mcpServers: McpServerConfig[]
  setInstalled: (plugins: InstalledPlugin[]) => void
  upsertInstalled: (plugin: InstalledPlugin) => void
  removeInstalled: (id: string) => void
  setMcpServers: (servers: McpServerConfig[]) => void
}

export const usePluginStore = create<PluginState>()(
  persist(
    (set) => ({
      installed: [],
      mcpServers: [],
      setInstalled: (plugins) => set({ installed: plugins }),
      upsertInstalled: (plugin) =>
        set((state) => {
          const index = state.installed.findIndex((item) => item.id === plugin.id)
          if (index === -1) return { installed: [...state.installed, plugin] }
          const installed = [...state.installed]
          installed[index] = plugin
          return { installed }
        }),
      removeInstalled: (id) =>
        set((state) => ({ installed: state.installed.filter((plugin) => plugin.id !== id) })),
      setMcpServers: (servers) => set({ mcpServers: servers }),
    }),
    {
      name: 'clerkbox-plugins',
      storage: sharedStorage,
      // mcpServers 是运行时注册态：重启后由 restore 流程按 installed 重建，不落盘
      partialize: (state) => ({ installed: state.installed }),
    }
  )
)
