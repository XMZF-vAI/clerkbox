/**
 * 启动引导：等持久化水合完成后，把已安装的插件包重新注册、把钩子定义推回运行时。
 *
 * 动态 import plugin-host 是刻意的：它会静态依赖 mcp-store（插件 MCP 服务器要跟着同步），
 * 而本模块又是从 mcp-store 的 initMcp 里调用的，静态引入会成环。
 */
import { usePluginStore } from '../stores/plugin-store'
import { useSessionHooksStore } from '../stores/session-hooks-store'

function restorePlugins(): void {
  void import('./plugin-host')
    .then((module) => module.restoreInstalledPlugins())
    .catch((error) => console.error('[plugin-bootstrap] restore failed:', error))
}

export function bootstrapPluginsAndHooks(): void {
  const run = () => {
    restorePlugins()
    try {
      useSessionHooksStore.getState().hydrateRuntime()
    } catch (error) {
      console.error('[plugin-bootstrap] hook hydration failed:', error)
    }
  }
  const persist = usePluginStore.persist
  if (!persist || persist.hasHydrated()) {
    run()
    return
  }
  persist.onFinishHydration(run)
}
