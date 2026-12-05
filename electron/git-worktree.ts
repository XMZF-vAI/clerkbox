/**
 * 每任务独立 Git worktree 的宿主实现（对标 ZCode 的 managed-worktree-tasks / removal-gate）。
 *
 * 判定全部在 src/lib/git-worktree.ts（纯函数，可单测）；这里只负责「以真实仓库路径 +
 * 参数数组调 git」、串行化、落盘记录、失败清理与移除执行。
 *
 * 三条硬规则：
 * 1. 绝不拼 shell 字符串：全部走 spawn('git', [...args])，路径带空格/中文原样传参；
 * 2. 先完整创建、复核通过才返回 ok —— 渲染层拿到 ok 之前不会把会话工作目录切过去；
 * 3. 清理只删「本次操作创建的目录」：清理前过 canRemoveCreatedDirectory（记录路径 +
 *    标记文件 / Git 登记 / 创建前不存在），主仓库根与主工作树永远不碰。
 *
 * 远程安全：本模块注册的全部通道都进 webui-server.ts 的 REMOTE_INVOKE_BLOCKLIST ——
 * 它们能创建/删除本机目录并执行 git，等同 executeCommand 同档危险。
 */
import { ipcMain } from 'electron'
import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parsePorcelainV2, runGit } from './git-service'
import {
  canRemoveCreatedDirectory,
  classifyWorktreeChanges,
  decideRemoval,
  evaluateRemovalGate,
  findWorktreeEntry,
  normalizeWorktreeRecord,
  parseWorktreeListPorcelain,
  planCarryChanges,
  revalidateWorktree,
  transitionWorktreeRecord,
  validateWorktreeTarget,
  type CarryConflict,
  type CarryPlan,
  type CarrySelection,
  type ClassifiedChanges,
  type RemovalBlocker,
  type WorktreeEntry,
  type WorktreeIssue,
  type WorktreeRecord,
} from '../src/lib/git-worktree'
import { comparableFolderPath } from '../src/lib/path-safety'
import type {
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult,
  GitWorktreePreviewRequest,
  GitWorktreePreviewResult,
  GitWorktreeRecordResult,
  GitWorktreeRemovalCheckRequest,
  GitWorktreeRemovalCheckResult,
  GitWorktreeRemoveRequest,
  GitWorktreeRemoveResult,
} from '../src/types/ipc'

/** 目录内的归属标记：清理/移除前据此确认「这个目录是我们这次建的」 */
const MARKER_FILE = '.clerkbox-worktree.json'
const WORKTREE_ADD_TIMEOUT_MS = 120_000
const CARRY_COPY_TIMEOUT_MS = 15_000

interface GitWorktreeStoreFile {
  version: 1
  records: unknown[]
}

/** 记录落盘：<userData>/git-worktrees.json。写入串行化 + 临时文件改名，避免半截文件。 */
class WorktreeStore {
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  read(): WorktreeRecord[] {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf-8')
    } catch {
      return []
    }
    let parsed: GitWorktreeStoreFile | null = null
    try {
      parsed = JSON.parse(raw) as GitWorktreeStoreFile
    } catch {
      return []
    }
    const list = Array.isArray(parsed?.records) ? parsed!.records : []
    const records: WorktreeRecord[] = []
    for (const item of list) {
      const record = normalizeWorktreeRecord(item)
      if (record) records.push(record)
    }
    return records
  }

  get(sessionId: string): WorktreeRecord | null {
    return this.read().find((record) => record.sessionId === sessionId) ?? null
  }

  /** 读改写串行执行：并发调用不会互相覆盖对方的记录 */
  update<T>(mutate: (records: WorktreeRecord[]) => { records: WorktreeRecord[]; result: T }): Promise<T> {
    const run = this.queue.then(() => {
      const { records, result } = mutate(this.read())
      const payload: GitWorktreeStoreFile = { version: 1, records }
      const tmp = `${this.file}.${process.pid}.tmp`
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8')
      fs.renameSync(tmp, this.file)
      return result
    })
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  upsert(record: WorktreeRecord): Promise<WorktreeRecord> {
    return this.update((records) => {
      const next = records.filter((item) => item.sessionId !== record.sessionId)
      next.push(record)
      return { records: next, result: record }
    })
  }
}

// ── git 执行 ──

