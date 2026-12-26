/**
 * 项目存储与 IPC（主进程）
 *
 * 持久化：<userData>/projects.json（tmp + rename 原子写），不依赖 SQLite / JSON 聊天引擎内部表结构。
 * 会话与项目的绑定通过会话行 JSON 内的 project_id 字段表达（sessions.data 整行合并，无需建表迁移）。
 *
 * 红线：
 * - 删除项目默认只是软删除（deleted=true），恢复后原会话仍归在该项目下；
 * - 任何项目操作都绝不删除用户的源文件夹；数据清理仅限会话记录与 ClerkBox 自建的 .clerkbox/memory 目录，
 *   且仅限已软删除项目并需精确输入「删除」。
 */

import * as fs from 'fs'
import * as path from 'path'
import type {
  ClerkBoxProject,
  ProjectPurgeDataInput,
  ProjectPurgeDataResult,
  ProjectSaveInput,
  ProjectSaveResult,
  ProjectSummary,
} from '../src/types/project'
import {
  makeProjectId,
  normalizeProjectRoots,
  normalizeSlashes,
  pathBasename,
  planLegacyProjectMigration,
  primaryRootPath,
  projectRootPaths,
  sameProjectPath,
  sameRootPathSet,
  uniqueProjectName,
} from '../src/lib/project-model'
import { workspaceTargets } from './workspace-targets'

export interface ProjectChatStoreLike {
  getAllSessions(): Promise<Array<Record<string, any>>>
  createSession(row: Record<string, unknown>): Promise<void>
  deleteSession(id: string): Promise<void>
  getMessages(sessionId: string): Promise<Array<Record<string, unknown>>>
}

interface ProjectsFileData {
  version: 1
  migratedLegacyWorkDirs: boolean
  projects: ClerkBoxProject[]
}

