/**
 * 独立工作目录的状态条 + 移除入口（Git 审查面板顶部）。
 *
 * 关闭会话、归档会话都不等于删目录 —— 移除是这里单独的动作，且必须过闸门：
 * 脏内容（暂存/未暂存/未跟踪）、仍在该目录跑的 shell、其它仍绑定它的会话、
 * 嵌套的链接工作树，各出一条理由；强制移除要用户显式确认。
 */
import { useCallback, useEffect, useState } from 'react'
import { CircleAlert, FolderGit2, Loader2, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import { useChatStore } from '../../stores/chat-store'
import { useWorkbenchStore } from '../../stores/workbench-store'
import type { RemovalBlocker, WorktreeRecord } from '../../lib/git-worktree'
import { emitGitRefresh } from './use-git'

interface WorktreePanelProps {
  sessionId: string | null
}

/** 渲染层知道的两个事实：仍绑定该目录的其它会话 + 这些会话里还开着的终端 */
function collectRendererFacts(sessionId: string, worktreeRoot: string): { runningShellCwds: string[]; otherSessionIds: string[] } {
  const state = useChatStore.getState()
  const workbench = useWorkbenchStore.getState()
  const runningShellCwds: string[] = []
  const otherSessionIds: string[] = []
  for (const session of state.sessions) {
    const dir = session.workingDir || session.defaultWorkDir
    if (!dir) continue
    const bound = dir === worktreeRoot || dir.startsWith(`${worktreeRoot}/`) || dir.startsWith(`${worktreeRoot}\\`)
    if (!bound) continue
    if (session.id !== sessionId) otherSessionIds.push(session.id)
    const slice = workbench.slices[session.id]
    if (slice?.tabs?.some((tab) => tab.kind === 'terminal')) runningShellCwds.push(dir)
  }
  return { runningShellCwds, otherSessionIds }
}

export default function WorktreePanel({ sessionId }: WorktreePanelProps) {
  const { t } = useTranslation()
  const [record, setRecord] = useState<WorktreeRecord | null>(null)
  const [loading, setLoading] = useState(false)
  const [blockers, setBlockers] = useState<RemovalBlocker[]>([])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [removed, setRemoved] = useState(false)

  const load = useCallback(() => {
    if (!sessionId) {
      setRecord(null)
      return
    }
    setLoading(true)
    ipc
      .gitWorktreeGet(sessionId)
      .then((res) => {
        setRecord(res.record)
        setRemoved(res.record?.state === 'removed')
        setBlockers([])
        setFailure(null)
      })
      .catch((error) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setLoading(false))
  }, [sessionId])

  useEffect(() => {
    load()
  }, [load])

  if (!sessionId || (!record && !loading)) return null

  const check = async (): Promise<RemovalBlocker[]> => {
    const facts = collectRendererFacts(sessionId, record!.worktreeRoot)
    const res = await ipc.gitWorktreeCheckRemoval({ sessionId, ...facts })
    setBlockers(res.blockers)
    return res.blockers
  }

  const remove = async (force: boolean) => {
    if (!record || busy) return
    setBusy(true)
    setFailure(null)
    try {
      const facts = collectRendererFacts(sessionId, record.worktreeRoot)
      const res = await ipc.gitWorktreeRemove({
        sessionId,
        ...facts,
        force,
        // 强制移除必须由用户显式确认（下方按钮文案写明后果）
        confirmed: force,
      })
      setBlockers(res.blockers)
      if (res.ok) {
        setRemoved(true)
        setRecord(res.record)
        emitGitRefresh(record.worktreeRoot)
      } else if (res.issues[0]) {
        setFailure(t(`git.worktree.errors.${res.issues[0].code}`))
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-1.5 border-b border-dark-onSurfaceVariant/10 px-3 py-2 text-ui-xs">
      <div className="flex items-center gap-2">
        <FolderGit2 size={13} className="shrink-0 text-md-primary" />
        <span className="min-w-0 flex-1 truncate">
          {t('git.worktree.bound')}
          {record ? ` · ${t(`git.worktree.states.${record.state}`)}` : ''}
        </span>
        {loading && <Loader2 size={12} className="animate-spin text-dark-onSurfaceVariant" />}
        {record && !removed && (
          <button
            type="button"
            onClick={() => void check()}
            disabled={busy}
            className="md-focus rounded-md3-sm px-2 py-1 text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh transition-colors disabled:opacity-40"
          >
            {t('git.worktree.checkRemoval')}
          </button>
        )}
      </div>
      {record && (
        <p className="break-all font-mono text-dark-onSurfaceVariant/70">
          {record.branch} · {record.worktreeRoot}
        </p>
      )}
      <p className="text-dark-onSurfaceVariant/60">{t('git.worktree.removeHint')}</p>
      {blockers.length > 0 && (
        <ul className="space-y-1 text-md-warning">
          {blockers.map((blocker) => (
            <li key={blocker.code} className="flex items-start gap-1.5">
              <CircleAlert size={12} className="mt-0.5 shrink-0" />
              <span className="break-all">
                {t(`git.worktree.blockers.${blocker.code}`)}
                {blocker.items && blocker.items.length > 0 ? ` (${blocker.items.length})` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {failure && <p role="alert" className="break-all text-md-error">{failure}</p>}
      {removed && <p className="text-md-success">{t('git.worktree.removed')}</p>}
      {record && !removed && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void remove(false)}
            disabled={busy}
            className="md-focus flex items-center gap-1.5 rounded-md3-sm bg-md-primary/15 px-2 py-1 text-md-primary hover:bg-md-primary/25 transition-colors disabled:opacity-40"
          >
            {busy ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
            {busy ? t('git.worktree.removing') : t('git.worktree.remove')}
          </button>
          {blockers.length > 0 && (
            <button
              type="button"
              onClick={() => void remove(true)}
              disabled={busy}
              className="md-focus flex items-center gap-1.5 rounded-md3-sm bg-md-error/15 px-2 py-1 text-md-error hover:bg-md-error/25 transition-colors disabled:opacity-40"
            >
              {t('git.worktree.force')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
