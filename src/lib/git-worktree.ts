/**
 * 「每任务独立 Git worktree」的纯逻辑（对标 ZCode 的 managed-worktree-tasks / removal-gate）。
 *
 * 这里只做判定，不碰 IO、不碰进程：校验、状态机、变更分类、携带计划、清理归属、
 * 移除闸门全部是可单测的纯函数；真正 spawn git 的部分在 electron/git-worktree.ts。
 *
 * 三条刻意保守的规则（宁可拒绝，也不要半成品工作树）：
 * 1. 分支一律新建 —— 已存在的分支、已被别的工作树检出的分支都拒绝；
 * 2. 携带未提交改动时，凡是目标侧「已有改动 / 基线内容不同 / 已有同名文件」一律判冲突，
 *    绝不静默覆盖，冲突清单原样交给界面；
 * 3. 清理只认「本次操作创建的目录」：路径对不上、标记不匹配、原本就存在的目录一律不动。
 */
import { comparableFolderPath, isAbsolutePath, isPathInside } from './path-safety'

// ── 记录与状态机 ──

export type WorktreeState = 'creating' | 'ready' | 'failed' | 'removing' | 'removed'

/** 宿主按会话保存的工作树记录（落盘字段全部是 ASCII 码点，不含中文） */
export interface WorktreeRecord {
  sessionId: string
  /** 主仓库根（git rev-parse --show-toplevel） */
  repoRoot: string
  /** 本次创建出来的独立工作目录 */
  worktreeRoot: string
  /** 新工作树从哪个 ref 起步（分支名或提交） */
  baseRef: string
  /** 为该工作树新建的分支 */
  branch: string
  state: WorktreeState
  /** 本次创建操作的 id；目录内的标记文件带同一个 id，用来证明「这是我们建的」 */
  operationId: string
  createdAt: number
  updatedAt: number
  /** 失败原因码（state=failed 时有值） */
  failureCode?: WorktreeFailureCode
}

export type WorktreeFailureCode =
  | 'not-registered'
  | 'missing-on-disk'
  | 'creation-failed'
  | 'verification-failed'
  | 'removal-failed'

const TRANSITIONS: Record<WorktreeState, readonly WorktreeState[]> = {
  creating: ['ready', 'failed'],
  ready: ['removing', 'failed'],
  failed: ['creating', 'ready', 'removing', 'removed'],
  removing: ['removed', 'failed', 'ready'],
  removed: [],
}

/** 状态机：只允许沿这张表走，其余一律拒绝（防止把半成品当成可用） */
export function canTransitionWorktreeState(from: WorktreeState, to: WorktreeState): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false
}

export type WorktreeTransition =
  | { ok: true; record: WorktreeRecord }
  | { ok: false; reason: 'invalid-transition' }

export function transitionWorktreeRecord(
  record: WorktreeRecord,
  to: WorktreeState,
  patch: { failureCode?: WorktreeFailureCode; now?: number } = {},
): WorktreeTransition {
  if (!canTransitionWorktreeState(record.state, to)) return { ok: false, reason: 'invalid-transition' }
  const next: WorktreeRecord = {
    ...record,
    state: to,
    updatedAt: patch.now ?? Date.now(),
    failureCode: to === 'failed' ? patch.failureCode ?? record.failureCode : undefined,
  }
  return { ok: true, record: next }
}

// ── 校验 ──

export type WorktreeIssueCode =
  | 'invalid-request'
  | 'git-unavailable'
  | 'not-a-repository'
  | 'invalid-branch'
  | 'invalid-base-ref'
  | 'invalid-path'
  | 'path-exists'
  | 'path-inside-repo'
  | 'path-inside-worktree'
  | 'branch-exists'
  | 'branch-in-use'
  | 'base-ref-unknown'
  | 'record-conflict'
  | 'creation-failed'
  | 'verification-failed'
  | 'not-ready'
  | 'not-created-by-this-operation'
  | 'removal-blocked'
  | 'force-needs-confirmation'
  | 'removal-failed'
  | 'cleanup-skipped'

export interface WorktreeIssue {
  code: WorktreeIssueCode
  /** 英文技术细节（git stderr 尾行等），界面按 code 出文案，细节只做补充 */
  detail?: string
}

/** `git worktree list --porcelain` 的一条记录 */
export interface WorktreeEntry {
  path: string
  /** 检出的分支名（detached 时为 null） */
  branch: string | null
  head: string | null
  bare: boolean
  detached: boolean
  locked: boolean
  prunable: boolean
}