export class ProjectService {
  private projects: ClerkBoxProject[] = []
  private loaded = false
  private readyPromise: Promise<void> | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly options: {
      filePath: string
      chatStore: ProjectChatStoreLike
      now?: () => number
    },
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }

  private enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await this.ensureReady()
      return task()
    })
    this.queue = run.catch(() => undefined)
    return run
  }

  private ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.initialize().catch((error) => {
        this.readyPromise = null
        throw error
      })
    }
    return this.readyPromise
  }

  private loadFile(): ProjectsFileData | null {
    try {
      if (!fs.existsSync(this.options.filePath)) return null
      const parsed: unknown = JSON.parse(fs.readFileSync(this.options.filePath, 'utf-8'))
      if (!parsed || typeof parsed !== 'object') return null
      const raw = parsed as Partial<ProjectsFileData>
      if (!Array.isArray(raw.projects)) return null
      const projects = raw.projects.filter(isValidStoredProject).map(normalizeStoredProject)
      return {
        version: 1,
        migratedLegacyWorkDirs: raw.migratedLegacyWorkDirs === true,
        projects,
      }
    } catch (error) {
      console.error('[project-store] failed to read projects.json:', error)
      return null
    }
  }

  private persist(): void {
    const dir = path.dirname(this.options.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const payload: ProjectsFileData = {
      version: 1,
      migratedLegacyWorkDirs: true,
      projects: this.projects,
    }
    const tmp = `${this.options.filePath}.tmp-${process.pid}`
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeSync(fd, Buffer.from(JSON.stringify(payload, null, 2), 'utf-8'))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, this.options.filePath)
  }

  private async initialize(): Promise<void> {
    if (this.loaded) return
    const data = this.loadFile()
    this.projects = data?.projects ?? []

    if (!data?.migratedLegacyWorkDirs) {
      // 首次升级到「项目制」：把已有按 workingDir 分组的会话一次性归入同名/唯一名项目。
      // 保留原 updated_at，不打扰会话最近活跃排序；迁移失败不标记完成，下次启动可重试。
      try {
        const rows = await this.options.chatStore.getAllSessions()
        const now = this.now()
        let seq = 0
        const legacyRows = rows.filter((r) => typeof r.id === 'string') as unknown as import('../src/lib/project-model').LegacySessionLike[]
        const plan = planLegacyProjectMigration(legacyRows, now, () => `${makeProjectId(now)}-${(seq++).toString(36)}`)
        this.projects.push(...plan.projects)
        if (plan.assignments.length > 0 || plan.projects.length > 0) {
          const assignmentMap = new Map(plan.assignments.map((a) => [a.sessionId, a.projectId]))
          for (const row of rows) {
            const pid = typeof row.id === 'string' ? assignmentMap.get(row.id) : undefined
            if (pid) {
              await this.options.chatStore.createSession({ ...row, project_id: pid })
            }
          }
        }
        this.persist()
      } catch (error) {
        // 迁移失败时不阻塞启动；已读到的项目仍可用，下次启动重试迁移
        console.error('[project-store] legacy migration failed:', error)
      }
    } else {
      this.loaded = true
    }
    this.loaded = true
  }

  async listProjects(): Promise<ClerkBoxProject[]> {
    await this.ensureReady()
    return this.projects.map(cloneProject)
  }

  async getProject(id: string | null | undefined): Promise<ClerkBoxProject | null> {
    if (!id) return null
    await this.ensureReady()
    const found = this.projects.find((p) => p.id === id)
    return found ? cloneProject(found) : null
  }

  async listSummaries(): Promise<ProjectSummary[]> {
    await this.ensureReady()
    const rows = await this.options.chatStore.getAllSessions()
    const stats = new Map<string, { count: number; lastActiveAt: number }>()
    for (const row of rows) {
      const pid = typeof row.project_id === 'string' ? row.project_id : ''
      if (!pid) continue
      const updatedAt = typeof row.updated_at === 'number' ? row.updated_at : 0
      const prev = stats.get(pid)
      if (prev) {
        prev.count += 1
        prev.lastActiveAt = Math.max(prev.lastActiveAt, updatedAt)
      } else {
        stats.set(pid, { count: 1, lastActiveAt: updatedAt })
      }
    }
    return this.projects.map((project) => ({
      project: cloneProject(project),
      sessionCount: stats.get(project.id)?.count ?? 0,
      lastActiveAt: stats.get(project.id)?.lastActiveAt ?? project.updatedAt,
    }))
  }

  saveProject(input: ProjectSaveInput): Promise<ProjectSaveResult> {
    return this.enqueue(() => this.saveProjectInner(input))
  }

  private saveProjectInner(input: ProjectSaveInput): ProjectSaveResult {
    if (!input || !Array.isArray(input.roots)) {
      return { ok: false, code: 'INVALID_INPUT', error: '源文件夹列表格式无效' }
    }
    if (input.roots.length > 32) {
      return { ok: false, code: 'INVALID_INPUT', error: '单个项目的源文件夹不能超过 32 个' }
    }
    const existingProject = input.id ? this.projects.find((p) => p.id === input.id) : undefined
    const targetId = normalizeTargetId(input.targetId !== undefined ? input.targetId : existingProject?.targetId)
    const resolvedRoots: string[] = []
    for (const raw of input.roots) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      if (targetId) {
        // 非本机目标（WSL/SSH）：目录属于目标环境自己的命名空间，不做本机 path.resolve 与 existsSync 校验
        const remotePath = normalizeSlashes(raw.trim())
        if (remotePath === '/' || remotePath.length > 4096) {
          return { ok: false, code: 'INVALID_INPUT', error: `远程源文件夹路径无效：${raw.trim()}` }
        }
        if (!resolvedRoots.some((r) => sameProjectPath(r, remotePath))) resolvedRoots.push(remotePath)
        continue
      }
      const resolved = path.resolve(raw.trim())
      try {
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return { ok: false, code: 'INVALID_INPUT', error: `文件夹不存在或不可访问：${resolved}` }
        }
      } catch {
        return { ok: false, code: 'INVALID_INPUT', error: `无法读取文件夹：${resolved}` }
      }
      if (!resolvedRoots.some((r) => sameProjectPath(r, resolved))) resolvedRoots.push(resolved)
    }

    const roots = normalizeProjectRoots(resolvedRoots, input.primaryRoot ?? undefined)
    const rootPaths = roots.map((r) => r.path)
    // 不同设备上的同名字符串路径互不相同，源目录去重只在同一 targetId 内进行
    const activeProjects = this.projects.filter((p) => !p.deleted && normalizeTargetId(p.targetId) === targetId)

    if (input.id) {
      const target = this.projects.find((p) => p.id === input.id)
      if (!target) return { ok: false, code: 'NOT_FOUND', error: '项目不存在或已被删除' }
      if (rootPaths.length > 0) {
        const conflict = activeProjects.find((p) => p.id !== target.id && p.roots.length > 0 && sameRootPathSet(projectRootPaths(p), rootPaths))
        if (conflict) {
          return { ok: false, code: 'DUPLICATE_ROOTS', error: `这些源文件夹已属于项目「${conflict.name}」`, existingProject: cloneProject(conflict) }
        }
      }
      const hasNameInput = typeof input.name === 'string'
      const rawName = typeof input.name === 'string' ? input.name.trim() : ''
      const primary = primaryRootPath({ roots }) || ''
      const autoName = primary ? pathBasename(primary) : ''
      const nameOverridden = hasNameInput
        ? (rawName ? (autoName ? rawName !== autoName : true) : false)
        : target.nameOverridden
      const baseName = hasNameInput && rawName
        ? rawName
        : (!target.nameOverridden && autoName ? autoName : (target.name || autoName || '项目'))
      target.name = uniqueProjectName(baseName, activeProjects.map((p) => p.name), target.id, activeProjects)
      target.nameOverridden = nameOverridden
      target.roots = roots
      target.targetId = targetId
      if (typeof input.pinned === 'boolean') target.pinned = input.pinned
      target.updatedAt = this.now()
      this.persist()
      return { ok: true, project: cloneProject(target) }
    }

    if (rootPaths.length > 0) {
      const duplicate = activeProjects.find((p) => p.roots.length > 0 && sameRootPathSet(projectRootPaths(p), rootPaths))
      if (duplicate) {
        return { ok: false, code: 'DUPLICATE_ROOTS', error: `已存在包含相同源文件夹的项目「${duplicate.name}」`, existingProject: cloneProject(duplicate) }
      }
      const deletedMatch = this.projects.find((p) => p.deleted && p.roots.length > 0 && sameRootPathSet(projectRootPaths(p), rootPaths))
      if (deletedMatch) {
        return { ok: false, code: 'MATCHES_DELETED', error: `已存在相同源文件夹的已移除项目「${deletedMatch.name}」，可直接恢复`, deletedProject: cloneProject(deletedMatch) }
      }
    }

    const primary = primaryRootPath({ roots }) || ''
    const autoName = primary ? pathBasename(primary) : '新项目'
    const rawName = typeof input.name === 'string' ? input.name.trim() : ''
    const now = this.now()
    const minPosition = this.projects.length > 0 ? Math.min(...this.projects.map((p) => p.position)) : 0
    const project: ClerkBoxProject = {
      id: makeProjectId(now),
      name: uniqueProjectName(rawName || autoName, activeProjects.map((p) => p.name)),
      nameOverridden: Boolean(rawName && rawName !== autoName),
      roots,
      targetId,
      position: minPosition - 1,
      pinned: input.pinned === true,
      deleted: false,
      createdAt: now,
      updatedAt: now,
    }
    this.projects.unshift(project)
    this.persist()
    return { ok: true, project: cloneProject(project) }
  }

  deleteProject(id: string): Promise<{ ok: boolean; error?: string; project?: ClerkBoxProject }> {
    return this.enqueue(() => {
      const target = this.projects.find((p) => p.id === id)
      if (!target) return { ok: false, error: '项目不存在' }
      target.deleted = true
      target.pinned = false
      target.updatedAt = this.now()
      this.persist()
      return { ok: true, project: cloneProject(target) }
    })
  }

  restoreProject(id: string): Promise<{ ok: boolean; error?: string; project?: ClerkBoxProject }> {
    return this.enqueue(() => {
      const target = this.projects.find((p) => p.id === id)
      if (!target) return { ok: false, error: '项目不存在' }
      const activeProjects = this.projects.filter((p) => !p.deleted && p.id !== id)
      target.deleted = false
      target.name = uniqueProjectName(target.name, activeProjects.map((p) => p.name), target.id, activeProjects)
      const minPosition = activeProjects.length > 0 ? Math.min(...activeProjects.map((p) => p.position)) : 0
      target.position = minPosition - 1
      target.updatedAt = this.now()
      this.persist()
      return { ok: true, project: cloneProject(target) }
    })
  }

  reorderProjects(orderedIds: string[]): Promise<{ ok: boolean }> {
    return this.enqueue(() => {
      if (Array.isArray(orderedIds)) {
        const positions = new Map(orderedIds.map((id, index) => [id, index]))
        for (const p of this.projects) {
          const next = positions.get(p.id)
          if (next !== undefined) p.position = next
        }
        this.persist()
      }
      return { ok: true }
    })
  }

  /**
   * 把会话移入项目（projectId=null 表示移回「任务（未归类）」）。
   * - 未开始会话（0 条消息）：cwd 跟随新项目主目录；
   * - 已开始会话：cwd 固定不动，仅改 project_id；若其 cwd 不在项目源目录中，自动补为非主目录源。
   */
  moveSessionToProject(sessionId: string, projectId: string | null): Promise<{ ok: boolean; error?: string }> {
    return this.enqueue(async () => {
      if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: '无效的会话 id' }
      const targetProject = projectId ? this.projects.find((p) => p.id === projectId) : null
      if (projectId && (!targetProject || targetProject.deleted)) return { ok: false, error: '目标项目不存在或已移除' }

      const rows = await this.options.chatStore.getAllSessions()
      const row = rows.find((r) => r.id === sessionId)
      if (!row) return { ok: false, error: '会话尚未落库或不存在' }

      const messages = await this.options.chatStore.getMessages(sessionId)
      const nextRow: Record<string, unknown> = { ...row, project_id: projectId ?? null }
      if (targetProject) {
        if (messages.length === 0) {
          const primary = primaryRootPath(targetProject)
          if (primary) nextRow.working_dir = primary
        } else {
          const cwd = typeof row.working_dir === 'string' && row.working_dir.trim() ? row.working_dir : ''
          // 仅本机项目把会话原 cwd 补为附加目录；非本机目标保持自己的命名空间
          if (!targetProject.targetId && cwd && !targetProject.roots.some((r) => sameProjectPath(r.path, cwd))) {
            targetProject.roots = [...targetProject.roots, { path: cwd, isPrimary: false }]
            targetProject.updatedAt = this.now()
          }
        }
      }
      workspaceTargets.setSessionTarget(sessionId, targetProject?.targetId ?? undefined)
      await this.options.chatStore.createSession(nextRow)
      if (targetProject) this.persist()
      return { ok: true }
    })
  }

  purgeProjectData(input: ProjectPurgeDataInput): Promise<ProjectPurgeDataResult> {
    return this.enqueue(async () => {
      const target = input && typeof input.projectId === 'string' ? this.projects.find((p) => p.id === input.projectId) : undefined
      if (!target) return { ok: false, error: '项目不存在' }
      if (!target.deleted) return { ok: false, error: '只能清理已移除（软删除）的项目，请先移除项目' }
      if (input.confirmText !== '删除') return { ok: false, error: '请输入「删除」以确认' }
      if (!input.deleteSessions && !input.deleteMemory) return { ok: false, error: '请至少勾选一项要清理的数据' }

      let deletedSessions = 0
      if (input.deleteSessions) {
        const rows = await this.options.chatStore.getAllSessions()
        for (const row of rows) {
          if (row.project_id === target.id && typeof row.id === 'string') {
            await this.options.chatStore.deleteSession(row.id)
            deletedSessions++
          }
        }
      }

      let removedMemoryDirs = 0
      if (input.deleteMemory) {
        for (const rootPath of projectRootPaths(target)) {
          if (!rootPath || typeof rootPath !== 'string') continue
          const clerkDir = path.join(rootPath, '.clerkbox')
          const memDir = path.join(clerkDir, 'memory')
          // 多重防线：只删 <root>/.clerkbox/memory，绝不触碰源目录本身
          if (path.basename(memDir) !== 'memory' || path.basename(path.dirname(memDir)) !== '.clerkbox') continue
          if (!sameProjectPath(path.dirname(memDir), path.join(rootPath, '.clerkbox'))) continue
          try {
            if (fs.existsSync(memDir)) {
              fs.rmSync(memDir, { recursive: true, force: true })
              removedMemoryDirs++
            }
          } catch (error) {
            console.warn('[project-store] failed to remove project memory dir:', memDir, error)
          }
        }
      }
      return { ok: true, deletedSessions, removedMemoryDirs }
    })
  }
}

