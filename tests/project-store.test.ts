import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ProjectService, type ProjectChatStoreLike } from '../electron/project-store'
import { normalizeSlashes, sameProjectPath } from '../src/lib/project-model'

function createMockChatStore(initial: Array<Record<string, any>> = []) {
  const rows = new Map<string, Record<string, any>>()
  for (const r of initial) rows.set(String(r.id), { ...r })
  const messages = new Map<string, Array<Record<string, unknown>>>()
  const store: ProjectChatStoreLike & { rows: Map<string, Record<string, any>>; messages: Map<string, Array<Record<string, unknown>>> } = {
    rows,
    messages,
    getAllSessions: vi.fn(async () => [...rows.values()].map((r) => ({ ...r }))),
    createSession: vi.fn(async (row: Record<string, any>) => {
      const id = String(row.id)
      rows.set(id, { ...(rows.get(id) ?? {}), ...row })
    }),
    deleteSession: vi.fn(async (id: string) => {
      rows.delete(id)
      messages.delete(id)
    }),
    getMessages: vi.fn(async (sessionId: string) => [...(messages.get(sessionId) ?? [])]),
  }
  return store
}

describe('ProjectService（主进程项目存储）', () => {
  let tmp: string
  let dirA: string
  let dirB: string
  let filePath: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-project-test-'))
    dirA = path.join(tmp, 'alpha')
    dirB = path.join(tmp, 'beta')
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    filePath = path.join(tmp, 'userData', 'projects.json')
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('首次启动把旧 workingDir 会话一次性迁移成项目，保留 updated_at，且重启幂等', async () => {
    const chatStore = createMockChatStore([
      { id: 's1', working_dir: dirA, updated_at: 111, created_at: 100 },
      { id: 's2', working_dir: dirA, updated_at: 222, created_at: 120 },
      { id: 's3', updated_at: 333, created_at: 130 },
    ])
    const svc = new ProjectService({ filePath, chatStore, now: () => 5000 })
    const projects = await svc.listProjects()
    expect(projects).toHaveLength(1)
    expect(projects[0]!.name).toBe('alpha')
    expect(chatStore.rows.get('s1')!.project_id).toBe(projects[0]!.id)
    expect(chatStore.rows.get('s2')!.project_id).toBe(projects[0]!.id)
    expect(chatStore.rows.get('s1')!.updated_at).toBe(111)
    expect(chatStore.rows.get('s3')!.project_id).toBeUndefined()
    expect(fs.existsSync(filePath)).toBe(true)

    // 重启新实例：不重复迁移、不重复建项目
    const svc2 = new ProjectService({ filePath, chatStore, now: () => 9000 })
    expect(await svc2.listProjects()).toHaveLength(1)
    expect(fs.existsSync(`${filePath}.tmp-${process.pid}`)).toBe(false)
  })

  it('saveProject 支持 0 源目录本地项目、多源主目录切换、重复源集合拒绝', async () => {
    const svc = new ProjectService({ filePath, chatStore: createMockChatStore() })
    const localRes = await svc.saveProject({ roots: [], name: '纯本地项目' })
    expect(localRes.ok).toBe(true)

    const resA = await svc.saveProject({ roots: [dirA, dirB], primaryRoot: dirB })
    expect(resA.ok).toBe(true)
    if (!resA.ok) return
    expect(resA.project.name).toBe('beta')
    expect(resA.project.roots.map((r) => r.path)).toEqual([normalizeSlashes(dirB), normalizeSlashes(dirA)])

    const dup = await svc.saveProject({ roots: [dirB, dirA] })
    expect(dup.ok).toBe(false)
    if (dup.ok) return
    expect(dup.code).toBe('DUPLICATE_ROOTS')
    expect(dup.existingProject?.id).toBe(resA.project.id)

    const missing = await svc.saveProject({ roots: [path.join(tmp, 'not-exists')] })
    expect(missing.ok).toBe(false)
  })

  it('非本机目标（WSL/SSH）：保留 POSIX 路径、不校验本机目录存在、跨设备同路径不冲突、编辑保留 targetId', async () => {
    const svc = new ProjectService({ filePath, chatStore: createMockChatStore() })
    const local = await svc.saveProject({ roots: ['/srv/app'], name: 'local-ish' })
    // 本机相对路径会被 resolve 成磁盘路径且不存在而拒绝；用真实目录建一个本地项目验证跨设备不误判
    expect(local.ok).toBe(false)
    const localReal = await svc.saveProject({ roots: [dirA], name: 'win-proj' })
    expect(localReal.ok).toBe(true)

    const wsl = await svc.saveProject({ roots: ['/home/dev/project'], name: 'wsl-proj', targetId: 'wsl-ubuntu' })
    expect(wsl.ok).toBe(true)
    if (!wsl.ok) return
    expect(wsl.project.targetId).toBe('wsl-ubuntu')
    expect(wsl.project.roots[0]?.path).toBe('/home/dev/project')

    // 另一台设备上相同字符串路径不判重
    const ssh = await svc.saveProject({ roots: ['/home/dev/project'], name: 'ssh-proj', targetId: 'ssh-box' })
    expect(ssh.ok).toBe(true)

    // 编辑不传 targetId 时保留原 targetId
    const renamed = await svc.saveProject({ id: wsl.project.id, roots: ['/home/dev/project'], name: 'wsl-renamed' })
    expect(renamed.ok).toBe(true)
    if (renamed.ok) expect(renamed.project.targetId).toBe('wsl-ubuntu')

    // 切回本机（targetId: null）时清掉 targetId
    const backLocal = await svc.saveProject({ id: wsl.project.id, roots: [], targetId: null })
    expect(backLocal.ok).toBe(true)
    if (backLocal.ok) expect(backLocal.project.targetId).toBeNull()
  })

  it('软删除保留会话归属且可恢复；同名恢复自动去重；源目录绝不被删除', async () => {
    const chatStore = createMockChatStore()
    const svc = new ProjectService({ filePath, chatStore })
    const created = await svc.saveProject({ roots: [dirA], name: 'myproj' })
    if (!created.ok) throw new Error('create failed')
    await svc.saveProject({ roots: [], name: 'local-empty' })
    const moved = await svc.moveSessionToProject('s-x', null)
    expect(moved.ok).toBe(false) // 未落库会话拒绝移动
    // 写入一个已开始会话并移入项目
    chatStore.rows.set('started', { id: 'started', working_dir: dirB, updated_at: 10 })
    chatStore.messages.set('started', [{ id: 'm1' }])
    const mv = await svc.moveSessionToProject('started', created.project.id)
    expect(mv.ok).toBe(true)
    expect(chatStore.rows.get('started')!.project_id).toBe(created.project.id)

    const del = await svc.deleteProject(created.project.id)
    // 原项目软删后，释放出的名字可被新项目占用
    await svc.saveProject({ roots: [dirB], name: 'myproj' })
    expect(del.ok).toBe(true)
    expect((await svc.listProjects()).filter((p) => !p.deleted)).toHaveLength(2)
    // 软删后原会话仍保留 project_id（恢复即回来）
    expect(chatStore.rows.get('started')!.project_id).toBe(created.project.id)
    expect(chatStore.deleteSession).not.toHaveBeenCalled()

    const restored = await svc.restoreProject(created.project.id)
    expect(restored.ok).toBe(true)
    if (!restored.ok || !restored.project) throw new Error("restore failed")
    expect(restored.project.deleted).toBe(false)
    expect(restored.project.name).not.toBe('myproj') // 与另一活动项目重名 → 自动加后缀
    expect(fs.existsSync(dirA)).toBe(true)
  })

  it('moveSessionToProject：未开始会话改 cwd 到主目录；已开始会话 cwd 固定并自动补为附加源目录', async () => {
    const chatStore = createMockChatStore([
      { id: 'pristine', working_dir: path.join(tmp, 'default-ts'), updated_at: 1 },
      { id: 'running', working_dir: dirB, updated_at: 2 },
    ])
    const svc = new ProjectService({ filePath, chatStore })
    const a = await svc.saveProject({ roots: [dirA], name: 'A' })
    if (!a.ok) throw new Error('setup failed')

    await svc.moveSessionToProject('pristine', a.project.id)
    expect(sameProjectPath(chatStore.rows.get('pristine')!.working_dir, dirA)).toBe(true)

    chatStore.messages.set('running', [{ id: 'm1' }])
    await svc.moveSessionToProject('running', a.project.id)
    expect(sameProjectPath(chatStore.rows.get('running')!.working_dir, dirB)).toBe(true)
    const updatedA = (await svc.listProjects()).find((p) => p.id === a.project.id)!
    expect(updatedA.roots.some((r) => sameProjectPath(r.path, dirB))).toBe(true)
    expect(updatedA.roots.find((r) => sameProjectPath(r.path, dirB))?.isPrimary).toBe(false)
  })

  it('purgeProjectData 红线：需软删 + 精确「删除」确认；只删会话与 .clerkbox/memory，绝不删源目录', async () => {
    const chatStore = createMockChatStore([
      { id: 's-in', project_id: '', working_dir: dirA },
    ])
    const svc = new ProjectService({ filePath, chatStore })
    const created = await svc.saveProject({ roots: [dirA, dirB], name: 'PurgeMe' })
    if (!created.ok) throw new Error('setup failed')
    chatStore.rows.set('s-in', { id: 's-in', project_id: created.project.id, working_dir: dirA })
    chatStore.rows.set('s-other', { id: 's-other', project_id: 'other', working_dir: dirB })
    chatStore.messages.set('s-in', [{ id: 'm1' }])

    const memDir = path.join(dirA, '.clerkbox', 'memory')
    fs.mkdirSync(memDir, { recursive: true })
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), 'project memory', 'utf-8')
    fs.writeFileSync(path.join(dirA, 'important-source.ts'), 'export const a = 1', 'utf-8')

    // 未软删 → 拒绝
    expect((await svc.purgeProjectData({ projectId: created.project.id, confirmText: '删除', deleteSessions: true, deleteMemory: true })).ok).toBe(false)
    await svc.deleteProject(created.project.id)

    // 确认文案错误 → 拒绝
    expect((await svc.purgeProjectData({ projectId: created.project.id, confirmText: '确定', deleteSessions: true, deleteMemory: true })).ok).toBe(false)
    // 未勾选任何项 → 拒绝
    expect((await svc.purgeProjectData({ projectId: created.project.id, confirmText: '删除', deleteSessions: false, deleteMemory: false })).ok).toBe(false)
    expect(fs.existsSync(memDir)).toBe(true)
    expect(chatStore.rows.has('s-in')).toBe(true)

    // 正确确认 → 只删本项目会话与 .clerkbox/memory，源文件与源目录原样保留
    const res = await svc.purgeProjectData({ projectId: created.project.id, confirmText: '删除', deleteSessions: true, deleteMemory: true })
    expect(res.ok).toBe(true)
    expect(res.deletedSessions).toBe(1)
    expect(res.removedMemoryDirs).toBe(1)
    expect(chatStore.rows.has('s-in')).toBe(false)
    expect(chatStore.rows.has('s-other')).toBe(true)
    expect(fs.existsSync(memDir)).toBe(false)
    expect(fs.existsSync(dirA)).toBe(true)
    expect(fs.existsSync(path.join(dirA, 'important-source.ts'))).toBe(true)
    expect(fs.existsSync(dirB)).toBe(true)
    // 项目本体仍是软删状态可恢复，不被顺手抹掉
    expect((await svc.listProjects()).find((p) => p.id === created.project.id)?.deleted).toBe(true)
  })
})
