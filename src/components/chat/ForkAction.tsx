/**
 * 消息操作里的「从此处分叉」入口。
 *
 * 分叉只复制持久化历史：源会话保持原样，新会话直接打开。
 * 锚点落在未闭合的工具调用序列上、或会话正在生成时，宿主会拒绝——这里把原因码翻成文案显示，
 * 不静默失败。
 *
 * 旁边多一个「分叉到独立工作目录」：先按同样的规则分叉，再让宿主为新会话建一个
 * Git worktree，创建成功才把新会话的工作目录切过去；失败时新会话仍停在源目录。
 */
import { useState } from 'react'
import { FolderGit2, GitBranch } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { isWebUIMode } from '../../lib/ipc-client'
import type { ForkError } from '../../lib/session-fork'
import { useChatStore } from '../../stores/chat-store'
import { MessageActionButton } from './MessageActions'
import WorktreeDialog from '../git/WorktreeDialog'

const ERROR_KEYS: Record<ForkError, string> = {
  'source-not-found': 'chat.fork.errors.sourceNotFound',
  'anchor-not-found': 'chat.fork.errors.anchorNotFound',
  'anchor-not-closed': 'chat.fork.errors.anchorNotClosed',
  'history-changed': 'chat.fork.errors.historyChanged',
  'session-busy': 'chat.fork.errors.sessionBusy',
  'host-failed': 'chat.fork.errors.hostFailed',
}

interface ForkActionProps {
  sessionId?: string
  anchorMessageId: string
  vibe?: boolean
}

export default function ForkAction({ sessionId, anchorMessageId, vibe = false }: ForkActionProps) {
  const { t } = useTranslation()
  const [error, setError] = useState<ForkError | null>(null)
  const [busy, setBusy] = useState(false)
  const [worktreeOpen, setWorktreeOpen] = useState(false)
  const forkSession = useChatStore((s) => s.forkSession)
  const sourceDir = useChatStore((s) => {
    const session = sessionId ? s.sessions.find((item) => item.id === sessionId) : undefined
    return session?.workingDir || session?.defaultWorkDir
  })
  const busyReason = useChatStore((s) => {
    if (!sessionId) return undefined
    if (s.rewindingSessionIds.has(sessionId)) return t('chat.rewind.busy.rewinding')
    if (s.compactingSessionIds.has(sessionId)) return t('chat.rewind.busy.compacting')
    if (s.streamingSessionIds.has(sessionId) || s.stoppingSessionIds.has(sessionId)) return t('chat.rewind.busy.running')
    return undefined
  })

  // 分叉是本机宿主能力：WebUI / 远控视图没有这条通道（远程一律 403），不显示入口
  if (!sessionId || isWebUIMode) return null

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await forkSession(sessionId, anchorMessageId)
      if (!result.ok) setError(result.error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <MessageActionButton
        icon={<GitBranch size={12} />}
        label={t('chat.fork.action')}
        onClick={() => void run()}
        disabled={busy || !!busyReason}
        disabledReason={busyReason}
        vibe={vibe}
      />
      <MessageActionButton
        icon={<FolderGit2 size={12} />}
        label={t('git.worktree.forkAction')}
        onClick={() => setWorktreeOpen(true)}
        disabled={busy || !!busyReason}
        disabledReason={busyReason}
        vibe={vibe}
      />
      {error && (
        <span role="alert" className="px-1 text-ui-xs text-md-error">
          {t(ERROR_KEYS[error])}
        </span>
      )}
      {worktreeOpen && (
        <WorktreeDialog
          mode="fork"
          sourceSessionId={sessionId}
          anchorMessageId={anchorMessageId}
          sourceDir={sourceDir}
          onClose={() => setWorktreeOpen(false)}
        />
      )}
    </>
  )
}
