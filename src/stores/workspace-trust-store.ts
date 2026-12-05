/**
 * 工作区信任清单（持久化）。会话钩子只在被信任的工作目录里才允许执行。
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { sharedStorage } from '../lib/shared-storage'
import { addTrustedDirectory, isTrustedDirectory, removeTrustedDirectory } from '../lib/workspace-trust'

interface WorkspaceTrustState {
  trustedDirectories: string[]
  trust: (dir: string) => void
  revoke: (dir: string) => void
  isTrusted: (dir: string) => boolean
}

export const useWorkspaceTrustStore = create<WorkspaceTrustState>()(
  persist(
    (set, get) => ({
      trustedDirectories: [],
      trust: (dir) => set((state) => ({ trustedDirectories: addTrustedDirectory(state.trustedDirectories, dir) })),
      revoke: (dir) => set((state) => ({ trustedDirectories: removeTrustedDirectory(state.trustedDirectories, dir) })),
      isTrusted: (dir) => isTrustedDirectory(get().trustedDirectories, dir),
    }),
    {
      name: 'clerkbox-workspace-trust',
      storage: sharedStorage,
      partialize: (state) => ({ trustedDirectories: state.trustedDirectories }),
    }
  )
)