/**
 * 解析 `git worktree list --porcelain`（非 -z：每条记录以空行分隔，路径原样一行）。
 * 用 --porcelain 而不是默认输出：默认输出会截断长路径并把分支写成 `[branch]`。
 */
export function parseWorktreeListPorcelain(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | null = null
  const flush = () => {
    if (current) entries.push(current)
    current = null
  }
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (!line) {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      current = {
        path: line.slice('worktree '.length).trim(),
        branch: null,
        head: null,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      }
      continue
    }
    if (!current) continue
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim() || null
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '') || null
    else if (line === 'bare') current.bare = true
    else if (line === 'detached') current.detached = true
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true
  }
  flush()
  return entries
}

/** 分支名是否已被某个工作树检出（占用） */
export function isBranchCheckedOut(entries: readonly WorktreeEntry[], branch: string): boolean {
  return entries.some((entry) => entry.branch !== null && entry.branch === branch)
}

export function findWorktreeEntry(entries: readonly WorktreeEntry[], target: string): WorktreeEntry | null {
  const comparable = comparableFolderPath(target)
  return entries.find((entry) => comparableFolderPath(entry.path) === comparable) ?? null
}

/** 严格包含（相等不算）：避免「目标就是仓库根本身」被当成「在仓库里」之外的合法值 */
export function isStrictlyInside(child: string, parent: string): boolean {
  if (!child || !parent) return false
  return isPathInside(child, parent) && comparableFolderPath(child) !== comparableFolderPath(parent)
}

export type BranchNameCheck = { ok: true } | { ok: false; code: 'invalid-branch' }

/**
 * 分支名合法性（git check-ref-format --branch 的子集）。
 * 刻意比 git 略严：控制字符、空白、`..`、`@{`、以 `-`/`.` 开头、`.lock` 结尾一律拒绝。
 */
export function validateBranchName(branch: string): BranchNameCheck {
  if (typeof branch !== 'string') return { ok: false, code: 'invalid-branch' }
  const name = branch.trim()
  if (!name || name !== branch) return { ok: false, code: 'invalid-branch' }
  if (name.length > 200) return { ok: false, code: 'invalid-branch' }
  if (name === 'HEAD' || name === '@') return { ok: false, code: 'invalid-branch' }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(name)) return { ok: false, code: 'invalid-branch' }
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return { ok: false, code: 'invalid-branch' }
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return { ok: false, code: 'invalid-branch' }
  if (name.endsWith('.') || name.endsWith('.lock')) return { ok: false, code: 'invalid-branch' }
  for (const part of name.split('/')) {
    if (!part) return { ok: false, code: 'invalid-branch' }
    if (part.startsWith('.') || part.endsWith('.lock')) return { ok: false, code: 'invalid-branch' }
  }
  return { ok: true }
}

export interface WorktreeTargetCheckInput {
  targetPath: string
  repoRoot: string
  entries: readonly WorktreeEntry[]
  /** 目标路径此刻是否已存在（宿主 stat 出来的） */
  targetExists: boolean
  branch: string
  /** 该分支是否已经存在于 refs/heads（宿主 show-ref 出来的） */
  branchExists: boolean
}

/**
 * 创建前的全部校验。顺序刻意固定：先看参数形状，再看路径，最后看分支 ——
 * 路径与分支的报错码不同，界面要分别出文案。
 */
export function validateWorktreeTarget(input: WorktreeTargetCheckInput): WorktreeIssue[] {
  const issues: WorktreeIssue[] = []
  const target = typeof input.targetPath === 'string' ? input.targetPath.trim() : ''
  if (!target || !isAbsolutePath(target)) {
    issues.push({ code: 'invalid-path' })
    return issues
  }
  if (input.targetExists) issues.push({ code: 'path-exists' })
  if (isPathInside(target, input.repoRoot)) issues.push({ code: 'path-inside-repo' })
  else if (input.entries.some((entry) => isPathInside(target, entry.path))) issues.push({ code: 'path-inside-worktree' })

  const branchCheck = validateBranchName(input.branch)
  if (!branchCheck.ok) issues.push({ code: branchCheck.code })
  else if (isBranchCheckedOut(input.entries, input.branch)) issues.push({ code: 'branch-in-use' })
  else if (input.branchExists) issues.push({ code: 'branch-exists' })
  return issues
}

// ── 变更分类与携带计划 ──

/** `git status --porcelain=v2` 的最小形状（宿主从 git-service 的解析结果投影过来） */
export interface WorktreeStatusRecord {
  path: string
  /** 暂存区一侧的变更类型（null = 无） */
  stagedKind: string | null
  /** 工作区一侧的变更类型（null = 无；'untracked' = 未跟踪） */
  unstagedKind: string | null
}

