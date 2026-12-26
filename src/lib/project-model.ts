import type { ClerkBoxProject, ProjectRoot } from '../types/project'
import { isSideSessionRow } from './selection-quote'

/** 路径是否按 Windows 语义比较（盘符 / UNC，或当前进程在 Windows 且非 POSIX 绝对路径） */
function isWindowsPathStyle(p: string): boolean {
  const trimmed = p.trim()
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true
  if (/^(\\\\|\/\/)[^/\\]+/.test(trimmed)) return true
  if (trimmed.startsWith('/')) return false
  return typeof process !== 'undefined' && process.platform === 'win32'
}

/** 统一分隔符并去掉尾部多余斜杠（根目录 '/' 或 'C:/' 保留） */
export function normalizeSlashes(input: string): string {
  let s = input.trim().replace(/\\/g, '/')
  const isUnc = s.startsWith('//')
  s = s.replace(/\/{2,}/g, '/')
  if (isUnc && !s.startsWith('//')) s = `/${s}`
  while (s.length > 1 && !/^[a-zA-Z]:\/$/.test(s) && s.endsWith('/')) {
    s = s.slice(0, -1)
  }
  return s
}

/** 比较用规范化键（Windows 不区分大小写，统一小写斜杠） */
export function projectPathKey(input: string): string {
  const normalized = normalizeSlashes(input)
  return isWindowsPathStyle(input) ? normalized.toLowerCase() : normalized
}

export function sameProjectPath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || !a.trim() || !b.trim()) return false
  return projectPathKey(a) === projectPathKey(b)
}

export function sameRootPathSet(a: string[], b: string[]): boolean {
  const setA = new Set(a.map(projectPathKey))
  const setB = new Set(b.map(projectPathKey))
  if (setA.size !== setB.size) return false
  for (const key of setA) if (!setB.has(key)) return false
  return true
}

/** 取路径末段作为默认项目名（同时兼容 / 与 \） */
export function pathBasename(input: string): string {
  const normalized = normalizeSlashes(input)
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] || normalized || '项目'
}

/** 去重目录列表（保持首次出现顺序），主目录排最前 */
export function normalizeProjectRoots(roots: string[], primaryRoot?: string | null): ProjectRoot[] {
  const seen = new Set<string>()
  const clean: string[] = []
  for (const raw of roots || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const p = normalizeSlashes(raw)
    const key = projectPathKey(p)
    if (seen.has(key)) continue
    seen.add(key)
    clean.push(p)
  }
  let primaryIndex = -1
  if (primaryRoot) {
    const pKey = projectPathKey(primaryRoot)
    primaryIndex = clean.findIndex((r) => projectPathKey(r) === pKey)
  }
  if (primaryIndex < 0 && clean.length > 0) primaryIndex = 0
  const ordered: ProjectRoot[] = []
  if (primaryIndex >= 0) {
    ordered.push({ path: clean[primaryIndex], isPrimary: true })
  }
  clean.forEach((p, i) => {
    if (i !== primaryIndex) ordered.push({ path: p, isPrimary: false })
  })
  return ordered
}

export function projectRootPaths(project: Pick<ClerkBoxProject, 'roots'> | null | undefined): string[] {
  if (!project?.roots?.length) return []
  return project.roots.map((r) => r.path)
}

export function primaryRootPath(project: Pick<ClerkBoxProject, 'roots'> | null | undefined): string | null {
  if (!project?.roots?.length) return null
  return (project.roots.find((r) => r.isPrimary) ?? project.roots[0]).path
}

/** 在现有未删除项目名中生成不重名名称：冲突时追加 " (2)"、" (3)" */
export function uniqueProjectName(baseName: string, existingNames: Iterable<string>, excludeProjectId?: string, projects: ClerkBoxProject[] = []): string {
  const existing = new Set<string>()
  for (const name of existingNames) existing.add(name.toLowerCase())
  if (excludeProjectId) {
    for (const p of projects) if (p.id === excludeProjectId) existing.delete(p.name.toLowerCase())
  }
  const base = baseName.trim() || '项目'
  if (!existing.has(base.toLowerCase())) return base
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})`
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
}

/** 生成唯一项目 id（纯字符串实现，主/渲染进程通用） */
export function makeProjectId(now = Date.now()): string {
  return `proj-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 会话绑定项目后的运行目录解析：
 * - cwd 固定为会话自身已绑定的 workingDir（或项目主目录 / 默认目录兜底）；
 * - 项目其余源目录作为 additionalDirectories 传给 Agent。
 * 项目不存在或已软删除时退化为纯会话 cwd（行为与旧版一致）。
 */
