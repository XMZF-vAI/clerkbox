/**
 * 启动引导：等持久化水合完成后，把已安装的插件包重新注册、把钩子定义推回运行时。
 *
 * 动态 import plugin-host 是刻意的：它会静态依赖 mcp-store（插件 MCP 服务器要跟着同步），
 * 而本模块又是从 mcp-store 的 initMcp 里调用的，静态引入会成环。
 */
import { usePluginStore } from '../stores/plugin-store'
import { syncDesktopHooks, useSessionHooksStore } from '../stores/session-hooks-store'
import { useWorkspaceTrustStore } from '../stores/workspace-trust-store'

function afterHydration(persist: { hasHydrated(): boolean; onFinishHydration(listener: () => void): () => void }): Promise<void> {
  if (persist.hasHydrated()) return Promise.resolve()
  return new Promise((resolve) => {
    let unsubscribe: () => void = () => {}
    unsubscribe = persist.onFinishHydration(() => {
      unsubscribe()
      resolve()
    })
  })
}

let bootstrapTask: Promise<void> | undefined

export function bootstrapPluginsAndHooks(): void {
  if (bootstrapTask) return
  bootstrapTask = Promise.all([
    afterHydration(usePluginStore.persist),
    afterHydration(useSessionHooksStore.persist),
    afterHydration(useWorkspaceTrustStore.persist),
  ]).then(async () => {
    useSessionHooksStore.getState().hydrateRuntime()
    const module = await import('./plugin-host')
    await module.restoreInstalledPlugins()
    await syncDesktopHooks()
  }).catch((error) => {
    bootstrapTask = undefined
    console.error('[plugin-bootstrap] plugin/hook restore failed:', error)
  })
}
