/**
 * 会话目录：按用户提问列出整段对话的骨架，点击跳到对应位置。
 *
 * 与命令面板的正文搜索共用同一条定位通道（requestMessageFocus），
 * 因此「搜索命中」与「目录点击」走的是同一套两段式定位：切会话 → 水合 → 滚动。
 */
import { useMemo } from 'react'
import { ListTree } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { requestMessageFocus } from '../../lib/message-focus'
import { buildOutline } from '../../lib/session-outline'
import { useChatStore } from '../../stores/chat-store'

export default function OutlinePanel({ vibe }: { vibe?: boolean }) {
  const { t } = useTranslation()
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const session = useChatStore((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  const entries = useMemo(() => buildOutline(session?.messages ?? []), [session?.messages])

  if (!activeSessionId) return null

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={`flex min-h-11 items-center gap-2 border-b px-3 py-1 text-ui-xs ${vibe ? 'border-white/10 text-white/70' : 'border-dark-onSurfaceVariant/10 text-dark-onSurfaceVariant'}`}>
        <ListTree size={14} className="shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{t('workbench.outlineTitle')}</span>
        <span className="tabular-nums">{entries.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {entries.length === 0 ? (
          <p className="px-2 py-6 text-center text-ui-xs text-dark-onSurfaceVariant/60">{t('workbench.outlineEmpty')}</p>
        ) : (
          <ol className="flex flex-col gap-1">
            {entries.map((entry) => (
              <li key={entry.messageId}>
                <button
                  type="button"
                  onClick={() => requestMessageFocus(activeSessionId, entry.messageId)}
                  className={`md-focus flex min-h-9 w-full items-start gap-2 rounded-md3-sm px-2 py-1.5 text-left text-ui-xs transition-colors ${vibe ? 'text-white/80 hover:bg-white/10' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer'}`}
                >
                  <span className="mt-0.5 shrink-0 tabular-nums opacity-60">{entry.index}</span>
                  <span className="min-w-0 flex-1 break-words">{entry.text}</span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  )
}