export function resolveSessionProjectContext(
  project: ClerkBoxProject | null | undefined,
  session: { projectId?: string | null; workingDir?: string | null; defaultWorkDir?: string | null },
  fallbackWorkingDir = '',
): { workingDir: string; additionalDirectories: string[] } {
  const activeProject = project && !project.deleted && project.id === session.projectId ? project : null
  if (!activeProject) {
    return {
      workingDir: session.workingDir || session.defaultWorkDir || fallbackWorkingDir,
      additionalDirectories: [],
    }
  }
  const workingDir = session.workingDir || primaryRootPath(activeProject) || session.defaultWorkDir || fallbackWorkingDir
  const additionalDirectories = projectRootPaths(activeProject).filter((p) => !sameProjectPath(p, workingDir))
  return { workingDir, additionalDirectories }
}

export interface LegacySessionLike {
  id: string
  session_kind?: unknown
  working_dir?: unknown
  project_id?: unknown
  created_at?: unknown
  updated_at?: unknown
}

export interface LegacyMigrationPlan {
  projects: ClerkBoxProject[]
  assignments: Array<{ sessionId: string; projectId: string }>
}

/**
 * 旧「按工作目录分组」数据 → 项目的一次性迁移计划（纯函数，幂等）：
 * - 已有 project_id 的会话不动；
 * - 无 working_dir（一直在默认临时目录工作的任务）保持未归类（projectId = null）；
 * - 侧聊会话不参与迁移；
 * - 按目录最近活跃时间排序建项目，名称取目录 basename 并自动去重。
 */
export function planLegacyProjectMigration(rows: LegacySessionLike[], now = Date.now(), idFactory: () => string = makeProjectId): LegacyMigrationPlan {
  interface Bucket { path: string; lastActive: number; firstCreated: number }
  const buckets = new Map<string, Bucket>()
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id) continue
    if (typeof row.project_id === 'string' && row.project_id.trim()) continue
    if (isSideSessionRow(row as unknown as Record<string, unknown>)) continue
    if (typeof row.working_dir !== 'string' || !row.working_dir.trim()) continue
    const display = normalizeSlashes(row.working_dir)
    const key = projectPathKey(display)
    const lastActive = typeof row.updated_at === 'number' ? row.updated_at : now
    const createdAt = typeof row.created_at === 'number' ? row.created_at : now
    const existing = buckets.get(key)
    if (existing) {
      existing.lastActive = Math.max(existing.lastActive, lastActive)
      existing.firstCreated = Math.min(existing.firstCreated, createdAt)
    } else {
      buckets.set(key, { path: display, lastActive, firstCreated: createdAt })
    }
  }
  const ordered = [...buckets.values()].sort((a, b) => b.lastActive - a.lastActive || a.firstCreated - b.firstCreated)
  const projects: ClerkBoxProject[] = []
  const assignments: Array<{ sessionId: string; projectId: string }> = []
  const usedIds = new Set<string>()

  for (const [position, bucket] of ordered.entries()) {
    let id = idFactory()
    while (usedIds.has(id)) id = idFactory()
    usedIds.add(id)
    const name = uniqueProjectName(pathBasename(bucket.path), projects.map((p) => p.name))
    projects.push({
      id,
      name,
      nameOverridden: false,
      roots: [{ path: bucket.path, isPrimary: true }],
      position,
      pinned: false,
      deleted: false,
      createdAt: bucket.firstCreated || now,
      updatedAt: now,
    })
    for (const row of rows) {
      if (typeof row.project_id === 'string' && row.project_id.trim()) continue
      if (isSideSessionRow(row as unknown as Record<string, unknown>)) continue
      if (typeof row.working_dir === 'string' && row.working_dir.trim() && projectPathKey(row.working_dir) === projectPathKey(bucket.path)) {
        assignments.push({ sessionId: row.id, projectId: id })
      }
    }
  }
  return { projects, assignments }
}
