import { create } from 'zustand'
import { ipc } from '../lib/ipc-client'
import { primaryRootPath } from '../lib/project-model'
import type { ClerkBoxProject, ProjectSaveInput, ProjectSaveResult } from '../types/project'
import { useChatStore } from './chat-store'

interface ProjectState {
  projects: ClerkBoxProject[]
  loaded: boolean
  loading: boolean
  lastError?: string
  initialized: boolean

  init: () => Promise<void>
  refresh: () => Promise<void>
  saveProject: (input: ProjectSaveInput) => Promise<ProjectSaveResult>
  deleteProject: (id: string) => Promise<{ ok: boolean; error?: string }>
  restoreProject: (id: string) => Promise<{ ok: boolean; error?: string }>
  reorderProjects: (orderedIds: string[]) => Promise<void>
  moveSessionToProject: (sessionId: string, projectId: string | null) => Promise<{ ok: boolean; error?: string }>
  createSessionInProject: (projectId: string | null, title?: string) => string
}

/** 活动项目在前：置顶优先，再按 position，再按最近更新 */
export function sortProjectsForSidebar(projects: ClerkBoxProject[]): ClerkBoxProject[] {
  return [...projects].sort((a, b) => {
    if (a.deleted !== b.deleted) return a.deleted ? 1 : -1
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.position !== b.position) return a.position - b.position
    return b.updatedAt - a.updatedAt
  })
}

export const useProjectStore = create<ProjectState>()((set, get) => ({
  projects: [],
  loaded: false,
  loading: false,
  lastError: undefined,
  initialized: false,

  init: async () => {
    if (get().initialized) return
    set({ initialized: true })
    await get().refresh()
  },

  refresh: async () => {
    if (get().loading) return
    set({ loading: true })
    try {
      const projects = await ipc.projectList()
      set({ projects: Array.isArray(projects) ? projects : [], loaded: true, lastError: undefined })
    } catch (error) {
      set({ lastError: error instanceof Error ? error.message : String(error) })
    } finally {
      set({ loading: false })
    }
  },

  saveProject: async (input) => {
    const result = await ipc.projectSave(input)
    if (result.ok) await get().refresh()
    return result
  },

  deleteProject: async (id) => {
    const res = await ipc.projectDelete(id)
    if (res.ok) await get().refresh()
    return res
  },

  restoreProject: async (id) => {
    const res = await ipc.projectRestore(id)
    if (res.ok) await get().refresh()
    return res
  },

  reorderProjects: async (orderedIds) => {
    const pos = new Map(orderedIds.map((id, i) => [id, i]))
    set((state) => ({
      projects: state.projects.map((p) => (pos.has(p.id) ? { ...p, position: pos.get(p.id)! } : p)),
    }))
    await ipc.projectReorder(orderedIds).catch(() => undefined)
    await get().refresh()
  },

  moveSessionToProject: async (sessionId, projectId) => {
    const target = projectId ? get().projects.find((p) => p.id === projectId && !p.deleted) : undefined
    if (projectId && !target) return { ok: false, error: '目标项目不存在或已移除' }
    const session = useChatStore.getState().sessions.find((s) => s.id === sessionId)
    const pristine = !!session && session.messages.length === 0
    const primary = primaryRootPath(target)
    // 先更新本地内存（未落库的 pristine 会话不落 DB，首条消息时一并写入）
    useChatStore.getState().setSessionProject(sessionId, projectId, target && pristine ? (primary ?? undefined) : undefined)
    void ipc.workspaceSetSessionTarget(sessionId, target?.targetId ?? null).catch(() => undefined)
    try {
      const res = await ipc.projectMoveSession(sessionId, projectId)
      // pristine 会话尚未写库时主进程返回「尚未落库」，属于正常情况，不算失败
      if (!res.ok && res.error && !res.error.includes('尚未落库')) {
        return { ok: false, error: res.error }
      }
    } catch (error) {
      // WebUI 远程被黑名单拒绝时本地态仍保持，下次同步按服务端为准
      if (session?.messages.length) {
        await useChatStore.getState().syncFromDb()
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    await get().refresh()
    return { ok: true }
  },

  createSessionInProject: (projectId, title) => {
    const target = projectId ? get().projects.find((p) => p.id === projectId && !p.deleted) : undefined
    const effectiveProjectId = target ? target.id : null
    const workingDir = primaryRootPath(target) ?? undefined
    const sessionId = useChatStore.getState().createSession({
      activate: true,
      projectId: effectiveProjectId,
      ...(workingDir ? { workingDir } : {}),
      ...(title ? { title } : {}),
    })
    void ipc.workspaceSetSessionTarget(sessionId, target?.targetId ?? null).catch(() => undefined)
    return sessionId
  },
}))

/** 非组件环境（如 use-agent 端口解析）同步查找会话所属项目 */
export function findSessionProject(projectId: string | null | undefined): ClerkBoxProject | null {
  if (!projectId) return null
  return useProjectStore.getState().projects.find((p) => p.id === projectId && !p.deleted) ?? null
}