function normalizeTargetId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && value.trim() !== 'local' ? value.trim() : null
}

function isValidStoredProject(value: unknown): value is ClerkBoxProject {
  return !!value && typeof value === 'object' && typeof (value as ClerkBoxProject).id === 'string'
}

function normalizeStoredProject(p: ClerkBoxProject): ClerkBoxProject {
  return {
    id: p.id,
    name: typeof p.name === 'string' && p.name ? p.name : '项目',
    nameOverridden: p.nameOverridden === true,
    roots: normalizeProjectRoots(projectRootPaths(p), primaryRootPath(p)),
    targetId: normalizeTargetId(p.targetId),
    position: typeof p.position === 'number' && Number.isFinite(p.position) ? p.position : 0,
    pinned: p.pinned === true,
    deleted: p.deleted === true,
    createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
    updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
  }
}

function cloneProject(p: ClerkBoxProject): ClerkBoxProject {
  return { ...p, roots: p.roots.map((r) => ({ ...r })) }
}

let sharedProjectService: ProjectService | null = null

export function getProjectService(): ProjectService | null {
  return sharedProjectService
}

export function registerProjectIpcHandlers(
  ipcMainLike: { handle: (channel: string, listener: (event: unknown, ...args: any[]) => any) => unknown },
  chatStore: ProjectChatStoreLike,
  filePath: string,
): ProjectService {
  const service = new ProjectService({ filePath, chatStore })
  sharedProjectService = service
  // 立即触发一次初始化，确保启动迁移在后台尽早完成
  void service.listProjects().catch((e) => console.error('[project-store] initial load failed:', e))

  const handle = (channel: string, fn: (...args: any[]) => unknown) => {
    ipcMainLike.handle(channel, (_event, ...args: any[]) => fn(...args))
  }
  handle('projectList', () => service.listProjects())
  handle('projectListSummaries', () => service.listSummaries())
  handle('projectSave', (input: ProjectSaveInput) => service.saveProject(input))
  handle('projectDelete', (id: string) => service.deleteProject(id))
  handle('projectRestore', (id: string) => service.restoreProject(id))
  handle('projectReorder', (orderedIds: string[]) => service.reorderProjects(orderedIds))
  handle('projectMoveSession', (sessionId: string, projectId: string | null) => service.moveSessionToProject(sessionId, projectId))
  handle('projectPurgeData', (input: ProjectPurgeDataInput) => service.purgeProjectData(input))
  return service
}
