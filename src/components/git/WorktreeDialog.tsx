/**
 * 「独立工作目录」创建对话框（新建任务 / 分叉共用）。
 *
 * 流程刻意固定：先预览（仓库、分支、未提交改动）→ 用户填新分支 + 起始 ref + 目录 →
 * 宿主完整创建并复核 → 拿到 ok 才把会话工作目录切过去。创建失败时对话框只报错，
 * 会话留在原目录（渲染层根本没有绑定动作可执行）。
 *
 * 携带未提交改动是可选且受限的：staged / unstaged / untracked 分开勾，冲突文件一律
 * 不覆盖，冲突清单原样列出来。
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CircleAlert, FolderGit2, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { ipc } from '../../lib/ipc-client'
import type { ForkError } from '../../lib/session-fork'
import { useChatStore } from '../../stores/chat-store'
import type {
  GitWorktreeCreateResult,
  GitWorktreePreviewResult,
} from '../../types/ipc'
import type { CarryConflict, WorktreeIssueCode } from '../../lib/git-worktree'

const FORK_ERROR_KEYS: Record<ForkError, string> = {
  'source-not-found': 'chat.fork.errors.sourceNotFound',
  'anchor-not-found': 'chat.fork.errors.anchorNotFound',
  'anchor-not-closed': 'chat.fork.errors.anchorNotClosed',
  'history-changed': 'chat.fork.errors.historyChanged',
  'session-busy': 'chat.fork.errors.sessionBusy',
  'host-failed': 'chat.fork.errors.hostFailed',
}

export interface WorktreeDialogProps {
  mode: 'new-task' | 'fork'
  /** 分叉源会话（mode='fork' 时必填） */
  sourceSessionId?: string
  /** 分叉锚点消息（mode='fork' 时必填） */
  anchorMessageId?: string
  /** 会话当前工作目录：用来定位仓库 */
  sourceDir?: string
  onClose: () => void
}