export interface ClassifiedChanges {
  /** 已暂存（含部分暂存文件） */
  staged: string[]
  /** 未暂存的已跟踪改动 */
  unstaged: string[]
  /** 未跟踪文件 */
  untracked: string[]
  /** 合并冲突路径：不参与携带，界面单独提示 */
  conflicted: string[]
}

/**
 * 把 porcelain 记录拆成三类。同一路径可以同时出现在 staged 与 unstaged（部分暂存），
 * 这不是重复：两侧内容不同，携带时按各自口径取内容。
 */
export function classifyWorktreeChanges(records: readonly WorktreeStatusRecord[]): ClassifiedChanges {
  const staged = new Set<string>()
  const unstaged = new Set<string>()
  const untracked = new Set<string>()
  const conflicted = new Set<string>()
  for (const record of records) {
    const path = typeof record?.path === 'string' ? record.path : ''
    if (!path) continue
    const stagedKind = record.stagedKind ?? null
    const unstagedKind = record.unstagedKind ?? null
    if (stagedKind === 'conflict' || unstagedKind === 'conflict') {
      conflicted.add(path)
      continue
    }
    if (stagedKind) staged.add(path)
    if (unstagedKind === 'untracked') untracked.add(path)
    else if (unstagedKind) unstaged.add(path)
  }
  const sorted = (set: Set<string>): string[] => [...set].sort((a, b) => a.localeCompare(b))
  return { staged: sorted(staged), unstaged: sorted(unstaged), untracked: sorted(untracked), conflicted: sorted(conflicted) }
}

export type CarrySource = 'staged' | 'unstaged' | 'untracked'

export interface CarrySelection {
  staged: boolean
  unstaged: boolean
  untracked: boolean
}

export interface CarryTargetState {
  /** 目标工作树里已有未提交改动或未跟踪内容的路径 */
  dirtyPaths: readonly string[]
  /** 目标基线 ref 与源 HEAD 在该路径上内容不同的路径 */
  divergentPaths: readonly string[]
  /** 目标工作树里已经存在的路径 */
  existingPaths: readonly string[]
}

export type CarryConflictReason = 'target-has-changes' | 'base-differs' | 'target-has-file'

export interface CarryConflict {
  path: string
  source: CarrySource
  reason: CarryConflictReason
}

export interface CarryPlanItem {
  path: string
  source: CarrySource
  /** write=写入目标；delete=在目标删除（源侧是删除）；skip=不动目标 */
  action: 'write' | 'delete' | 'skip'
  reason?: CarryConflictReason | 'limit-exceeded' | 'conflicted-source'
}

export interface CarryPlan {
  items: CarryPlanItem[]
  conflicts: CarryConflict[]
  /** 因上限被跳过的条目（不覆盖、不报错，界面按「超出上限」提示） */
  skipped: Array<{ path: string; source: CarrySource; reason: 'limit-exceeded' }>
}

export const DEFAULT_CARRY_LIMITS = { maxFiles: 200, maxBytes: 8 * 1024 * 1024 } as const

export interface CarryPlanInput {
  changes: ClassifiedChanges
  /** 每个路径在源侧是否被删除（del 变更）；缺失 = 未删除 */
  deletedPaths?: readonly string[]
  selection: CarrySelection
  target: CarryTargetState
  /** 源侧文件大小（字节），用于总量上限；缺失的按 0 计 */
  sizes?: Readonly<Record<string, number>>
  limits?: { maxFiles: number; maxBytes: number }
}

/**
 * 生成携带计划：区分 staged / unstaged / untracked，逐条判定冲突与上限。
 * 冲突条目一律 skip —— 目标侧已有的改动、基线不同的内容、已存在的同名文件都不碰。
 */