/** 二进制安全的 git 调用（携带暂存内容用）：stdout 原样收 Buffer */
function runGitBuffer(cwd: string, args: string[], timeoutMs = CARRY_COPY_TIMEOUT_MS): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false
    let child
    try {
      child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
        cwd,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      })
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error) })
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(chunks), stderr })
    }
    child.on('error', (error) => {
      stderr += String(error)
      finish(-1)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      if (size < 64 * 1024 * 1024) {
        chunks.push(chunk)
        size += chunk.length
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 512 * 1024) stderr += chunk.toString('utf-8')
    })
    child.on('close', (code) => finish(code ?? -1))
  })
}

let gitProbe: Promise<boolean> | null = null

function isGitAvailable(): Promise<boolean> {
  if (!gitProbe) {
    gitProbe = runGit(os.tmpdir(), ['--version']).then((res) => res.code === 0)
  }
  return gitProbe
}

async function resolveRepoRoot(dir: string): Promise<string | null> {
  const res = await runGit(dir, ['rev-parse', '--show-toplevel'])
  if (res.code !== 0) return null
  const root = res.stdout.trim()
  return root ? path.normalize(root) : null
}

/** 路径存在就解析成真实路径（消掉 8.3 短路径与符号链接差异），不存在就原样返回 */
function resolveRealPath(target: string): string {
  try {
    // 必须用 native：JS 版 realpathSync 在 Windows 上原样保留 8.3 短名（RUNNER~1），
    // 而 git 登记的是长路径，两者永远对不上
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(target) : fs.realpathSync(target)
  } catch {
    return target
  }
}

async function listWorktrees(repoRoot: string): Promise<WorktreeEntry[]> {
  const res = await runGit(repoRoot, ['worktree', 'list', '--porcelain'])
  if (res.code !== 0) return []
  // git 登记的可能是 8.3 短路径（Windows runner 的 RUNNER~1、某些用户目录），
  // 与调用方手里的长路径字面量不等；比较前统一解析成真实路径
  return parseWorktreeListPorcelain(res.stdout).map((entry) => ({ ...entry, path: resolveRealPath(entry.path) }))
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  const res = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
  return res.code === 0
}

async function commitExists(repoRoot: string, ref: string): Promise<boolean> {
  const res = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return res.code === 0
}

async function readStatus(root: string): Promise<ClassifiedChanges> {
  const res = await runGit(root, ['status', '--porcelain=v2', '--untracked-files=all', '-z'])
  if (res.code !== 0) return { staged: [], unstaged: [], untracked: [], conflicted: [] }
  return classifyWorktreeChanges(parsePorcelainV2(res.stdout).records)
}

/** 某个 ref 下全部路径 → blob 哈希（用于判定「基线内容与源 HEAD 不同」的路径） */
async function readTreeBlobs(repoRoot: string, ref: string): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const res = await runGit(repoRoot, ['ls-tree', '-r', '-z', ref])
  if (res.code !== 0) return map
  for (const token of res.stdout.split('\0')) {
    if (!token) continue
    const tab = token.indexOf('\t')
    if (tab < 0) continue
    const meta = token.slice(0, tab).split(' ')
    const object = meta[2]
    const filePath = token.slice(tab + 1)
    if (object && filePath) map.set(filePath, object)
  }
  return map
}

async function readTrackedPaths(root: string): Promise<Set<string>> {
  const res = await runGit(root, ['ls-files', '-z'])
  const set = new Set<string>()
  if (res.code !== 0) return set
  for (const token of res.stdout.split('\0')) if (token) set.add(token)
  return set
}

