/**
 * 会话钩子定义的持久化（同意状态一并落盘）。
 *
 * 运行时（SessionHookRuntime）只持有内存态：重启后由 hydrateRuntime 把持久化的
 * 定义推回去。默认停用 + 无同意记录 = 任何事件都不会触发。
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { sharedStorage } from '../lib/shared-storage'
import { sessionHookRuntime } from '../lib/session-hook-host'
import { ipc, isWebUIMode } from '../lib/ipc-client'
import { usePluginStore } from './plugin-store'
import { useWorkspaceTrustStore } from './workspace-trust-store'
import type { SessionHookDefinition } from '../types/session-hooks'
import { hasSameSessionHookEntryPoint, type SessionHookErrorCode } from '../lib/session-hooks'

interface SessionHooksState {
  hooks: SessionHookDefinition[]
  desktopSyncFailed: boolean
  /** 把持久化定义推回运行时（启动时调用一次） */
  hydrateRuntime: () => void
  saveHook: (raw: unknown) => void
  savePluginHook: (raw: unknown, pluginId: string) => void
  deletePluginHook: (id: string, pluginId: string) => void
  removeUnregisteredPluginHooks: () => void
  deleteHook: (id: string) => void
  grantConsent: (reviewed: SessionHookDefinition) => boolean
  revokeConsent: (id: string) => void
  setEnabled: (id: string, enabled: boolean, workingDir: string) => { ok: true } | { ok: false; reason: SessionHookErrorCode }
}

function syncFromRuntime(): { hooks: SessionHookDefinition[] } {
  return { hooks: sessionHookRuntime.list() }
}

let desktopHookSyncQueue: Promise<void> = Promise.resolve()
let hydratingSessionHookRuntime = false

function hooksHydrated(): boolean {
  return useSessionHooksStore.persist.hasHydrated() && useWorkspaceTrustStore.persist.hasHydrated()
}

function setDesktopSyncFailed(desktopSyncFailed: boolean): void {
  if (useSessionHooksStore.getState().desktopSyncFailed !== desktopSyncFailed) {
    useSessionHooksStore.setState({ desktopSyncFailed })
  }
}

export function syncDesktopHooks(): Promise<void> {
  if (isWebUIMode) return Promise.resolve()
  if (!hooksHydrated()) return Promise.reject(new Error('desktop-hooks-not-hydrated'))
  const operation = desktopHookSyncQueue.catch(() => {}).then(async () => {
    hydratingSessionHookRuntime = true
    try {
      useSessionHooksStore.getState().hydrateRuntime()
    } finally {
      hydratingSessionHookRuntime = false
    }
    await ipc.syncDesktopSessionHooks({
      hooks: sessionHookRuntime.listAvailable(),
      trustedDirectories: useWorkspaceTrustStore.getState().trustedDirectories,
    })
  }).then(() => {
    setDesktopSyncFailed(false)
  }, (error) => {
    setDesktopSyncFailed(true)
    throw error
  })
  desktopHookSyncQueue = operation
  return operation
}

const publishHooks = () => {
  if (hooksHydrated()) void syncDesktopHooks().catch((error) => console.error('[session-hooks] sync failed:', error))
}

export const useSessionHooksStore = create<SessionHooksState>()(
  persist(
    (set, get) => ({
      hooks: [],
      desktopSyncFailed: false,

      hydrateRuntime: () => {
        for (const hook of get().hooks) {
          try {
            sessionHookRuntime.upsert(hook)
          } catch (error) {
            console.error('[session-hooks] hydrate failed:', error)
          }
        }
        set(syncFromRuntime())
      },

      saveHook: (raw) => {
        const hook = raw as Partial<SessionHookDefinition> | null
        if (hook?.pluginId || (hook?.id && sessionHookRuntime.get(hook.id)?.pluginId)) throw new Error('plugin-hook-read-only')
        const previous = typeof hook?.id === 'string' ? sessionHookRuntime.get(hook.id) : undefined
        sessionHookRuntime.upsert({ ...hook, enabled: previous?.enabled ?? false, consentedAt: previous?.consentedAt })
        set(syncFromRuntime())
      },

      savePluginHook: (raw, pluginId) => {
        const hook = raw as Partial<SessionHookDefinition> | null
        if (!hook?.id?.startsWith('plugin-') || !pluginId) throw new Error('invalid-plugin-hook')
        const previous = sessionHookRuntime.get(hook.id)
        if (previous && previous.pluginId !== pluginId) throw new Error('plugin-hook-conflict')
        sessionHookRuntime.upsert({ ...hook, pluginId, enabled: previous?.enabled ?? false, consentedAt: previous?.consentedAt })
        set(syncFromRuntime())
      },

      deletePluginHook: (id, pluginId) => {
        if (sessionHookRuntime.get(id)?.pluginId === pluginId) sessionHookRuntime.remove(id)
        set(syncFromRuntime())
      },

      removeUnregisteredPluginHooks: () => {
        const available = new Set(sessionHookRuntime.listAvailable().map((hook) => hook.id))
        for (const hook of sessionHookRuntime.list()) {
          if (hook.pluginId && !available.has(hook.id)) sessionHookRuntime.remove(hook.id)
        }
        set(syncFromRuntime())
      },

      deleteHook: (id) => {
        if (sessionHookRuntime.get(id)?.pluginId) throw new Error('plugin-hook-read-only')
        sessionHookRuntime.remove(id)
        set(syncFromRuntime())
      },

      grantConsent: (reviewed) => {
        const current = sessionHookRuntime.get(reviewed.id)
        if (!current || current.consentedAt !== reviewed.consentedAt || !hasSameSessionHookEntryPoint(current, reviewed)) return false
        sessionHookRuntime.grantConsent(reviewed.id)
        set(syncFromRuntime())
        return true
      },

      revokeConsent: (id) => {
        sessionHookRuntime.revokeConsent(id)
        set(syncFromRuntime())
      },

      setEnabled: (id, enabled, workingDir) => {
        const result = sessionHookRuntime.setEnabled(id, enabled, { workingDir })
        set(syncFromRuntime())
        return result.ok ? { ok: true } : { ok: false, reason: result.reason }
      },
    }),
    {
      name: 'clerkbox-session-hooks',
      storage: sharedStorage,
      partialize: (state) => ({ hooks: state.hooks }),
    }
  )
)

useSessionHooksStore.subscribe((state, previous) => {
  if (!hydratingSessionHookRuntime && state.hooks !== previous.hooks) publishHooks()
})
usePluginStore.subscribe((state, previous) => {
  if (state.installed !== previous.installed) publishHooks()
})
useSessionHooksStore.persist.onFinishHydration(() => {
  hydratingSessionHookRuntime = true
  try {
    useSessionHooksStore.getState().hydrateRuntime()
  } finally {
    hydratingSessionHookRuntime = false
  }
  publishHooks()
})
useWorkspaceTrustStore.subscribe((state, previous) => {
  if (state.trustedDirectories !== previous.trustedDirectories) {
    sessionHookRuntime.cancelUntrusted()
    publishHooks()
  }
})
useWorkspaceTrustStore.persist.onFinishHydration(publishHooks)