export function planCarryChanges(input: CarryPlanInput): CarryPlan {
  const limits = input.limits ?? DEFAULT_CARRY_LIMITS
  const dirty = new Set(input.target.dirtyPaths)
  const divergent = new Set(input.target.divergentPaths)
  const existing = new Set(input.target.existingPaths)
  const deleted = new Set(input.deletedPaths ?? [])
  const conflicted = new Set(input.changes.conflicted)

  const items: CarryPlanItem[] = []
  const conflicts: CarryConflict[] = []
  const skipped: CarryPlan['skipped'] = []
  let fileCount = 0
  let totalBytes = 0

  const push = (path: string, source: CarrySource): void => {
    if (conflicted.has(path)) {
      items.push({ path, source, action: 'skip', reason: 'conflicted-source' })
      return
    }
    const conflictReason: CarryConflictReason | null = dirty.has(path)
      ? 'target-has-changes'
      : source === 'untracked'
        ? existing.has(path)
          ? 'target-has-file'
          : null
        : divergent.has(path)
          ? 'base-differs'
          : null
    if (conflictReason) {
      items.push({ path, source, action: 'skip', reason: conflictReason })
      conflicts.push({ path, source, reason: conflictReason })
      return
    }
    const size = Math.max(0, Number(input.sizes?.[path] ?? 0) || 0)
    if (fileCount + 1 > limits.maxFiles || totalBytes + size > limits.maxBytes) {
      items.push({ path, source, action: 'skip', reason: 'limit-exceeded' })
      skipped.push({ path, source, reason: 'limit-exceeded' })
      return
    }
    fileCount += 1
    totalBytes += size
    items.push({ path, source, action: deleted.has(path) ? 'delete' : 'write' })
  }

  if (input.selection.staged) for (const path of input.changes.staged) push(path, 'staged')
  if (input.selection.unstaged) for (const path of input.changes.unstaged) push(path, 'unstaged')
  if (input.selection.untracked) for (const path of input.changes.untracked) push(path, 'untracked')
  // 源侧冲突文件不在任何一类里（两侧都是半截冲突），但仍要显式出现在计划中：
  // 「这个文件没带走」必须让界面看得见，不能靠它缺席来表达。source 只为满足类型。
  for (const path of input.changes.conflicted) {
    if (!items.some((item) => item.path === path)) {
      items.push({ path, source: 'unstaged', action: 'skip', reason: 'conflicted-source' })
    }
  }
  return { items, conflicts, skipped }
}

// ── 清理归属 ──

export interface CleanupEvidence {
  /** 本次操作记录下来的目标路径 */
  recordedPath: string
  /** 磁盘上实际要删的路径 */
  targetPath: string
  /** 目录内标记文件里的 operationId；标记不存在为 null */
  markerOperationId: string | null
  /** 本次操作的 id */
  expectedOperationId: string
  /** git worktree list 里该路径是否已登记 */
  registered: boolean
  /** 创建前该路径是否已经存在（宿主在创建前 stat 过） */
  existedBefore: boolean
  /** 目录当前是否为空 */
  directoryEmpty: boolean
  repoRoot: string
  /** 主工作树路径（git worktree list 的第一条） */
  mainWorktreePath: string | null
}

export type CleanupRefusal =
  | 'path-mismatch'
  | 'is-repo-root'
  | 'is-main-worktree'
  | 'not-created-by-this-operation'

export type CleanupDecision = { ok: true } | { ok: false; reason: CleanupRefusal }

/**
 * 清理闸门：只删「本次操作创建的目录」。
 * 归属证据三选一：标记文件 operationId 对得上 / git 已登记该路径 / 创建前不存在且目录为空。
 * 主仓库根与主工作树永远不删。
 */
export function canRemoveCreatedDirectory(evidence: CleanupEvidence): CleanupDecision {
  if (comparableFolderPath(evidence.recordedPath) !== comparableFolderPath(evidence.targetPath)) {
    return { ok: false, reason: 'path-mismatch' }
  }
  if (comparableFolderPath(evidence.targetPath) === comparableFolderPath(evidence.repoRoot)) {
    return { ok: false, reason: 'is-repo-root' }
  }
  if (
    evidence.mainWorktreePath &&
    comparableFolderPath(evidence.targetPath) === comparableFolderPath(evidence.mainWorktreePath)
  ) {
    return { ok: false, reason: 'is-main-worktree' }
  }
  const markerMatches =
    evidence.markerOperationId !== null && evidence.markerOperationId === evidence.expectedOperationId
  const createdEmpty = !evidence.existedBefore && evidence.directoryEmpty
  if (!markerMatches && !evidence.registered && !createdEmpty) {
    return { ok: false, reason: 'not-created-by-this-operation' }
  }
  return { ok: true }
}

// ── 移除闸门 ──

export type RemovalBlockCode =
  | 'dirty-staged'
  | 'dirty-unstaged'
  | 'dirty-untracked'
  | 'shell-running'
  | 'other-session'
  | 'linked-worktree'
  | 'not-ready'

export interface RemovalBlocker {
  code: RemovalBlockCode
  /** 相关路径 / 会话 id / 工作树路径，界面按需展示明细 */
  items?: string[]
}

export interface RemovalFacts {
  state: WorktreeState
  worktreeRoot: string
  stagedPaths: readonly string[]
  unstagedPaths: readonly string[]
  untrackedPaths: readonly string[]
  /** 仍在跑的 shell 的工作目录（渲染层提供，宿主按路径包含关系筛） */
  runningShellCwds: readonly string[]
  /** 仍然绑定在该目录上的其它会话 */
  otherSessionIds: readonly string[]
  /** 登记在该目录内部（嵌套）的其它链接工作树 */
  linkedWorktreePaths: readonly string[]
}