function defaultTargetPath(repoRoot: string, branch: string): string {
  const safe = branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'worktree'
  return path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}-worktrees`, safe)
}

function markerPath(root: string): string {
  return path.join(root, MARKER_FILE)
}

function readMarkerOperationId(root: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(markerPath(root), 'utf-8')) as { operationId?: unknown }
    return typeof raw.operationId === 'string' && raw.operationId ? raw.operationId : null
  } catch {
    return null
  }
}

function writeMarker(root: string, record: WorktreeRecord): void {
  const payload = {
    operationId: record.operationId,
    sessionId: record.sessionId,
    repoRoot: record.repoRoot,
    branch: record.branch,
    baseRef: record.baseRef,
    createdAt: record.createdAt,
  }
  fs.writeFileSync(markerPath(root), JSON.stringify(payload, null, 2), 'utf-8')
}

function assertInsideRoot(root: string, relPath: string): string {
  const abs = path.resolve(root, relPath)
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Path escapes worktree root')
  return abs
}

function pathExists(target: string): boolean {
  try {
    fs.statSync(target)
    return true
  } catch {
    return false
  }
}

function isEmptyDirectory(target: string): boolean {
  try {
    return fs.readdirSync(target).length === 0
  } catch {
    return false
  }
}

/** 同一仓库的创建/移除串行执行：并行请求不会把同一个分支/目录抢成半成品 */
const repoLocks = new Map<string, Promise<unknown>>()

function withRepoLock<T>(repoRoot: string, task: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot
  const previous = repoLocks.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  repoLocks.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

function tailLine(res: { stdout: string | Buffer; stderr: string }): string {
  const out = typeof res.stdout === 'string' ? res.stdout : res.stdout.toString('utf-8')
  const text = (res.stderr || out).trim()
  return text.split('\n').filter(Boolean).slice(-1)[0] ?? ''
}

// ── 服务 ──

export interface GitWorktreeService {
  preview(request: GitWorktreePreviewRequest): Promise<GitWorktreePreviewResult>
  create(request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult>
  get(sessionId: string): Promise<GitWorktreeRecordResult>
  revalidateAll(): Promise<void>
  checkRemoval(request: GitWorktreeRemovalCheckRequest): Promise<GitWorktreeRemovalCheckResult>
  remove(request: GitWorktreeRemoveRequest): Promise<GitWorktreeRemoveResult>
}

export function createGitWorktreeService(storageFile: string): GitWorktreeService {
  const store = new WorktreeStore(storageFile)

  const revalidate = async (record: WorktreeRecord): Promise<WorktreeRecord> => {
    if (record.state === 'removed') return record
    const existsOnDisk = (() => {
      try {
        return fs.statSync(record.worktreeRoot).isDirectory()
      } catch {
        return false
      }
    })()
    const entries = existsOnDisk || record.state === 'ready' ? await listWorktrees(record.repoRoot) : []
    const entry = findWorktreeEntry(entries, resolveRealPath(record.worktreeRoot))
    const verdict = revalidateWorktree({
      registered: entry !== null,
      existsOnDisk,
      branchMatches: entry ? entry.branch === record.branch : false,
    })
    if (verdict.ok) {
      if (record.state === 'failed' && (record.failureCode === 'not-registered' || record.failureCode === 'missing-on-disk')) {
        const healed = transitionWorktreeRecord(record, 'ready')
        if (healed.ok) return store.upsert(healed.record)
      }
      return record
    }
    if (record.state === 'ready' || record.state === 'creating') {
      const failed = transitionWorktreeRecord(record, 'failed', { failureCode: verdict.failureCode })
      if (failed.ok) return store.upsert(failed.record)
    }
    return record
  }

  const preview = async (request: GitWorktreePreviewRequest): Promise<GitWorktreePreviewResult> => {
    const sourceDir = typeof request?.sourceDir === 'string' ? request.sourceDir : ''
    const empty: GitWorktreePreviewResult = {
      ok: false,
      issues: [],
      repoRoot: null,
      defaultTargetPath: null,
      currentBranch: null,
      headCommit: null,
      branches: [],
      changes: null,
    }
    if (!sourceDir || !path.isAbsolute(sourceDir)) {
      return { ...empty, issues: [{ code: 'invalid-request' }] }
    }
    if (!(await isGitAvailable())) return { ...empty, issues: [{ code: 'git-unavailable' }] }
    const repoRoot = await resolveRepoRoot(sourceDir)
    if (!repoRoot) return { ...empty, issues: [{ code: 'not-a-repository' }] }
    const [branchesRes, headRes, changes] = await Promise.all([
      runGit(repoRoot, ['for-each-ref', 'refs/heads', '--format=%(refname:short)']),
      runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']),
      readStatus(repoRoot),
    ])
    const currentRes = await runGit(repoRoot, ['symbolic-ref', '-q', '--short', 'HEAD'])
    const currentBranch = currentRes.code === 0 ? currentRes.stdout.trim() || null : null
    const branchHint = typeof request.branch === 'string' && request.branch.trim() ? request.branch.trim() : currentBranch ?? 'worktree'
    return {
      ok: true,
      issues: [],
      repoRoot,
      defaultTargetPath: defaultTargetPath(repoRoot, branchHint),
      currentBranch,
      headCommit: headRes.code === 0 ? headRes.stdout.trim() || null : null,
      branches: branchesRes.code === 0 ? branchesRes.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [],
      changes,
    }
  }

  const applyCarry = async (
    sourceRoot: string,
    targetRoot: string,
    plan: CarryPlan,
  ): Promise<{ carried: { staged: string[]; unstaged: string[]; untracked: string[] }; issues: WorktreeIssue[] }> => {
    const carried = { staged: [] as string[], unstaged: [] as string[], untracked: [] as string[] }
    const issues: WorktreeIssue[] = []
    for (const item of plan.items) {
      if (item.action === 'skip') continue
      try {
        const targetAbs = assertInsideRoot(targetRoot, item.path)
        if (item.action === 'delete') {
          if (pathExists(targetAbs)) fs.rmSync(targetAbs, { force: true })
          if (item.source === 'staged') await runGit(targetRoot, ['add', '-A', '--', item.path])
          carried[item.source].push(item.path)
          continue
        }
        let content: Buffer
        if (item.source === 'staged') {
          // 暂存内容取自源索引（cat-file blob :<path> 只读，不写源仓库的 index）
          const blob = await runGitBuffer(sourceRoot, ['cat-file', 'blob', `:${item.path}`])
          if (blob.code !== 0) throw new Error(tailLine(blob))
          content = blob.stdout
        } else {
          content = fs.readFileSync(assertInsideRoot(sourceRoot, item.path))
        }
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true })
        fs.writeFileSync(targetAbs, content)
        // 暂存内容在新工作树里保持暂存；未暂存/未跟踪只落工作区
        if (item.source === 'staged') {
          const addRes = await runGit(targetRoot, ['add', '--', item.path])
          if (addRes.code !== 0) throw new Error(tailLine(addRes))
        }
        carried[item.source].push(item.path)
      } catch (error) {
        issues.push({ code: 'creation-failed', detail: `${item.path}: ${error instanceof Error ? error.message : String(error)}` })
      }
    }
    return { carried, issues }
  }

  const create = async (request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult> => {
    const fail = (issues: WorktreeIssue[], record: WorktreeRecord | null = null): GitWorktreeCreateResult => ({
      ok: false,
      record,
      issues,
      carried: { staged: [], unstaged: [], untracked: [] },
      conflicts: [],
      skipped: [],
    })
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
    const sourceDir = typeof request?.sourceDir === 'string' ? request.sourceDir : ''
    const branch = typeof request?.branch === 'string' ? request.branch.trim() : ''
    const baseRef = typeof request?.baseRef === 'string' ? request.baseRef.trim() : ''
    if (!sessionId || !sourceDir || !path.isAbsolute(sourceDir) || !branch || !baseRef) {
      return fail([{ code: 'invalid-request' }])
    }
    if (!(await isGitAvailable())) return fail([{ code: 'git-unavailable' }])
    const sourceRoot = await resolveRepoRoot(sourceDir)
    if (!sourceRoot) return fail([{ code: 'not-a-repository' }])

    return withRepoLock(sourceRoot, async () => {
      const targetPath = request.targetPath?.trim() ? path.normalize(request.targetPath.trim()) : defaultTargetPath(sourceRoot, branch)
      const entries = await listWorktrees(sourceRoot)
      const issues = validateWorktreeTarget({
        targetPath,
        repoRoot: sourceRoot,
        entries,
        targetExists: pathExists(targetPath),
        branch,
        branchExists: await branchExists(sourceRoot, branch),
      })
      if (issues.length > 0) return fail(issues)
      if (!(await commitExists(sourceRoot, baseRef))) return fail([{ code: 'base-ref-unknown' }])

      // 并行创建的第二道闸：同仓库的记录里已经有同分支 / 同目录在飞或就绪
      const existingRecords = store.read()
      const conflicting = existingRecords.find(
        (record) =>
          record.sessionId !== sessionId &&
          record.state !== 'removed' &&
          (record.branch === branch || comparableFolderPath(record.worktreeRoot) === comparableFolderPath(targetPath)),
      )
      if (conflicting) return fail([{ code: 'record-conflict', detail: conflicting.sessionId }])

      const now = Date.now()
      const creating: WorktreeRecord = {
        sessionId,
        repoRoot: sourceRoot,
        worktreeRoot: targetPath,
        baseRef,
        branch,
        state: 'creating',
        operationId: randomUUID(),
        createdAt: now,
        updatedAt: now,
      }
      await store.upsert(creating)

      const parentDir = path.dirname(targetPath)
      const parentExisted = pathExists(parentDir)
      if (!parentExisted) fs.mkdirSync(parentDir, { recursive: true })

      const addRes = await runGit(sourceRoot, ['worktree', 'add', '-b', branch, targetPath, baseRef], WORKTREE_ADD_TIMEOUT_MS)
      if (addRes.code !== 0) {
        // 失败清理：只删本次创建且能证明归属的目录（创建前已确认不存在）
        await cleanupFailedCreation(creating, { existedBefore: false })
        if (!parentExisted && isEmptyDirectory(parentDir)) {
          try {
            fs.rmdirSync(parentDir)
          } catch {
            /* 目录被别人用上了就留着 */
          }
        }
        const failed = transitionWorktreeRecord(creating, 'failed', { failureCode: 'creation-failed' })
        const record = failed.ok ? await store.upsert(failed.record) : creating
        return fail([{ code: 'creation-failed', detail: tailLine(addRes) }], record)
      }

      const afterEntries = await listWorktrees(sourceRoot)
      const entry = findWorktreeEntry(afterEntries, resolveRealPath(targetPath))
      const onDisk = (() => {
        try {
          return fs.statSync(targetPath).isDirectory()
        } catch {
          return false
        }
      })()
      const verdict = revalidateWorktree({
        registered: entry !== null,
        existsOnDisk: onDisk,
        branchMatches: entry ? entry.branch === branch : false,
      })
      if (!verdict.ok) {
        await cleanupFailedCreation(creating, { existedBefore: false })
        const failed = transitionWorktreeRecord(creating, 'failed', { failureCode: 'verification-failed' })
        const record = failed.ok ? await store.upsert(failed.record) : creating
        return fail([{ code: 'verification-failed', detail: verdict.failureCode }], record)
      }

      const ready = transitionWorktreeRecord(creating, 'ready')
      if (!ready.ok) return fail([{ code: 'creation-failed', detail: ready.reason }], creating)
      try {
        writeMarker(targetPath, ready.record)
      } catch {
        /* 标记写不进去不影响可用性：清理时还有 Git 登记这条证据 */
      }
      const record = await store.upsert(ready.record)

      const result: GitWorktreeCreateResult = {
        ok: true,
        record,
        issues: [],
        carried: { staged: [], unstaged: [], untracked: [] },
        conflicts: [],
        skipped: [],
      }

      const carry = request.carry
      const selection: CarrySelection = {
        staged: Boolean(carry?.staged),
        unstaged: Boolean(carry?.unstaged),
        untracked: Boolean(carry?.untracked),
      }
      if (!selection.staged && !selection.unstaged && !selection.untracked) return result

      // 携带未提交改动：源侧只读（status / cat-file），源工作树的暂存状态一字不动
      const sourceChanges = await readStatus(sourceRoot)
      const targetChanges = await readStatus(targetPath)
      const headRef = (await runGit(sourceRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim()
      const [sourceBlobs, baseBlobs, targetTracked] = await Promise.all([
        headRef ? readTreeBlobs(sourceRoot, headRef) : Promise.resolve(new Map<string, string>()),
        readTreeBlobs(sourceRoot, baseRef),
        readTrackedPaths(targetPath),
      ])
      const divergentPaths: string[] = []
      for (const [filePath, baseBlob] of baseBlobs) {
        const sourceBlob = sourceBlobs.get(filePath)
        if (sourceBlob !== baseBlob) divergentPaths.push(filePath)
      }
      const sizes: Record<string, number> = {}
      const deletedPaths: string[] = []
      for (const item of [...sourceChanges.staged, ...sourceChanges.unstaged, ...sourceChanges.untracked]) {
        const abs = path.resolve(sourceRoot, item)
        try {
          const stat = fs.statSync(abs)
          sizes[item] = stat.isFile() ? stat.size : 0
        } catch {
          deletedPaths.push(item)
        }
      }
      const plan = planCarryChanges({
        changes: sourceChanges,
        deletedPaths,
        selection,
        target: {
          dirtyPaths: [...targetChanges.staged, ...targetChanges.unstaged, ...targetChanges.untracked],
          divergentPaths,
          existingPaths: [...targetTracked],
        },
        sizes,
      })
      const applied = await applyCarry(sourceRoot, targetPath, plan)
      return {
        ...result,
        issues: applied.issues,
        carried: applied.carried,
        conflicts: plan.conflicts,
        skipped: plan.skipped,
      }
    })
  }

  /** 失败清理：先证明目录归属，再删；删不动就留着并回报 cleanup-skipped */
  const cleanupFailedCreation = async (
    record: WorktreeRecord,
    facts: { existedBefore: boolean },
  ): Promise<void> => {
    if (!pathExists(record.worktreeRoot)) return
    const entries = await listWorktrees(record.repoRoot)
    const registered = findWorktreeEntry(entries, resolveRealPath(record.worktreeRoot)) !== null
    const decision = canRemoveCreatedDirectory({
      recordedPath: record.worktreeRoot,
      targetPath: record.worktreeRoot,
      markerOperationId: readMarkerOperationId(record.worktreeRoot),
      expectedOperationId: record.operationId,
      registered,
      existedBefore: facts.existedBefore,
      directoryEmpty: isEmptyDirectory(record.worktreeRoot),
      repoRoot: record.repoRoot,
      mainWorktreePath: entries[0]?.path ?? null,
    })
    if (!decision.ok) return
    if (registered) {
      await runGit(record.repoRoot, ['worktree', 'remove', '--force', record.worktreeRoot], WORKTREE_ADD_TIMEOUT_MS)
    }
    if (pathExists(record.worktreeRoot)) {
      try {
        fs.rmSync(record.worktreeRoot, { recursive: true, force: true })
      } catch {
        /* 删不动就留着：宁可残留一个已标记 failed 的目录，也不误删别人的东西 */
      }
    }
    await runGit(record.repoRoot, ['worktree', 'prune'])
    // 分支是本次操作新建的（创建前已校验不存在），目录没了就一并回收
    await runGit(record.repoRoot, ['branch', '-D', record.branch])
  }

  const get = async (sessionId: string): Promise<GitWorktreeRecordResult> => {
    const id = typeof sessionId === 'string' ? sessionId : ''
    if (!id) return { record: null, issues: [{ code: 'invalid-request' }] }
    const record = store.get(id)
    if (!record) return { record: null, issues: [] }
    return { record: await revalidate(record), issues: [] }
  }

  const revalidateAll = async (): Promise<void> => {
    for (const record of store.read()) await revalidate(record)
  }

  const gatherRemovalFacts = async (
    record: WorktreeRecord,
    request: { runningShellCwds?: string[]; otherSessionIds?: string[] },
  ) => {
    const changes = await readStatus(record.worktreeRoot)
    const entries = await listWorktrees(record.repoRoot)
    const boundRecords = store
      .read()
      .filter(
        (item) =>
          item.sessionId !== record.sessionId &&
          item.state !== 'removed' &&
          comparableFolderPath(item.worktreeRoot) === comparableFolderPath(record.worktreeRoot),
      )
      .map((item) => item.sessionId)
    const otherSessionIds = [...new Set([...boundRecords, ...(request.otherSessionIds ?? [])])]
    return {
      state: record.state,
      worktreeRoot: record.worktreeRoot,
      stagedPaths: changes.staged,
      unstagedPaths: changes.unstaged,
      untrackedPaths: changes.untracked,
      runningShellCwds: request.runningShellCwds ?? [],
      otherSessionIds,
      linkedWorktreePaths: entries.map((entry) => entry.path),
    }
  }

  const checkRemoval = async (request: GitWorktreeRemovalCheckRequest): Promise<GitWorktreeRemovalCheckResult> => {
    const id = typeof request?.sessionId === 'string' ? request.sessionId : ''
    if (!id) return { record: null, blocked: true, blockers: [], issues: [{ code: 'invalid-request' }] }
    const stored = store.get(id)
    if (!stored) return { record: null, blocked: true, blockers: [], issues: [{ code: 'invalid-request' }] }
    const record = await revalidate(stored)
    const gate = evaluateRemovalGate(await gatherRemovalFacts(record, request))
    return { record, blocked: gate.blocked, blockers: gate.blockers, issues: [] }
  }

  const remove = async (request: GitWorktreeRemoveRequest): Promise<GitWorktreeRemoveResult> => {
    const id = typeof request?.sessionId === 'string' ? request.sessionId : ''
    const fail = (issues: WorktreeIssue[], record: WorktreeRecord | null, blockers: RemovalBlocker[] = []): GitWorktreeRemoveResult => ({
      ok: false,
      record,
      blockers,
      issues,
    })
    if (!id) return fail([{ code: 'invalid-request' }], null)
    const stored = store.get(id)
    if (!stored) return fail([{ code: 'invalid-request' }], null)
    if (stored.state === 'removed') return { ok: true, record: stored, blockers: [], issues: [] }

    return withRepoLock(stored.repoRoot, async () => {
      const record = await revalidate(stored)
      const gate = evaluateRemovalGate(await gatherRemovalFacts(record, request))
      const decision = decideRemoval(gate.blockers, { force: Boolean(request.force), confirmed: Boolean(request.confirmed) })
      if (!decision.ok) return fail([{ code: decision.reason }], record, gate.blockers)

      const entries = await listWorktrees(record.repoRoot)
      const ownership = canRemoveCreatedDirectory({
        recordedPath: record.worktreeRoot,
        targetPath: record.worktreeRoot,
        markerOperationId: readMarkerOperationId(record.worktreeRoot),
        expectedOperationId: record.operationId,
        registered: findWorktreeEntry(entries, resolveRealPath(record.worktreeRoot)) !== null,
        existedBefore: false,
        directoryEmpty: isEmptyDirectory(record.worktreeRoot),
        repoRoot: record.repoRoot,
        mainWorktreePath: entries[0]?.path ?? null,
      })
      if (!ownership.ok) return fail([{ code: 'not-created-by-this-operation', detail: ownership.reason }], record, gate.blockers)

      const removing = transitionWorktreeRecord(record, 'removing')
      if (!removing.ok) return fail([{ code: 'removal-failed', detail: removing.reason }], record, gate.blockers)
      const removingRecord = await store.upsert(removing.record)

      const removeRes = await runGit(record.repoRoot, ['worktree', 'remove', '--force', record.worktreeRoot], WORKTREE_ADD_TIMEOUT_MS)
      if (removeRes.code !== 0 && pathExists(record.worktreeRoot)) {
        try {
          fs.rmSync(record.worktreeRoot, { recursive: true, force: true })
        } catch {
          const back = transitionWorktreeRecord(removingRecord, 'failed', { failureCode: 'removal-failed' })
          return fail([{ code: 'removal-failed', detail: tailLine(removeRes) }], back.ok ? await store.upsert(back.record) : removingRecord)
        }
      }
      await runGit(record.repoRoot, ['worktree', 'prune'])
      const removed = transitionWorktreeRecord(removingRecord, 'removed')
      if (!removed.ok) return fail([{ code: 'removal-failed', detail: removed.reason }], removingRecord)
      return { ok: true, record: await store.upsert(removed.record), blockers: gate.blockers, issues: [] }
    })
  }

  return { preview, create, get, revalidateAll, checkRemoval, remove }
}

let service: GitWorktreeService | null = null

/** 供 main.ts 在应用启动后复核全部记录（重启后的 Git 登记 + 磁盘路径核实） */
export function revalidateWorktreeRecordsOnStartup(userDataDir: string): Promise<void> {
  const svc = service ?? createGitWorktreeService(path.join(userDataDir, 'git-worktrees.json'))
  return svc.revalidateAll()
}

/**
 * 注册 IPC。宿主模式经 main.ts 的 monkey-patch 自动同步进 handlerRegistry，
 * 因此这些通道必须全部留在 webui-server.ts 的 REMOTE_INVOKE_BLOCKLIST 里。
 */
export function registerGitWorktreeIpcHandlers(userDataDir: string): void {
  service = createGitWorktreeService(path.join(userDataDir, 'git-worktrees.json'))
  ipcMain.handle('gitWorktreePreview', (_event, request: GitWorktreePreviewRequest) => service!.preview(request))
  ipcMain.handle('gitWorktreeCreate', (_event, request: GitWorktreeCreateRequest) => service!.create(request))
  ipcMain.handle('gitWorktreeGet', (_event, sessionId: string) => service!.get(String(sessionId)))
  ipcMain.handle('gitWorktreeCheckRemoval', (_event, request: GitWorktreeRemovalCheckRequest) => service!.checkRemoval(request))
  ipcMain.handle('gitWorktreeRemove', (_event, request: GitWorktreeRemoveRequest) => service!.remove(request))
}
