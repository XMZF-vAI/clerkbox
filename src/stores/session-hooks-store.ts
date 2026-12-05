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
import type { SessionHookDefinition } from '../types/session-hooks'
import type { SessionHookErrorCode } from '../lib/session-hooks'

interface SessionHooksState {
  hooks: SessionHookDefinition[]
  /** 把持久化定义推回运行时（启动时调用一次） */
  hydrateRuntime: () => void
  saveHook: (raw: unknown) => void
  deleteHook: (id: string) => void
  grantConsent: (id: string) => void
  revokeConsent: (id: string) => void
  setEnabled: (id: string, enabled: boolean, workingDir: string) => { ok: true } | { ok: false; reason: SessionHookErrorCode }
}

function syncFromRuntime(): { hooks: SessionHookDefinition[] } {
  return { hooks: sessionHookRuntime.list() }
}

export const useSessionHooksStore = create<SessionHooksState>()(
  persist(
    (set, get) => ({
      hooks: [],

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
        sessionHookRuntime.upsert(raw)
        set(syncFromRuntime())
      },

      deleteHook: (id) => {
        sessionHookRuntime.remove(id)
        set(syncFromRuntime())
      },

      grantConsent: (id) => {
        sessionHookRuntime.grantConsent(id)
        set(syncFromRuntime())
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