export interface RemovalGateResult {
  blocked: boolean
  blockers: RemovalBlocker[]
}

/**
 * 移除闸门：关闭会话、归档会话都不等于可以删目录。
 * 四类事实逐条出理由（脏内容 / 在跑的 shell / 其它会话 / 嵌套链接工作树），不做合并。
 */
export function evaluateRemovalGate(facts: RemovalFacts): RemovalGateResult {
  const blockers: RemovalBlocker[] = []
  // creating / removing 是瞬时态：此刻删目录等于和正在跑的创建/删除抢同一份磁盘状态
  if (facts.state === 'creating' || facts.state === 'removing') blockers.push({ code: 'not-ready' })
  if (facts.stagedPaths.length > 0) blockers.push({ code: 'dirty-staged', items: [...facts.stagedPaths] })
  if (facts.unstagedPaths.length > 0) blockers.push({ code: 'dirty-unstaged', items: [...facts.unstagedPaths] })
  if (facts.untrackedPaths.length > 0) blockers.push({ code: 'dirty-untracked', items: [...facts.untrackedPaths] })

  const shells = facts.runningShellCwds.filter((cwd) => isPathInside(cwd, facts.worktreeRoot))
  if (shells.length > 0) blockers.push({ code: 'shell-running', items: [...shells] })

  if (facts.otherSessionIds.length > 0) blockers.push({ code: 'other-session', items: [...facts.otherSessionIds] })

  const linked = facts.linkedWorktreePaths.filter((path) => isStrictlyInside(path, facts.worktreeRoot))
  if (linked.length > 0) blockers.push({ code: 'linked-worktree', items: [...linked] })

  return { blocked: blockers.length > 0, blockers }
}

export type RemovalDecision =
  | { ok: true; forced: boolean }
  | { ok: false; reason: 'removal-blocked' | 'force-needs-confirmation' }

/** 强制移除必须带用户显式确认（confirmed），否则宁可拒绝 */
export function decideRemoval(
  blockers: readonly RemovalBlocker[],
  options: { force?: boolean; confirmed?: boolean },
): RemovalDecision {
  if (blockers.length === 0) return { ok: true, forced: false }
  if (!options.force) return { ok: false, reason: 'removal-blocked' }
  if (!options.confirmed) return { ok: false, reason: 'force-needs-confirmation' }
  return { ok: true, forced: true }
}

// ── 恢复期复核 ──

export interface RevalidationEvidence {
  /** git worktree list 里是否登记了该路径 */
  registered: boolean
  /** 磁盘上该路径是否是目录 */
  existsOnDisk: boolean
  /** 登记的分支是否仍是我们记录的那个 */
  branchMatches: boolean
}

export type RevalidationResult =
  | { ok: true }
  | { ok: false; failureCode: Extract<WorktreeFailureCode, 'not-registered' | 'missing-on-disk'> }

/** 重启/恢复时的复核：Git 登记与磁盘路径两头都要核实，缺一头就判失败 */
export function revalidateWorktree(evidence: RevalidationEvidence): RevalidationResult {
  if (!evidence.existsOnDisk) return { ok: false, failureCode: 'missing-on-disk' }
  if (!evidence.registered) return { ok: false, failureCode: 'not-registered' }
  if (!evidence.branchMatches) return { ok: false, failureCode: 'not-registered' }
  return { ok: true }
}

// ── 记录规范化（落盘读回来的东西不可信）──

export function normalizeWorktreeRecord(value: unknown): WorktreeRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const text = (key: string): string | null => (typeof raw[key] === 'string' && raw[key] ? (raw[key] as string) : null)
  const sessionId = text('sessionId')
  const repoRoot = text('repoRoot')
  const worktreeRoot = text('worktreeRoot')
  const branch = text('branch')
  if (!sessionId || !repoRoot || !worktreeRoot || !branch) return null
  const state = raw.state
  if (state !== 'creating' && state !== 'ready' && state !== 'failed' && state !== 'removing' && state !== 'removed') {
    return null
  }
  const failureCode = typeof raw.failureCode === 'string' ? (raw.failureCode as WorktreeFailureCode) : undefined
  return {
    sessionId,
    repoRoot,
    worktreeRoot,
    baseRef: text('baseRef') ?? '',
    branch,
    state,
    operationId: text('operationId') ?? '',
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    ...(failureCode ? { failureCode } : {}),
  }
}
