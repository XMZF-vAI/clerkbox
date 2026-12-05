/**
 * 批注卡片：用户从侧聊显式「提交批注」回主对话的结论，挂在原消息下面。
 *
 * 摘录与批注都存在**主会话行**上，所以原消息被撤回 / 被压缩重写之后卡片照常显示；
 * 找不到原文时打上「链接已断」标记 —— 只影响「定位原文」，摘录本身永远可读。
 */
import { useMemo } from 'react'
import { Link2Off, LocateFixed, MessageSquareQuote } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chat-store'
import { useWorkbenchStore } from '../../stores/workbench-store'
import { requestMessageFocus } from '../../lib/message-focus'
import { isQuoteBroken, type SessionAnnotation } from '../../lib/selection-quote'

interface AnnotationCardsProps {
  sessionId: string
  annotations: SessionAnnotation[]
  vibe?: boolean
}

export default function AnnotationCards({ sessionId, annotations, vibe }: AnnotationCardsProps) {
  const { t } = useTranslation()
  const messages = useChatStore((s) => s.sessions.find((session) => session.id === sessionId)?.messages)
  // 侧聊列表只在增删时变化：拼成字符串做浅比较，避免流式期间每帧重渲
  const sideSessionIds = useChatStore((s) => s.sessions.filter((session) => session.kind === 'side').map((session) => session.id).join(','))
  const broken = useMemo(() => {
    const map = new Map<string, boolean>()
    for (const annotation of annotations) {
      map.set(annotation.id, isQuoteBroken(messages ?? [], { messageId: annotation.messageId, text: annotation.quote }))
    }
    return map
  }, [annotations, messages])

  if (annotations.length === 0) return null

  return (
    <div className="flex flex-col gap-2" data-testid="annotation-cards">
      {annotations.map((annotation) => {
        const isBroken = broken.get(annotation.id) === true
        return (
          <div
            key={annotation.id}
            className={`rounded-md3-sm border px-3 py-2 text-ui-xs ${
              vibe
                ? 'border-white/15 bg-white/5 text-white/85'
                : 'border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/60 text-dark-onSurface'
            }`}
          >
            <div className="flex items-center gap-1.5">
              <MessageSquareQuote size={12} aria-hidden />
              <span className="font-medium">{t('chat.selection.annotationLabel')}</span>
              {isBroken && (
                <span
                  className={`inline-flex items-center gap-1 rounded-md3-xs px-1.5 py-0.5 text-[10px] ${
                    vibe ? 'bg-white/10 text-white/70' : 'bg-md-warningContainer text-md-onWarningContainer'
                  }`}
                  title={t('chat.selection.brokenLink')}
                >
                  <Link2Off size={10} aria-hidden />
                  {t('chat.selection.brokenShort')}
                </span>
              )}
            </div>
            <blockquote className="mt-1.5 border-l-2 border-dark-onSurfaceVariant/20 pl-2 whitespace-pre-wrap break-words opacity-80">
              {annotation.quote}
            </blockquote>
            {annotation.note.trim() && (
              <p className="mt-1.5 whitespace-pre-wrap break-words">{annotation.note}</p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isBroken}
                onClick={() => requestMessageFocus(sessionId, annotation.messageId)}
                className={`md-focus inline-flex items-center gap-1 rounded-md3-xs px-1.5 py-0.5 transition-colors ${
                  isBroken
                    ? 'cursor-not-allowed opacity-40'
                    : vibe
                      ? 'hover:bg-white/10 text-white/70'
                      : 'hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant'
                }`}
              >
                <LocateFixed size={11} aria-hidden />
                {t('chat.selection.locate')}
              </button>
              {annotation.sideSessionId && sideSessionIds.split(',').includes(annotation.sideSessionId) && (
                <button
                  type="button"
                  onClick={() => useWorkbenchStore.getState().openSideChat(sessionId, annotation.sideSessionId!)}
                  className={`md-focus inline-flex items-center gap-1 rounded-md3-xs px-1.5 py-0.5 transition-colors ${
                    vibe ? 'hover:bg-white/10 text-white/70' : 'hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant'
                  }`}
                >
                  <MessageSquareQuote size={11} aria-hidden />
                  {t('chat.selection.openSideChat')}
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
