import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Loader2, CheckCircle, XCircle, Wrench, Brain, Square, SendHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAgentRunsStore } from '../../stores/agent-runs-store'
import { stopSubAgentRun, steerSubAgentRun } from '../../lib/subagent-control'
import { MarkdownContent } from './MarkdownContent'
import { ClerkBoxIcon } from '../ui/ClerkBoxMascot'
import { VibeMaterial } from '../vibe/VibeSurface'
import { SubAgentStatus, SubAgentUsageSummary, useSubAgentElapsed } from './SubAgentRows'
import type { Message, SubAgentDispatch, ToolCall, ToolResult } from '../../types/agent'

interface SubAgentDetailContentProps {
  sessionId: string
  runId: string
  /** 打开时的 agentName 快照：run 被清理后标签头仍可显示 */
  titleSnapshot?: string
  /** 标签是否激活（仅激活时绑定 Escape 关闭） */
  active?: boolean
  vibe?: boolean
  onClose: () => void
}

const dispatchLabels = {
  spawn_agent: 'chat.subAgentDirectDispatch',
  workflow: 'chat.subAgentWorkflowDispatch',
  send_message_to_agent: 'chat.subAgentResumedDispatch',
} as const

function SubAgentDispatchDetails({ dispatch, latest }: { dispatch: SubAgentDispatch; latest?: boolean }) {
  const { t } = useTranslation()
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 break-all text-ui-xs">
      <dt>{t(latest ? 'chat.subAgentLatestDispatch' : 'chat.subAgentFirstDispatch')}</dt>
      <dd>{t(dispatchLabels[dispatch.source])}</dd>
      {dispatch.parentRunId && (
        <><dt>{t('chat.subAgentParentRun')}</dt><dd className="select-text font-mono">{dispatch.parentRunId}</dd></>
      )}
      {dispatch.workflowRunId && (
        <><dt>{t('chat.subAgentWorkflowRun')}</dt><dd className="select-text font-mono">{[dispatch.workflowRunId, dispatch.workflowStepKey].filter(Boolean).join(' / ')}</dd></>
      )}
      {dispatch.toolCallId && (
        <><dt>{t('chat.subAgentDispatchCall')}</dt><dd className="select-text font-mono">{dispatch.toolCallId}</dd></>
      )}
    </dl>
  )
}