export default function WorktreeDialog({
  mode,
  sourceSessionId,
  anchorMessageId,
  sourceDir,
  onClose,
}: WorktreeDialogProps) {
  const { t } = useTranslation()
  const createSession = useChatStore((s) => s.createSession)
  const forkSession = useChatStore((s) => s.forkSession)
  const updateSessionWorkingDir = useChatStore((s) => s.updateSessionWorkingDir)

  const [preview, setPreview] = useState<GitWorktreePreviewResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [branch, setBranch] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [targetPath, setTargetPath] = useState('')
  const [carryStaged, setCarryStaged] = useState(false)
  const [carryUnstaged, setCarryUnstaged] = useState(false)
  const [carryUntracked, setCarryUntracked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [result, setResult] = useState<GitWorktreeCreateResult | null>(null)
  const branchRef = useRef<HTMLInputElement>(null)
  const dialogRef = useModalAccessibility(() => { if (!busy) onClose() }, branchRef)

  useEffect(() => {
    let disposed = false
    if (!sourceDir) {
      setLoading(false)
      return
    }
    setLoading(true)
    ipc
      .gitWorktreePreview({ sourceDir })
      .then((res) => {
        if (disposed) return
        setPreview(res)
        if (res.defaultTargetPath) setTargetPath(res.defaultTargetPath)
        if (res.currentBranch) setBaseRef(res.currentBranch)
      })
      .catch((error) => {
        if (!disposed) setFailure(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!disposed) setLoading(false)
      })
    return () => {
      disposed = true
    }
  }, [sourceDir])

  const changes = preview?.changes ?? null
  const hasChanges = Boolean(
    changes && (changes.staged.length > 0 || changes.unstaged.length > 0 || changes.untracked.length > 0),
  )

  const issueText = (code: WorktreeIssueCode): string => t(`git.worktree.errors.${code}`)

  const submit = async () => {
    if (busy || !preview?.ok || !preview.repoRoot) return
    const trimmedBranch = branch.trim()
    const trimmedBase = baseRef.trim() || preview.currentBranch || 'HEAD'
    if (!trimmedBranch) return
    setBusy(true)
    setFailure(null)
    try {
      // 先拿到会话：新建任务直接建空会话；分叉要先请宿主复制历史（失败即停，不建工作树）
      let sessionId: string
      if (mode === 'fork') {
        if (!sourceSessionId || !anchorMessageId) throw new Error('invalid-request')
        const forked = await forkSession(sourceSessionId, anchorMessageId)
        if (!forked.ok) {
          setFailure(t(FORK_ERROR_KEYS[forked.error]))
          return
        }
        sessionId = forked.sessionId
      } else {
        sessionId = createSession({ activate: true })
      }

      const created = await ipc.gitWorktreeCreate({
        sessionId,
        sourceDir: sourceDir!,
        branch: trimmedBranch,
        baseRef: trimmedBase,
        targetPath: targetPath.trim() || undefined,
        carry: { staged: carryStaged, unstaged: carryUnstaged, untracked: carryUntracked },
      })
      // 只有宿主复核通过才绑定：失败时这个会话仍停在原目录
      if (created.ok && created.record) updateSessionWorkingDir(sessionId, created.record.worktreeRoot)
      setResult(created)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const conflicts = result?.conflicts ?? []
  const skipped = result?.skipped ?? []
  const carried = result?.carried

  const renderBody = () => {
    if (loading) {
      return (
        <div className="flex items-center gap-2 py-6 text-ui-xs text-dark-onSurfaceVariant">
          <Loader2 size={13} className="animate-spin" />
          {t('git.loading')}
        </div>
      )
    }
    if (!preview || !preview.ok) {
      return (
        <p role="alert" className="py-4 text-ui-xs text-md-error">
          {preview?.issues[0] ? issueText(preview.issues[0].code) : t('git.worktree.loadFailed')}
        </p>
      )
    }
    if (result) {
      return (
        <div className="space-y-3 text-ui-xs">
          {result.ok && result.record ? (
            <>
              <p className="text-md-success">{t('git.worktree.ready')}</p>
              <p className="break-all text-dark-onSurfaceVariant">
                    {t('git.worktree.readyDetail', { branch: result.record.branch, path: result.record.worktreeRoot })}
              </p>
              {carried && (carried.staged.length > 0 || carried.unstaged.length > 0 || carried.untracked.length > 0) && (
                <p className="text-dark-onSurfaceVariant">
                  {t('git.worktree.carriedSummary', {
                    staged: carried.staged.length,
                    unstaged: carried.unstaged.length,
                    untracked: carried.untracked.length,
                  })}
                </p>
              )}
            </>
          ) : (
            <p role="alert" className="text-md-error">{t('git.worktree.failureTitle')}</p>
          )}
          {result.issues.length > 0 && (
            <ul className="space-y-1 text-md-error">
              {result.issues.map((issue, index) => (
                <li key={`${issue.code}:${index}`} className="break-all">
                  {issueText(issue.code)}
                  {issue.detail ? ` — ${issue.detail}` : ''}
                </li>
              ))}
            </ul>
          )}
          {conflicts.length > 0 && (
            <div>
              <p className="mb-1 text-md-warning">{t('git.worktree.conflictsTitle')}</p>
              <ul className="space-y-1">
                {conflicts.map((conflict: CarryConflict) => (
                  <li key={`${conflict.source}:${conflict.path}`} className="break-all text-dark-onSurfaceVariant">
                    <span className="font-mono">{conflict.path}</span>
                    {' · '}
                    {t(`git.worktree.conflictReasons.${conflict.reason}`)}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {skipped.length > 0 && (
            <div>
              <p className="mb-1 text-dark-onSurfaceVariant">{t('git.worktree.skippedTitle')}</p>
              <ul className="space-y-1">
                {skipped.map((item) => (
                  <li key={`${item.source}:${item.path}`} className="break-all font-mono text-dark-onSurfaceVariant/70">
                    {item.path}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )
    }
    return (
      <div className="space-y-3 text-ui-xs">
        <p className="text-dark-onSurfaceVariant">{t('git.worktree.intro')}</p>
        <label className="block">
          <span className="mb-1 block text-dark-onSurfaceVariant">{t('git.worktree.branchLabel')}</span>
          <input
            ref={branchRef}
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder={t('git.worktree.branchPlaceholder')}
            className="md-focus w-full rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer px-2.5 py-2 text-ui-sm outline-none focus:border-md-primary/50"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-dark-onSurfaceVariant">{t('git.worktree.baseRefLabel')}</span>
          <input
            list="worktree-base-refs"
            value={baseRef}
            onChange={(e) => setBaseRef(e.target.value)}
            placeholder={t('git.worktree.baseRefPlaceholder')}
            className="md-focus w-full rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer px-2.5 py-2 text-ui-sm outline-none focus:border-md-primary/50"
          />
          <datalist id="worktree-base-refs">
            {preview.branches.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <span className="mt-1 block text-dark-onSurfaceVariant/60">{t('git.worktree.baseRefHint')}</span>
        </label>
        <label className="block">
          <span className="mb-1 block text-dark-onSurfaceVariant">{t('git.worktree.targetPathLabel')}</span>
          <input
            value={targetPath}
            onChange={(e) => setTargetPath(e.target.value)}
            className="md-focus w-full rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer px-2.5 py-2 font-mono text-ui-xs outline-none focus:border-md-primary/50"
          />
        </label>
        <div>
          <p className="mb-1 text-dark-onSurfaceVariant">{t('git.worktree.carryTitle')}</p>
          {hasChanges ? (
            <div className="space-y-1">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={carryStaged} onChange={(e) => setCarryStaged(e.target.checked)} className="accent-md-primary" />
                {t('git.worktree.carryStaged', { count: changes?.staged.length ?? 0 })}
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={carryUnstaged} onChange={(e) => setCarryUnstaged(e.target.checked)} className="accent-md-primary" />
                {t('git.worktree.carryUnstaged', { count: changes?.unstaged.length ?? 0 })}
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={carryUntracked} onChange={(e) => setCarryUntracked(e.target.checked)} className="accent-md-primary" />
                {t('git.worktree.carryUntracked', { count: changes?.untracked.length ?? 0 })}
              </label>
            </div>
          ) : (
            <p className="text-dark-onSurfaceVariant/60">{t('git.worktree.carryEmpty')}</p>
          )}
        </div>
      </div>
    )
  }

  return typeof document === 'undefined' ? null : createPortal((
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 animate-fade-in"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-label={t(mode === 'fork' ? 'git.worktree.forkTitle' : 'git.worktree.newTaskTitle')}
        className="w-[520px] max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-6rem)] bg-dark-surfaceDim text-dark-onSurface rounded-md3-xl border border-dark-onSurfaceVariant/10 flex flex-col shadow-elevation-3 animate-pop-in outline-none overflow-hidden"
      >
        <div className="flex items-center gap-2 px-5 py-3.5 border-b border-dark-onSurfaceVariant/10">
          <FolderGit2 size={15} className="text-md-primary" />
          <h2 className="text-ui-sm font-semibold">
            {t(mode === 'fork' ? 'git.worktree.forkTitle' : 'git.worktree.newTaskTitle')}
          </h2>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">{renderBody()}</div>
        {failure && (
          <div className="flex items-start gap-1.5 px-5 py-2 text-ui-xs text-md-error">
            <CircleAlert size={13} className="mt-0.5 shrink-0" />
            <span className="break-all">{failure}</span>
          </div>
        )}
        <div className="flex shrink-0 items-center justify-end gap-2 px-5 py-4 border-t border-dark-onSurfaceVariant/10">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="md-focus min-h-9 rounded-md3-sm px-4 py-2 text-ui-xs hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant transition-colors disabled:opacity-50"
          >
            {result ? t('common.close') : t('common.cancel')}
          </button>
          {!result && (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy || !preview?.ok || !branch.trim()}
              className="md-focus flex min-h-9 items-center gap-1.5 rounded-md3-sm bg-md-primary px-4 py-2 text-ui-xs font-medium text-md-onPrimary hover:opacity-90 transition-opacity disabled:opacity-40"
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <FolderGit2 size={13} />}
              {busy ? t('git.worktree.creating') : t('git.worktree.create')}
            </button>
          )}
        </div>
      </div>
    </div>
  ), document.body)
}
