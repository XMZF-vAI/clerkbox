import { describe, expect, it } from 'vitest'
import {
  normalizeProjectRoots,
  normalizeSlashes,
  pathBasename,
  planLegacyProjectMigration,
  primaryRootPath,
  projectRootPaths,
  resolveSessionProjectContext,
  sameProjectPath,
  sameRootPathSet,
  uniqueProjectName,
  type LegacySessionLike,
} from '../src/lib/project-model'
import type { ClerkBoxProject } from '../src/types/project'
import { pickReplacementSessionId } from '../src/lib/session-archive'

function makeProject(overrides: Partial<ClerkBoxProject> = {}): ClerkBoxProject {
  return {
    id: 'p1',
    name: 'demo',
    nameOverridden: false,
    roots: [],
    position: 0,
    pinned: false,
    deleted: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('project-model 路径与源目录归一', () => {
  it('normalizeSlashes 统一分隔符并保留盘符根与 UNC', () => {
    expect(normalizeSlashes('D:\\work\\demo\\')).toBe('D:/work/demo')
    expect(normalizeSlashes('D:\\')).toBe('D:/')
    expect(normalizeSlashes('/')).toBe('/')
    expect(normalizeSlashes('//server/share/dir/')).toBe('//server/share/dir')
  })

  it('pathBasename 兼容正反斜杠', () => {
    expect(pathBasename('D:/work/demo/')).toBe('demo')
    expect(pathBasename('D:\\work\\ClerkBox')).toBe('ClerkBox')
  })

  it('normalizeProjectRoots 去重并把主目录排到第一位', () => {
    const roots = normalizeProjectRoots(['D:/a', 'D:/b', 'd:/A/'], 'D:/b')
    expect(roots).toHaveLength(2)
    expect(roots[0]).toEqual({ path: 'D:/b', isPrimary: true })
    expect(roots[1]).toEqual({ path: 'D:/a', isPrimary: false })
    expect(primaryRootPath({ roots })).toBe('D:/b')
  })

  it('sameRootPathSet 忽略顺序、大小写（盘符路径）与尾斜杠', () => {
    expect(sameRootPathSet(['D:/A/', 'D:/B'], ['d:\\b', 'd:\\a'])).toBe(true)
    expect(sameRootPathSet(['D:/A'], ['D:/A', 'D:/C'])).toBe(false)
    expect(sameProjectPath('D:/Work', 'd:/work/')).toBe(true)
  })

  it('uniqueProjectName 大小写不敏感追加序号，排除自身', () => {
    expect(uniqueProjectName('Demo', ['demo'])).toBe('Demo (2)')
    expect(uniqueProjectName('demo', ['demo', 'demo (2)'])).toBe('demo (3)')
    expect(uniqueProjectName('demo', ['demo'], 'p1', [makeProject({ id: 'p1', name: 'demo' })])).toBe('demo')
  })
})

describe('resolveSessionProjectContext', () => {
  const project = makeProject({
    roots: [{ path: 'D:/main', isPrimary: true }, { path: 'D:/sub', isPrimary: false }],
  })

  it('活动项目：主目录作 cwd，其余源目录作 additionalDirectories', () => {
    const ctx = resolveSessionProjectContext(project, { projectId: 'p1', workingDir: 'D:/main', defaultWorkDir: 'D:/def' }, 'D:/fb')
    expect(ctx).toEqual({ workingDir: 'D:/main', additionalDirectories: ['D:/sub'] })
  })

  it('会话未绑定 workingDir 时回退到项目主目录', () => {
    const ctx = resolveSessionProjectContext(project, { projectId: 'p1', defaultWorkDir: 'D:/def' })
    expect(ctx.workingDir).toBe('D:/main')
    expect(ctx.additionalDirectories).toEqual(['D:/sub'])
  })

  it('软删项目或 projectId 不匹配时回退原目录且无附加目录', () => {
    const deleted = makeProject({ ...project, deleted: true })
    expect(resolveSessionProjectContext(deleted, { projectId: 'p1', workingDir: 'D:/main' }, 'D:/fb')).toEqual({
      workingDir: 'D:/main',
      additionalDirectories: [],
    })
    expect(resolveSessionProjectContext(project, { projectId: 'other', workingDir: 'D:/own' })).toEqual({
      workingDir: 'D:/own',
      additionalDirectories: [],
    })
  })
})

describe('planLegacyProjectMigration 迁移计划', () => {
  const rows: LegacySessionLike[] = [
    { id: 's1', working_dir: 'D:\\work\\alpha', updated_at: 200, created_at: 50 },
    { id: 's2', working_dir: 'd:/work/alpha/', updated_at: 300, created_at: 60 },
    { id: 's3', working_dir: 'E:/other/alpha', updated_at: 100, created_at: 10 },
    { id: 's4', working_dir: 'D:/already', project_id: 'p-old', updated_at: 400 },
    { id: 's5', working_dir: 'D:/side', session_kind: 'side', updated_at: 500 },
    { id: 's6', working_dir: '', updated_at: 600 },
  ]

  it('同目录合并、同 basename 不同目录拆成不重名项目、跳过已绑定/侧聊/无目录行', () => {
    const plan = planLegacyProjectMigration(rows, 1000, (() => { let n = 0; return () => `gen-${++n}` })())
    expect(plan.projects).toHaveLength(2)
    const names = plan.projects.map((p) => p.name)
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(2)
    expect(names.some((n) => n === 'alpha')).toBe(true)
    expect(plan.assignments.map((a) => a.sessionId).sort()).toEqual(['s1', 's2', 's3'])
    // 最近活跃的目录 position 更靠前
    const alphaProj = plan.projects.find((p) => p.roots[0]?.path.toLowerCase() === 'd:/work/alpha')!
    expect(alphaProj.position).toBe(0)
    expect(plan.projects.map((p) => p.position)).toEqual([0, 1])
    expect(alphaProj.roots[0]?.isPrimary).toBe(true)
    expect(projectRootPaths(alphaProj)).toHaveLength(1)
  })

  it('纯函数不修改入参', () => {
    const snapshot = JSON.stringify(rows)
    planLegacyProjectMigration(rows, 1000)
    expect(JSON.stringify(rows)).toBe(snapshot)
  })
})

describe('pickReplacementSessionId 项目优先', () => {
  it('优先选同 projectId 的活动会话，再回退同 workingDir 与任意活动会话', () => {
    const sessions = [
      { id: 'a', projectId: 'p1', workingDir: 'D:/x', archivedAt: 1 },
      { id: 'b', projectId: 'p1', workingDir: 'D:/y' },
      { id: 'c', projectId: 'p2', workingDir: 'D:/x' },
      { id: 'd', workingDir: 'D:/x' },
    ]
    expect(pickReplacementSessionId(sessions, 'a')).toBe('b')
    expect(pickReplacementSessionId(sessions.filter((s) => s.id !== 'b'), 'a')).toBe('c')
  })
})