// 工具调用条（轻量版，不依赖 chat-store）
function ToolCallBar({ tc, result, vibe }: { tc: ToolCall; result?: ToolResult; vibe?: boolean }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const isRunning = !result
  const isError = result?.isError
  const status = isRunning
    ? t('toolPreview.statusExecuting')
    : isError
      ? t('toolPreview.statusFailed')
      : t('toolPreview.statusComplete')

  const name = t(`tools.${tc.name}`, { defaultValue: tc.name })

  // 参数预览
  const argPreview = (() => {
    const a = tc.arguments
    if (tc.name === 'read_file' || tc.name === 'read_image' || tc.name === 'write_file' || tc.name === 'search_replace') return String(a.path || '')
    if (tc.name === 'execute_command') return String(a.command || '').slice(0, 60)
    if (tc.name === 'search_files' || tc.name === 'search_content') return String(a.pattern || a.query || '')
    if (tc.name === 'list_dir') return String(a.path || '')
    return JSON.stringify(a).slice(0, 60)
  })()

  return (
    <div className={`my-1 overflow-hidden ${vibe ? 'relative isolate rounded-xl' : 'rounded border border-dark-onSurfaceVariant/[0.03] bg-dark-surfaceContainer/40'}`}>
      {vibe && <VibeMaterial tone="bubble" />}
      <button
        type="button"
        className={`flex w-full items-center gap-2 px-2 py-1.5 text-left ${vibe ? 'hover:bg-white/10' : 'hover:bg-md-primaryContainer/20'}`}
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-controls={`sub-tc-detail-${tc.id}`}
        aria-label={t('toolPreview.toolCallStatus', { name, status })}
      >
        <Wrench className={`h-3 w-3 ${isRunning ? 'animate-pulse text-md-primary' : isError ? 'text-md-error' : 'text-md-success'}`} />
        <span className={`text-xs font-medium ${vibe ? 'text-white/90' : 'text-md-onSurface'}`}>{name}</span>
        <span className={`truncate text-xs ${vibe ? 'text-white/50' : 'text-md-onSurfaceVariant'}`}>{argPreview}</span>
        <span className="ml-auto text-xs">
          {isRunning ? <Loader2 className="h-3 w-3 animate-spin text-md-primary" /> : isError ? <XCircle className="h-3 w-3 text-md-error" /> : <CheckCircle className="h-3 w-3 text-md-success" />}
        </span>
      </button>
      {expanded && (
        <div id={`sub-tc-detail-${tc.id}`} className={`border-t px-2 py-1.5 ${vibe ? 'border-white/[0.03]' : 'border-dark-onSurfaceVariant/[0.03]'}`}>
          <div className={`text-[10px] ${vibe ? 'text-white/50' : 'text-md-onSurfaceVariant'}`}>{t('chat.toolParamsShort')}</div>
          <pre className={`mt-0.5 max-h-32 overflow-auto rounded p-1.5 text-[11px] ${vibe ? 'bg-black/30 text-white/90' : 'bg-dark-surfaceContainerHigh text-md-onSurface'}`}>{JSON.stringify(tc.arguments, null, 2)}</pre>
          {result && (
            <>
              <div className={`mt-1.5 text-[10px] ${vibe ? 'text-white/50' : 'text-md-onSurfaceVariant'}`}>{t('chat.toolResultShort')}</div>
              <pre className={`mt-0.5 max-h-48 overflow-auto rounded p-1.5 text-[11px] ${isError ? 'bg-md-error/10 text-md-error' : vibe ? 'bg-black/30 text-white/90' : 'bg-dark-surfaceContainerHigh text-md-onSurface'}`}>{result.content.slice(0, 2000)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

// 单条消息渲染（轻量版）
function SubAgentMessage({ msg, vibe }: { msg: Message; vibe?: boolean }) {
  const { t } = useTranslation()
  if (msg.role === 'user') {
    // 初始 prompt 不在这里显示（已在头部展示）
    return null
  }
  if (msg.role === 'tool') return null  // tool 消息内嵌在 ToolCallBar 中

  // assistant 消息
  const hasThinking = msg.thinkingContent && msg.thinkingContent.length > 0
  const hasContent = msg.content && msg.content.length > 0
  const hasToolCalls = msg.toolCalls && msg.toolCalls.length > 0

  // 流式占位
  if (msg._isStreaming && !hasContent && !hasThinking && !hasToolCalls) {
    return (
      <div className={`my-2 flex items-center gap-2 text-xs ${vibe ? 'text-white/50' : 'text-md-onSurfaceVariant'}`}>
        <Loader2 className="h-3 w-3 animate-spin" />
        {t('chat.thinkingInProgress')}
      </div>
    )
  }

  return (
    <div className="my-2">
      {/* thinking */}
      {hasThinking && (
        <details className={`mb-1 rounded p-1.5 ${vibe ? 'bg-white/5' : 'bg-md-tertiary/5'}`}>
          <summary className="flex cursor-pointer items-center gap-1 text-[11px] text-md-tertiary">
            <Brain className="h-3 w-3" /> {t('chat.thinkingProcess')}
          </summary>
          <div className={`mt-1 whitespace-pre-wrap break-words text-[11px] ${vibe ? 'text-white/60' : 'text-md-tertiary/80'}`}>{msg.thinkingContent}</div>
        </details>
      )}
      {/* content：子代理产出与主对话同源，走同一套 Markdown 渲染（紧凑档适配 12px 面板） */}
      {hasContent && (
        <MarkdownContent content={msg.content} vibe={vibe} size="compact" />
      )}
      {/* 流式工具调用预览 */}
      {msg.streamingToolCalls && msg.streamingToolCalls.length > 0 && (
        <div className={`my-1 text-[11px] ${vibe ? 'text-white/50' : 'text-md-onSurfaceVariant'}`}>
          {msg.streamingToolCalls.map((tc) => (
            <div key={tc.id} className="flex items-center gap-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              {t('chat.generatingToolCall', { name: tc.name })}
            </div>
          ))}
        </div>
      )}
      {/* 工具调用条 */}
      {hasToolCalls && msg.toolCalls!.map((tc) => {
        const result = msg.toolResults?.find((r) => r.toolCallId === tc.id)
        return <ToolCallBar key={tc.id} tc={tc} result={result} vibe={vibe} />
      })}
    </div>
  )
}

/** Workbench detail for a single run. */
export function SubAgentDetailContent({ sessionId, runId, titleSnapshot, active, vibe, onClose }: SubAgentDetailContentProps) {
  const { t } = useTranslation()
  const run = useAgentRunsStore((state) => state.runsBySession[sessionId]?.find((item) => item.id === runId))
  const elapsed = useSubAgentElapsed(run?.status === 'running' ? run.startedAt : undefined)
  const [steerText, setSteerText] = useState('')
  const [pending, setPending] = useState<'stop' | 'steer' | null>(null)
  const [actionError, setActionError] = useState<'stop' | 'steer' | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!active) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const panel = panelRef.current
    panel?.focus()
    return () => {
      if (panel?.contains(document.activeElement) || document.activeElement === document.body) previousFocus?.focus()
    }
  }, [active])

  const title = run?.agentName || titleSnapshot || t('chat.subAgentDirectoryTitle')
  const foreground = vibe ? 'text-white' : 'text-dark-onSurface'
  const muted = vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'
  const edge = vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'
  const quietHover = vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh'
  const running = run?.status === 'running'
  const hasMessages = run?.messages.some((message) => message.role !== 'user' && message.role !== 'tool')

  async function submitAction(action: 'stop' | 'steer') {
    const text = steerText.trim()
    if (!running || pending || (action === 'steer' && !text)) return
    setPending(action)
    setActionError(null)
    try {
      const ok = action === 'stop' ? await stopSubAgentRun(sessionId, runId) : await steerSubAgentRun(sessionId, runId, text)
      if (!ok) {
        setActionError(action)
      } else if (action === 'steer') {
        setSteerText((current) => current.trim() === text ? '' : current)
      }
    } catch {
      setActionError(action)
    } finally {
      setPending(null)
    }
  }

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="complementary"
      aria-label={t('chat.subAgentDetailAria', { name: title })}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.stopPropagation()
        onClose()
      }}
      className={`flex h-full min-h-0 w-full flex-col focus:outline-none ${foreground}`}
    >
      <header className={`flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-3 ${edge}`}>
        <button
          type="button"
          className={`md-focus inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md3-sm max-md:h-11 max-md:w-11 ${muted} ${quietHover}`}
          onClick={onClose}
          title={t('chat.closePanelTitle')}
          aria-label={t('chat.closePanelAria')}
        >
          <ArrowLeft size={17} aria-hidden="true" />
        </button>
        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md3-sm ${vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHighest'}`}>
          <ClerkBoxIcon className="h-6 w-6" />
        </div>
        <div className="min-w-0 flex-1 basis-20">
          <h3 className="truncate text-ui-sm font-semibold" title={title}>{title}</h3>
          {run && <p className={`truncate text-ui-xs ${muted}`}>{run.agentType}</p>}
        </div>
        {running && (
          <button
            type="button"
            className={`md-focus ml-auto inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md3-sm px-2 text-ui-xs font-medium text-md-error disabled:opacity-50 max-md:min-h-11 ${vibe ? 'hover:bg-white/10' : 'hover:bg-md-error/10'}`}
            disabled={pending !== null}
            onClick={() => void submitAction('stop')}
            title={t('chat.subAgentStopTitle')}
            aria-label={t('chat.subAgentStopAria', { name: title })}
          >
            {pending === 'stop' ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}
            {t('chat.subAgentStop')}
          </button>
        )}
      </header>

      {!run ? (
        <p className={`px-4 py-5 text-ui-sm ${muted}`}>{t('workbench.subAgentGone')}</p>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className={`border-b px-4 py-3 ${edge}`}>
              <div className={`mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-xs ${muted}`}>
                <SubAgentStatus status={run.status} background={run.background} elapsed={elapsed} vibe={vibe} />
                {!!run.continuations && <span>{t('chat.subAgentContinuations', { count: run.continuations })}</span>}
                {!running && run.usage && <span><SubAgentUsageSummary usage={run.usage} /></span>}
              </div>
              {(run.dispatch || run.latestDispatch) && (
                <div className={`mb-3 space-y-2 ${muted}`}>
                  {run.dispatch && <SubAgentDispatchDetails dispatch={run.dispatch} />}
                  {run.latestDispatch && <SubAgentDispatchDetails dispatch={run.latestDispatch} latest />}
                </div>
              )}
              <h4 className={`text-ui-xs font-semibold ${muted}`}>{t('chat.subAgentTask')}</h4>
              <div className="mt-1 max-h-32 overflow-y-auto overscroll-contain break-words">
                <MarkdownContent content={run.prompt} vibe={vibe} size="compact" />
              </div>
              {run.status === 'failed' && run.error && (
                <p className="mt-2 whitespace-pre-wrap break-words rounded-md3-sm bg-md-error/10 p-2 text-ui-xs text-md-error">{run.error}</p>
              )}
            </div>
            <section className="px-4 py-3">
              <h4 className={`text-ui-xs font-semibold ${muted}`}>{t('chat.subAgentActivity')}</h4>
              {hasMessages ? run.messages.map((msg) => <SubAgentMessage key={msg.id} msg={msg} vibe={vibe} />)
                : <p className={`mt-2 text-ui-xs ${muted}`}>{t('chat.subAgentNoMessages')}</p>}
            </section>
            {run.status === 'completed' && run.result && (
              <section className={`border-t px-4 py-3 ${edge}`}>
                <h4 className={`mb-1.5 text-ui-xs font-semibold ${muted}`}>{t('chat.subAgentFinalResult')}</h4>
                <MarkdownContent content={run.result} vibe={vibe} size="compact" />
              </section>
            )}
          </div>
          {running && (
            <div className={`shrink-0 border-t px-3 py-2 ${edge}`}>
              {actionError && (
                <p role="alert" className="mb-1.5 text-ui-xs text-md-error">{t(actionError === 'stop' ? 'chat.subAgentStopFailed' : 'chat.subAgentSteerFailed')}</p>
              )}
              <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); void submitAction('steer') }}>
                <input
                  type="text"
                  value={steerText}
                  onChange={(event) => setSteerText(event.target.value)}
                  placeholder={t('chat.subAgentSteerPlaceholder')}
                  aria-label={t('chat.subAgentSteerAria')}
                  className={`md-focus min-h-10 min-w-0 flex-1 rounded-md3-sm border px-2.5 text-ui-xs max-md:min-h-11 ${foreground} ${
                    vibe ? 'border-white/15 bg-white/5 placeholder:text-white/55' : 'border-dark-onSurfaceVariant/15 bg-dark-surfaceContainer placeholder:text-dark-onSurfaceVariant'
                  }`}
                />
                <button
                  type="submit"
                  className={`md-focus inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md3-sm text-md-primary disabled:opacity-40 max-md:h-11 max-md:w-11 ${quietHover}`}
                  disabled={!steerText.trim() || pending !== null}
                  aria-label={t('chat.subAgentSteerSend')}
                  title={t('chat.subAgentSteerSend')}
                >
                  {pending === 'steer' ? <Loader2 size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <SendHorizontal size={16} aria-hidden="true" />}
                </button>
              </form>
            </div>
          )}
        </>
      )}
    </div>
  )
}
