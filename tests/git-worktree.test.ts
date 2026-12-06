/**
 * 「每任务独立 Git worktree」单测 + 真实 Git 集成测。
 *
 * 纯逻辑（校验 / 状态机 / 分类 / 冲突 / 清理归属 / 移除闸门）直接测 src/lib/git-worktree.ts；
 * 集成部分用 fs.mkdtempSync 造一次性仓库，真的跑 git：创建、登记、磁盘路径、带空格与中文的
 * 路径、分支占用冲突、并行创建、失败清理、重启复核、移除闸门。git 不可用时整段跳过。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, app: { getPath: () => '' } }))

const {
  canRemoveCreatedDirectory,
  canTransitionWorktreeState,
  classifyWorktreeChanges,
  decideRemoval,
  evaluateRemovalGate,
  isBranchCheckedOut,
  normalizeWorktreeRecord,
  parseWorktreeListPorcelain,
  planCarryChanges,
  revalidateWorktree,
  transitionWorktreeRecord,
  validateBranchName,
  validateWorktreeTarget,
} = await import('../src/lib/git-worktree')
const { createGitWorktreeService } = await import('../electron/git-worktree')

type Service = ReturnType<typeof createGitWorktreeService>

// ── 纯逻辑 ──

describe('分支名与目标路径校验', () => {
  it('接受普通分支名，拒绝 git 会拒绝的形态', () => {
    for (const name of ['task/fix-login', 'feature_x', 'release-1.2']) {
      expect(validateBranchName(name)).toEqual({ ok: true })
    }
    for (const name of ['', ' ', 'has space', '-leading', 'trailing/', 'a..b', 'a//b', 'x.lock', '.hidden', 'HEAD', 'a~1', 'a^', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{b']) {
      expect(validateBranchName(name), name).toEqual({ ok: false, code: 'invalid-branch' })
    }
  })

  it('目标路径已存在 / 在仓库内 / 在已有工作树内都会被拒', () => {
    const entries = [
      { path: '/repo', branch: 'main', head: 'abc', bare: false, detached: false, locked: false, prunable: false },
      { path: '/repo-wt/one', branch: 'task-one', head: 'abc', bare: false, detached: false, locked: false, prunable: false },
    ]
    const base = { repoRoot: '/repo', entries, branch: 'task-two', branchExists: false }
    expect(validateWorktreeTarget({ ...base, targetPath: '/elsewhere/task-two', targetExists: false })).toEqual([])
    expect(validateWorktreeTarget({ ...base, targetPath: '/elsewhere/task-two', targetExists: true }).map((i) => i.code))
      .toEqual(['path-exists'])
    expect(validateWorktreeTarget({ ...base, targetPath: '/repo/sub', targetExists: false }).map((i) => i.code))
      .toEqual(['path-inside-repo'])
    expect(validateWorktreeTarget({ ...base, targetPath: '/repo-wt/one/nested', targetExists: false }).map((i) => i.code))
      .toEqual(['path-inside-worktree'])
    expect(validateWorktreeTarget({ ...base, targetPath: 'relative/path', targetExists: false }).map((i) => i.code))
      .toEqual(['invalid-path'])
  })

  it('分支已被其它工作树检出 → branch-in-use；分支已存在但未被检出 → branch-exists', () => {
    const entries = [
      { path: '/repo', branch: 'main', head: 'abc', bare: false, detached: false, locked: false, prunable: false },
      { path: '/repo-wt/one', branch: 'task-one', head: 'abc', bare: false, detached: false, locked: false, prunable: false },
    ]
    const base = { repoRoot: '/repo', entries, targetPath: '/elsewhere/x', targetExists: false }
    expect(validateWorktreeTarget({ ...base, branch: 'task-one', branchExists: true }).map((i) => i.code))
      .toEqual(['branch-in-use'])
    expect(validateWorktreeTarget({ ...base, branch: 'task-old', branchExists: true }).map((i) => i.code))
      .toEqual(['branch-exists'])
    expect(isBranchCheckedOut(entries, 'task-one')).toBe(true)
    expect(isBranchCheckedOut(entries, 'nope')).toBe(false)
  })

  it('解析 git worktree list --porcelain（含 detached / locked / prunable）', () => {
    const stdout = [
      'worktree /repo',
      'HEAD 1111',
      'branch refs/heads/main',
      '',
      'worktree /repo-wt/one',
      'HEAD 2222',
      'branch refs/heads/task-one',
      'locked reason',
      '',
      'worktree /repo-wt/detached',
      'HEAD 3333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')
    const entries = parseWorktreeListPorcelain(stdout)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({ path: '/repo', branch: 'main', head: '1111' })
    expect(entries[1]).toMatchObject({ path: '/repo-wt/one', branch: 'task-one', locked: true })
    expect(entries[2]).toMatchObject({ path: '/repo-wt/detached', branch: null, detached: true, prunable: true })
  })
})

describe('状态机', () => {
  const record = {
    sessionId: 's1',
    repoRoot: '/repo',
    worktreeRoot: '/wt',
    baseRef: 'main',
    branch: 'task',
    state: 'creating' as const,
    operationId: 'op-1',
    createdAt: 1,
    updatedAt: 1,
  }

  it('只允许沿状态表迁移', () => {
    expect(canTransitionWorktreeState('creating', 'ready')).toBe(true)
    expect(canTransitionWorktreeState('creating', 'removing')).toBe(false)
    expect(canTransitionWorktreeState('ready', 'removing')).toBe(true)
    expect(canTransitionWorktreeState('removed', 'ready')).toBe(false)
    expect(canTransitionWorktreeState('failed', 'ready')).toBe(true)
  })

  it('迁移会带上失败码并清掉旧失败码', () => {
    const ready = transitionWorktreeRecord(record, 'ready', { now: 5 })
    expect(ready.ok && ready.record.state).toBe('ready')
    const failed = transitionWorktreeRecord(record, 'failed', { failureCode: 'not-registered', now: 6 })
    expect(failed.ok && failed.record.failureCode).toBe('not-registered')
    const back = transitionWorktreeRecord(record, 'removed')
    expect(back).toEqual({ ok: false, reason: 'invalid-transition' })
  })

  it('落盘读回来的脏数据会被丢弃', () => {
    expect(normalizeWorktreeRecord({ ...record, state: 'bogus' })).toBeNull()
    expect(normalizeWorktreeRecord({ sessionId: 's1' })).toBeNull()
    expect(normalizeWorktreeRecord(record)).toMatchObject({ sessionId: 's1', state: 'creating' })
  })
})

describe('变更分类与携带冲突', () => {
  const records = [
    { path: 'staged.txt', stagedKind: 'modified', unstagedKind: null },
    { path: 'both.txt', stagedKind: 'modified', unstagedKind: 'modified' },
    { path: 'unstaged.txt', stagedKind: null, unstagedKind: 'modified' },
    { path: 'new.txt', stagedKind: null, unstagedKind: 'untracked' },
    { path: 'fight.txt', stagedKind: 'conflict', unstagedKind: null },
  ]

  it('区分 staged / unstaged / untracked，冲突单列', () => {
    expect(classifyWorktreeChanges(records)).toEqual({
      staged: ['both.txt', 'staged.txt'],
      unstaged: ['both.txt', 'unstaged.txt'],
      untracked: ['new.txt'],
      conflicted: ['fight.txt'],
    })
  })

  it('目标已有改动 / 基线不同 / 已有同名文件一律判冲突，不覆盖', () => {
    const plan = planCarryChanges({
      changes: classifyWorktreeChanges(records),
      selection: { staged: true, unstaged: true, untracked: true },
      target: {
        dirtyPaths: ['unstaged.txt'],
        divergentPaths: ['staged.txt'],
        existingPaths: ['new.txt'],
      },
    })
    expect(plan.conflicts).toEqual([
      { path: 'staged.txt', source: 'staged', reason: 'base-differs' },
      { path: 'unstaged.txt', source: 'unstaged', reason: 'target-has-changes' },
      { path: 'new.txt', source: 'untracked', reason: 'target-has-file' },
    ])
    for (const conflict of plan.conflicts) {
      expect(plan.items.find((item) => item.path === conflict.path && item.source === conflict.source)?.action).toBe('skip')
    }
    // 未冲突的照常携带；源侧冲突文件永不携带
    expect(plan.items.find((item) => item.path === 'both.txt' && item.source === 'staged')?.action).toBe('write')
    expect(plan.items.find((item) => item.path === 'fight.txt')?.action).toBe('skip')
  })

  it('不勾选的类别不携带；上限之外的文件进 skipped', () => {
    const plan = planCarryChanges({
      changes: classifyWorktreeChanges(records),
      selection: { staged: false, unstaged: false, untracked: true },
      target: { dirtyPaths: [], divergentPaths: [], existingPaths: [] },
      sizes: { 'new.txt': 10 },
      limits: { maxFiles: 1, maxBytes: 5 },
    })
    expect(plan.items.map((item) => item.path)).toEqual(['new.txt', 'fight.txt'])
    expect(plan.items.find((item) => item.path === 'new.txt')?.reason).toBe('limit-exceeded')
    expect(plan.skipped).toEqual([{ path: 'new.txt', source: 'untracked', reason: 'limit-exceeded' }])
  })
})

describe('清理只删本次操作创建的目录', () => {
  const base = {
    recordedPath: '/wt/task',
    targetPath: '/wt/task',
    markerOperationId: 'op-1',
    expectedOperationId: 'op-1',
    registered: true,
    existedBefore: false,
    directoryEmpty: false,
    repoRoot: '/repo',
    mainWorktreePath: '/repo',
  }

  it('标记匹配或已登记 → 可删', () => {
    expect(canRemoveCreatedDirectory(base)).toEqual({ ok: true })
    expect(canRemoveCreatedDirectory({ ...base, markerOperationId: null, registered: true })).toEqual({ ok: true })
  })

  it('路径对不上 / 属于别的操作 / 原本就存在 → 一律不动', () => {
    expect(canRemoveCreatedDirectory({ ...base, targetPath: '/wt/other' })).toEqual({ ok: false, reason: 'path-mismatch' })
    expect(canRemoveCreatedDirectory({ ...base, markerOperationId: 'op-2', registered: false }))
      .toEqual({ ok: false, reason: 'not-created-by-this-operation' })
    expect(canRemoveCreatedDirectory({ ...base, markerOperationId: null, registered: false, existedBefore: true }))
      .toEqual({ ok: false, reason: 'not-created-by-this-operation' })
  })

  it('主仓库根与主工作树永远不删', () => {
    expect(canRemoveCreatedDirectory({ ...base, targetPath: '/repo', recordedPath: '/repo' }))
      .toEqual({ ok: false, reason: 'is-repo-root' })
    expect(canRemoveCreatedDirectory({ ...base, recordedPath: '/repo', targetPath: '/repo', repoRoot: '/other' }))
      .toEqual({ ok: false, reason: 'is-main-worktree' })
  })

  it('本次创建但 git 没登记、目录是空的 → 可删（半成品回收）', () => {
    expect(canRemoveCreatedDirectory({ ...base, markerOperationId: null, registered: false, directoryEmpty: true }))
      .toEqual({ ok: true })
  })
})

describe('移除闸门', () => {
  const clean = {
    state: 'ready' as const,
    worktreeRoot: '/wt/task',
    stagedPaths: [],
    unstagedPaths: [],
    untrackedPaths: [],
    runningShellCwds: [],
    otherSessionIds: [],
    linkedWorktreePaths: [],
  }

  it('干净且无占用 → 放行', () => {
    expect(evaluateRemovalGate(clean)).toEqual({ blocked: false, blockers: [] })
  })

  it('脏内容、在跑的 shell、其它会话、嵌套工作树各出一条理由', () => {
    const gate = evaluateRemovalGate({
      ...clean,
      stagedPaths: ['a.txt'],
      unstagedPaths: ['b.txt'],
      untrackedPaths: ['c.txt'],
      runningShellCwds: ['/wt/task/src', '/elsewhere'],
      otherSessionIds: ['s2'],
      linkedWorktreePaths: ['/wt/task/nested', '/wt/other'],
    })
    expect(gate.blocked).toBe(true)
    expect(gate.blockers.map((b) => b.code).sort()).toEqual([
      'dirty-staged', 'dirty-unstaged', 'dirty-untracked', 'linked-worktree', 'other-session', 'shell-running',
    ])
    expect(gate.blockers.find((b) => b.code === 'shell-running')?.items).toEqual(['/wt/task/src'])
    expect(gate.blockers.find((b) => b.code === 'linked-worktree')?.items).toEqual(['/wt/task/nested'])
  })

  it('创建/移除进行中不放行', () => {
    expect(evaluateRemovalGate({ ...clean, state: 'creating' }).blockers.map((b) => b.code)).toEqual(['not-ready'])
    expect(evaluateRemovalGate({ ...clean, state: 'removing' }).blockers.map((b) => b.code)).toEqual(['not-ready'])
  })

  it('强制移除必须显式确认', () => {
    const blockers = [{ code: 'dirty-unstaged' as const, items: ['b.txt'] }]
    expect(decideRemoval(blockers, {})).toEqual({ ok: false, reason: 'removal-blocked' })
    expect(decideRemoval(blockers, { force: true })).toEqual({ ok: false, reason: 'force-needs-confirmation' })
    expect(decideRemoval(blockers, { force: true, confirmed: true })).toEqual({ ok: true, forced: true })
    expect(decideRemoval([], {})).toEqual({ ok: true, forced: false })
  })
})

describe('恢复期复核', () => {
  it('Git 登记与磁盘路径两头都要成立', () => {
    expect(revalidateWorktree({ registered: true, existsOnDisk: true, branchMatches: true })).toEqual({ ok: true })
    expect(revalidateWorktree({ registered: false, existsOnDisk: true, branchMatches: false }))
      .toEqual({ ok: false, failureCode: 'not-registered' })
    expect(revalidateWorktree({ registered: true, existsOnDisk: false, branchMatches: true }))
      .toEqual({ ok: false, failureCode: 'missing-on-disk' })
    expect(revalidateWorktree({ registered: true, existsOnDisk: true, branchMatches: false }))
      .toEqual({ ok: false, failureCode: 'not-registered' })
  })
})

describe('远程暴露面', () => {
  it('五条 worktree 通道全部在 REMOTE_INVOKE_BLOCKLIST 里', async () => {
    const { REMOTE_INVOKE_BLOCKLIST } = await import('../electron/webui-server')
    for (const channel of ['gitWorktreePreview', 'gitWorktreeCreate', 'gitWorktreeGet', 'gitWorktreeCheckRemoval', 'gitWorktreeRemove']) {
      expect(REMOTE_INVOKE_BLOCKLIST, channel).toContain(channel)
    }
  })
})

// ── 真实 Git 集成 ──

const gitAvailable = (() => {
  try {
    return spawnSync('git', ['--version'], { encoding: 'utf-8' }).status === 0
  } catch {
    return false
  }
})()

const describeGit = gitAvailable ? describe : describe.skip

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8' })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout
}

describeGit('真实仓库：创建 / 校验 / 清理 / 移除', () => {
  let repo: string
  let storage: string
  let service: Service
  const created: string[] = []

  beforeEach(() => {
    // runner 的临时目录是 8.3 短路径（RUNNER~1），而 git 登记长路径：
    // 必须用 realpathSync.native 展开（JS 版会原样保留短名）
    const realpath = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync
    repo = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'clerkbox-wt-repo-')))
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'ClerkBox Test'])
    git(repo, ['config', 'commit.gpgsign', 'false'])
    git(repo, ['config', 'core.autocrlf', 'false'])
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    storage = path.join(realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'clerkbox-wt-store-'))), 'git-worktrees.json')
    service = createGitWorktreeService(storage)
    // 失败时把现场完整打进日志：CI 与本地的差异只能靠日志定位
    const originalCreate = service.create.bind(service)
    service.create = (input) =>
      originalCreate(input).then((result) => {
        if (result.issues.length === 0) return result
        console.error('[git-worktree] create issues:', JSON.stringify(result.issues))
        console.error('[git-worktree] input:', JSON.stringify(input))
        try {
          const targetPath = input.targetPath
          if (targetPath) console.error('[git-worktree] target realpath:', fs.realpathSync(targetPath))
        } catch (error) {
          console.error('[git-worktree] target realpath failed:', String(error))
        }
        const list = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: input.sourceDir, encoding: 'utf-8' })
        console.error('[git-worktree] list status:', list.status)
        console.error('[git-worktree] list stdout:', JSON.stringify(list.stdout))
        console.error('[git-worktree] list stderr:', JSON.stringify(list.stderr))
        return result
      })
  })

  afterEach(() => {
    for (const dir of created.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch { /* 清理失败不影响断言 */ }
    }
    try {
      fs.rmSync(repo, { recursive: true, force: true })
    } catch { /* ignore */ }
  })

  const target = (name: string): string => {
    const dir = path.join(path.dirname(repo), `${path.basename(repo)}-${name}`)
    created.push(dir)
    return dir
  }

  it('创建后 Git 登记与磁盘路径都成立，记录为 ready', async () => {
    const dir = target('basic')
    const result = await service.create({ sessionId: 's1', sourceDir: repo, branch: 'task/basic', baseRef: 'HEAD', targetPath: dir })
    expect(result.issues).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.record?.state).toBe('ready')
    expect(fs.statSync(dir).isDirectory()).toBe(true)
    expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain(dir.replace(/\\/g, '/'))
    // 会话绑定只发生在 ok 之后：这里断言宿主记录里的目录就是新工作树
    expect(result.record?.worktreeRoot).toBe(dir)
    const reread = await service.get('s1')
    expect(reread.record?.state).toBe('ready')
  }, 60_000)

  it('带空格与中文的路径照常创建', async () => {
    const dir = target('带 空格 的 目录')
    const result = await service.create({ sessionId: 's2', sourceDir: repo, branch: 'task/中文分支', baseRef: 'HEAD', targetPath: dir })
    expect(result.issues).toEqual([])
    expect(result.ok).toBe(true)
    expect(fs.existsSync(path.join(dir, 'README.md'))).toBe(true)
    expect(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('task/中文分支')
  }, 60_000)

  it('分支已存在 → 拒绝，且不产生任何目录', async () => {
    const dir = target('conflict')
    const first = await service.create({ sessionId: 's3', sourceDir: repo, branch: 'task/dup', baseRef: 'HEAD', targetPath: dir })
    expect(first.ok).toBe(true)
    const second = await service.create({
      sessionId: 's4',
      sourceDir: repo,
      branch: 'task/dup',
      baseRef: 'HEAD',
      targetPath: target('conflict-2'),
    })
    expect(second.ok).toBe(false)
    expect(second.issues.map((i) => i.code)).toContain('branch-in-use')
    expect(second.record).toBeNull()
  }, 60_000)

  it('目标路径已存在 → 拒绝，原目录一个字节都不动', async () => {
    const dir = target('preexisting')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'mine.txt'), 'user content\n')
    const result = await service.create({ sessionId: 's5', sourceDir: repo, branch: 'task/preexisting', baseRef: 'HEAD', targetPath: dir })
    expect(result.ok).toBe(false)
    expect(result.issues.map((i) => i.code)).toContain('path-exists')
    expect(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf-8')).toBe('user content\n')
    expect(await service.get('s5')).toEqual({ record: null, issues: [] })
  }, 60_000)

  it('并行创建同一分支：只有一条成功，不留半成品', async () => {
    const [a, b] = await Promise.all([
      service.create({ sessionId: 'p1', sourceDir: repo, branch: 'task/race', baseRef: 'HEAD', targetPath: target('race-1') }),
      service.create({ sessionId: 'p2', sourceDir: repo, branch: 'task/race', baseRef: 'HEAD', targetPath: target('race-2') }),
    ])
    const successes = [a, b].filter((r) => r.ok)
    expect(successes).toHaveLength(1)
    const failure = [a, b].find((r) => !r.ok)!
    expect(failure.issues.map((i) => i.code).some((code) => ['branch-in-use', 'record-conflict'].includes(code))).toBe(true)
  }, 60_000)

  it('起始 ref 不存在 → 拒绝，不建目录', async () => {
    const dir = target('badref')
    const result = await service.create({ sessionId: 's6', sourceDir: repo, branch: 'task/badref', baseRef: 'no-such-ref', targetPath: dir })
    expect(result.ok).toBe(false)
    expect(result.issues.map((i) => i.code)).toEqual(['base-ref-unknown'])
    expect(fs.existsSync(dir)).toBe(false)
  }, 60_000)

  it('携带未提交改动：区分三类，源工作树的暂存状态一字不动', async () => {
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged content\n')
    git(repo, ['add', 'staged.txt'])
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\nunstaged line\n')
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'untracked content\n')
    const before = git(repo, ['status', '--porcelain=v2', '-z'])

    const dir = target('carry')
    const result = await service.create({
      sessionId: 's7',
      sourceDir: repo,
      branch: 'task/carry',
      baseRef: 'HEAD',
      targetPath: dir,
      carry: { staged: true, unstaged: true, untracked: true },
    })
    expect(result.ok).toBe(true)
    expect(result.carried).toEqual({ staged: ['staged.txt'], unstaged: ['README.md'], untracked: ['untracked.txt'] })
    expect(result.conflicts).toEqual([])
    expect(fs.readFileSync(path.join(dir, 'staged.txt'), 'utf-8')).toBe('staged content\n')
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf-8')).toBe('hello\nunstaged line\n')
    expect(fs.readFileSync(path.join(dir, 'untracked.txt'), 'utf-8')).toBe('untracked content\n')
    // 源工作树的 index 与工作区原样保留
    expect(git(repo, ['status', '--porcelain=v2', '-z'])).toBe(before)
  }, 60_000)

  it('基线与当前 HEAD 在该文件上不同 → 判冲突，目标内容不被覆盖', async () => {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'first'])
    const firstCommit = git(repo, ['rev-parse', 'HEAD']).trim()
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'second'])
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\nlocal edit\n')

    const dir = target('diverge')
    const result = await service.create({
      sessionId: 's8',
      sourceDir: repo,
      branch: 'task/diverge',
      baseRef: firstCommit,
      targetPath: dir,
      carry: { staged: true, unstaged: true, untracked: true },
    })
    expect(result.ok).toBe(true)
    expect(result.conflicts).toEqual([{ path: 'a.txt', source: 'unstaged', reason: 'base-differs' }])
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf-8')).toBe('one\n')
  }, 60_000)

  it('重启后复核：目录被外部删掉 → 记录降级为 failed 而不是假装可用', async () => {
    const dir = target('revive')
    const created = await service.create({ sessionId: 's9', sourceDir: repo, branch: 'task/revive', baseRef: 'HEAD', targetPath: dir })
    expect(created.ok).toBe(true)
    fs.rmSync(dir, { recursive: true, force: true })
    const revived = createGitWorktreeService(storage)
    const record = await revived.get('s9')
    expect(record.record?.state).toBe('failed')
    expect(record.record?.failureCode).toBe('missing-on-disk')
  }, 60_000)

  it('移除闸门：脏目录被拦下；强制且确认后才真正删除', async () => {
    const dir = target('gate')
    const created = await service.create({ sessionId: 's10', sourceDir: repo, branch: 'task/gate', baseRef: 'HEAD', targetPath: dir })
    expect(created.ok).toBe(true)
    fs.writeFileSync(path.join(dir, 'dirty.txt'), 'dirty\n')

    const check = await service.checkRemoval({ sessionId: 's10' })
    expect(check.blocked).toBe(true)
    expect(check.blockers.map((b) => b.code)).toContain('dirty-untracked')

    const blocked = await service.remove({ sessionId: 's10' })
    expect(blocked.ok).toBe(false)
    expect(blocked.issues.map((i) => i.code)).toEqual(['removal-blocked'])
    expect(fs.existsSync(dir)).toBe(true)

    const unconfirmed = await service.remove({ sessionId: 's10', force: true })
    expect(unconfirmed.ok).toBe(false)
    expect(unconfirmed.issues.map((i) => i.code)).toEqual(['force-needs-confirmation'])
    expect(fs.existsSync(dir)).toBe(true)

    const forced = await service.remove({ sessionId: 's10', force: true, confirmed: true })
    expect(forced.ok).toBe(true)
    expect(forced.record?.state).toBe('removed')
    expect(fs.existsSync(dir)).toBe(false)
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('gate')
  }, 60_000)

  it('其它会话仍绑定该目录 → 拦下', async () => {
    const dir = target('shared')
    await service.create({ sessionId: 's11', sourceDir: repo, branch: 'task/shared', baseRef: 'HEAD', targetPath: dir })
    await service.create({ sessionId: 's12', sourceDir: repo, branch: 'task/shared-2', baseRef: 'HEAD', targetPath: target('shared-2') })
    // 第二个会话的记录改成指向同一目录（模拟两个会话共用一个工作树）
    const store = JSON.parse(fs.readFileSync(storage, 'utf-8'))
    store.records = store.records.map((record: Record<string, unknown>) =>
      record.sessionId === 's12' ? { ...record, worktreeRoot: dir } : record,
    )
    fs.writeFileSync(storage, JSON.stringify(store, null, 2), 'utf-8')

    const check = await service.checkRemoval({ sessionId: 's11' })
    expect(check.blockers.map((b) => b.code)).toContain('other-session')
    const blocked = await service.remove({ sessionId: 's11' })
    expect(blocked.ok).toBe(false)
  }, 60_000)

  it('仍在该目录跑的 shell → 拦下；别的目录的 shell 不算', async () => {
    const dir = target('shell')
    await service.create({ sessionId: 's13', sourceDir: repo, branch: 'task/shell', baseRef: 'HEAD', targetPath: dir })
    const inside = await service.checkRemoval({ sessionId: 's13', runningShellCwds: [path.join(dir, 'src')] })
    expect(inside.blockers.map((b) => b.code)).toContain('shell-running')
    const outside = await service.checkRemoval({ sessionId: 's13', runningShellCwds: [repo] })
    expect(outside.blockers.map((b) => b.code)).not.toContain('shell-running')
  }, 60_000)
})
