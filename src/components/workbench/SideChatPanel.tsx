/**
 * 划词侧聊面板：一条独立的会话，与主对话并存。
 *
 * - 摘录随侧聊自己的会话行落库，原消息被撤回 / 压缩后仍照常显示，只打「链接已断」标记；
 * - 第一轮把摘录作为**参考数据**拼在问题前面一起发出（引用块，不会被当成待执行指令）；
 * - 回主对话只有两条**显式**路径：「提交批注」与「插入草稿」，侧聊内容绝不自动回流；
 * - 停止按钮走 useAgent(sideSessionId).abort()，只中止这条侧聊，主对话的运行不受影响；
 * - 权限审批走正常的宿主流程（PermissionApprovalCard 挂在侧聊自己的 sessionId 上）。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'glisse'
import { Link2Off, Loader2, MessageSquareQuote, Send, Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAgent } from '../../hooks/use-agent'
import { useChatStore } from '../../stores/chat-store'
import { PermissionApprovalCard } from '../chat/PermissionCard'
import { MarkdownContent } from '../chat/MarkdownContent'
import MessageItem from '../chat/MessageItem'
import { VibeSurface } from '../vibe/VibeSurface'
import { buildSideChatFirstTurn, isQuoteBroken } from '../../lib/selection-quote'

export default function SideChatPanel({ sideSessionId, vibe }: { sideSessionId: string; vibe?: boolean }) {
  const { t } = useTranslation()
  const session = useChatStore((s) => s.sessions.find((item) => item.id === sideSessionId))
  const parentSessionId = session?.parentSessionId
  const parentMessages = useChatStore((s) =>
    parentSessionId ? s.sessions.find((item) => item.id === parentSessionId)?.messages : undefined,
  )
  const isStreaming = useChatStore((s) => s.streamingSessionIds.has(sideSessionId))
  const { sendMessage, abort, isStopping } = useAgent(sideSessionId)

  const [draft, setDraft] = useState('')
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState('')
  const [feedback, setFeedback] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const quote = session?.selectionQuote
  const messages = session?.messages ?? []
  const parentMissing = !!parentSessionId && !parentMessages
  const broken = quote ? isQuoteBroken(parentMessages ?? [], { messageId: quote.messageId, text: quote.text }) : false

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'instant' })
  }, [messages.length, isStreaming])

  const lastAnswer = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role === 'assistant' && message.content.trim()) return message.content.trim()
    }
    return ''
  }, [messages])

  if (!session) {
    return (
      <div className={`flex h-full items-center justify-center px-5 text-ui-sm ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant'}`}>
        {t('chat.selection.empty')}
      </div>
    )
  }

  const handleSend = async () => {
    const question = draft.trim()
    if (!question || isStreaming) return
    const hasUserTurn = messages.some((message) => message.role === 'user')
    // 只有第一轮带摘录：后续追问直接发问，避免每轮都把同一段原文塞进上下文
    const content = !hasUserTurn && quote
      ? buildSideChatFirstTurn(question, quote, {
        reference: t('chat.selection.referenceLabel'),
        question: t('chat.selection.questionLabel'),
        })
      : question
    setDraft('')
    setFeedback(null)
    const accepted = await sendMessage(content)
    // 入口守卫拦下（缺配置 / 忙碌）：把原话还回输入框，用户不必重打
    if (!accepted) setDraft(question)
  }

  const submitAnnotation = () => {
    const text = note.trim()
    if (!quote || !parentSessionId || parentMissing || !text) return
    useChatStore.getState().addAnnotation(parentSessionId, {
      id: `annotation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      messageId: quote.messageId,
      quote: quote.text,
      offset: quote.offset,
      contextBefore: quote.contextBefore,
      contextAfter: quote.contextAfter,
      note: text,
      sideSessionId,
      createdAt: Date.now(),
    })
    setNote('')
    setNoteOpen(false)
    setFeedback(t('chat.selection.annotationSubmitted'))
  }

  const insertDraft = () => {
    if (!quote || !parentSessionId || parentMissing) return
    const store = useChatStore.getState()
    const existing = store.drafts[parentSessionId]?.content ?? ''
    const block = [`> ${quote.text.split('\n').join('\n> ')}`, lastAnswer].filter(Boolean).join('\n\n')
    store.updateDraft(parentSessionId, { content: existing.trim() ? `${existing}\n\n${block}` : block })
    setFeedback(t('chat.selection.draftInserted'))
  }

  const muted = vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant'
  const card = 'border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/60 text-dark-onSurface'
  const field = vibe ? 'border-transparent bg-transparent text-white placeholder:text-white/60' : card
  const Action = vibe ? Button : 'button'
  const actionProps = vibe ? { size: 'sm' as const } : {
    className: `md-focus rounded-md3-xs border px-2 py-1 text-ui-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${card}`,
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="side-chat-panel">
      {/* 摘录卡：侧聊存在的理由，原文没了也照常显示 */}
      {quote && (
        <div className={`shrink-0 border-b px-3 py-2.5 ${vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'}`}>
          <div className={`flex items-center gap-1.5 text-ui-xs ${muted}`}>
            <MessageSquareQuote size={12} aria-hidden />
            <span className="font-medium">{t('chat.selection.quoteLabel')}</span>
            {broken && (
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
          <blockquote className={`mt-1.5 max-h-28 overflow-y-auto border-l-2 pl-2 text-ui-xs whitespace-pre-wrap break-words ${vibe ? 'border-white/20' : 'border-dark-onSurfaceVariant/20'}`}>
            {quote.text}
          </blockquote>
          {broken && <p className={`mt-1 text-ui-xs ${muted}`}>{t('chat.selection.brokenLink')}</p>}
        </div>
      )}

      {/* 侧聊自己的消息流 */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3">
        {messages.length === 0 ? (
          <p className={`text-ui-xs ${muted}`}>{t('chat.selection.empty')}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {messages.map((message) => message.isSubAgentNotice ? (
              <MessageItem key={message.id} message={message} vibe={vibe} />
            ) : (
              <div key={message.id} className="min-w-0">
                {message.role === 'user' ? (
                  <VibeSurface vibe={vibe} tone="bubble" className={`relative ml-auto max-w-[92%] rounded-md3-md px-3 py-2 text-ui-xs whitespace-pre-wrap break-words ${vibe ? 'text-white' : 'bg-md-primaryContainer text-md-onPrimaryContainer'}`}>
                    {message.content}
                  </VibeSurface>
                ) : (
                  <div className={`min-w-0 break-words text-ui-sm leading-relaxed ${vibe ? 'text-white/90' : 'text-dark-onSurface'}`}>
                    <MarkdownContent content={message.content} vibe={vibe} size="compact" />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <PermissionApprovalCard sessionId={sideSessionId} vibe={vibe} />
        <div ref={bottomRef} />
      </div>

      {/* 回主对话：只有这两条显式路径 */}
      <div className={`shrink-0 border-t px-3 py-2 ${vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'}`}>
        {parentMissing && <p className={`mb-1.5 text-ui-xs ${muted}`}>{t('chat.selection.parentMissing')}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Action
            {...actionProps}
            type="button"
            disabled={!quote || parentMissing}
            onClick={() => setNoteOpen((open) => !open)}
          >
            {t('chat.selection.submitAnnotation')}
          </Action>
          <Action
            {...actionProps}
            type="button"
            disabled={!quote || parentMissing}
            onClick={insertDraft}
          >
            {t('chat.selection.insertDraft')}
          </Action>
          {feedback && <span className={`text-ui-xs ${muted}`}>{feedback}</span>}
        </div>
        {noteOpen && (
          <div className="mt-2 flex flex-col gap-1.5">
            <VibeSurface vibe={vibe} tone="composer" className="relative rounded-md3-sm">
              <textarea
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder={t('chat.selection.annotationPlaceholder')}
                aria-label={t('chat.selection.annotationLabel')}
                rows={3}
                className={`md-focus block w-full resize-none rounded-md3-xs border px-2 py-1.5 text-ui-xs outline-none ${field}`}
              />
            </VibeSurface>
            <div className="flex items-center gap-2">
              <Action
                {...actionProps}
                type="button"
                disabled={!note.trim()}
                onClick={submitAnnotation}
              >
                {t('chat.selection.annotationConfirm')}
              </Action>
              <button
                type="button"
                onClick={() => { setNoteOpen(false); setNote('') }}
                className={`md-focus rounded-md3-xs px-2 py-1 text-ui-xs ${muted}`}
              >
                {t('chat.selection.annotationCancel')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 侧聊自己的输入栏：停止只中止这条侧聊 */}
      <div className={`shrink-0 border-t px-3 py-2 ${vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'}`}>
        <VibeSurface vibe={vibe} tone="composer" className="relative rounded-md3-sm">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              void handleSend()
            }}
            placeholder={t('chat.selection.placeholder')}
            aria-label={t('chat.selection.placeholder')}
            rows={2}
            className={`md-focus block w-full resize-none rounded-md3-xs border px-2 py-1.5 text-ui-sm outline-none ${field}`}
          />
        </VibeSurface>
        <div className="mt-1.5 flex items-center justify-end gap-2">
          {vibe ? (
            <Button
              size="md"
              variant={isStreaming ? 'glass' : 'filled'}
              loading={isStreaming && isStopping}
              disabled={isStreaming ? isStopping : !draft.trim()}
              icon={isStreaming ? <Square aria-hidden /> : <Send aria-hidden />}
              onClick={() => { if (isStreaming) void abort(); else void handleSend() }}
            >
              {t(isStreaming ? 'chat.selection.stop' : 'chat.selection.send')}
            </Button>
          ) : isStreaming ? (
            <button
              type="button"
              disabled={isStopping}
              onClick={() => { void abort() }}
              className={`md-focus inline-flex items-center gap-1.5 rounded-md3-xs border px-2.5 py-1 text-ui-xs transition-colors disabled:opacity-40 ${card}`}
            >
              {isStopping ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Square size={12} aria-hidden />}
              {t('chat.selection.stop')}
            </button>
          ) : (
            <button
              type="button"
              disabled={!draft.trim()}
              onClick={() => { void handleSend() }}
              className={`md-focus inline-flex items-center gap-1.5 rounded-md3-xs border px-2.5 py-1 text-ui-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${card}`}
            >
              <Send size={12} aria-hidden />
              {t('chat.selection.send')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
