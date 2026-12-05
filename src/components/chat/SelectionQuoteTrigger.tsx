/**
 * 划词追问入口：正文里选中一段文字 → 选区旁浮出「追问」按钮。
 *
 * 三条硬约束：
 *  1. 只认**稳定的消息正文**（带 data-message-id 的用户气泡 / 助手正文段），跨消息、落在输入框
 *     或侧聊面板里的选区一律不弹；
 *  2. 绝不破坏正常复制：按钮用 onMouseDown preventDefault 保住选区，全程不调用
 *     removeAllRanges / collapse，Cmd/Ctrl+C 照常工作；
 *  3. 打开的是右侧工作台里的独立侧聊，原文一个像素都不遮。
 */
import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquareQuote } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chat-store'
import { useWorkbenchStore } from '../../stores/workbench-store'
import { createSelectionQuote, type SelectionQuote } from '../../lib/selection-quote'

interface SelectionQuoteTriggerProps {
  sessionId: string
  /** 只认这个容器内的选区（MessageList 的滚动容器）；容器外的选字不弹入口 */
  containerRef: { current: HTMLElement | null }
}

interface Anchor {
  top: number
  left: number
  quote: SelectionQuote
}

/** 选区端点 → 元素（文本节点取父元素） */
function elementOf(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === 1 ? (node as Element) : node.parentElement
}

/** 入口按钮离选区顶边这么远（px）；贴太近会盖住选中的最后一个字 */
const ANCHOR_GAP_PX = 34

export default function SelectionQuoteTrigger({ sessionId, containerRef }: SelectionQuoteTriggerProps) {
  const { t } = useTranslation()
  const [anchor, setAnchor] = useState<Anchor | null>(null)

  const hide = useCallback(() => setAnchor(null), [])

  const update = useCallback(() => {
    const container = containerRef.current
    const selection = typeof window !== 'undefined' ? window.getSelection() : null
    if (!container || !selection || selection.rangeCount === 0 || selection.isCollapsed) {
      setAnchor(null)
      return
    }
    const range = selection.getRangeAt(0)
    const startHost = elementOf(range.startContainer)?.closest('[data-message-id]') ?? null
    const endHost = elementOf(range.endContainer)?.closest('[data-message-id]') ?? null
    // 跨消息的选区没有单一追问对象；落在容器外的选区不属于这条时间线
    if (!startHost || startHost !== endHost || !container.contains(startHost)) {
      setAnchor(null)
      return
    }
    const messageId = startHost.getAttribute('data-message-id')
    if (!messageId) {
      setAnchor(null)
      return
    }
    const message = useChatStore
      .getState()
      .sessions.find((session) => session.id === sessionId)
      ?.messages.find((item) => item.id === messageId)
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) {
      setAnchor(null)
      return
    }
    const quote = createSelectionQuote({
      sessionId,
      messageId,
      role: message.role,
      text: selection.toString(),
      content: message.content,
    })
    const rect = range.getBoundingClientRect()
    if (!quote || (rect.width === 0 && rect.height === 0)) {
      setAnchor(null)
      return
    }
    setAnchor({
      top: Math.max(8, rect.top - ANCHOR_GAP_PX),
      left: Math.min(Math.max(8, rect.left + rect.width / 2), window.innerWidth - 8),
      quote,
    })
  }, [containerRef, sessionId])

  useEffect(() => {
    const onSelectionChange = () => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) setAnchor(null)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    // 只在选区落定（松手 / 松键）时定位：拖选过程中按钮跟着指针跳只会碍事
    document.addEventListener('mouseup', update)
    document.addEventListener('keyup', update)
    // 滚动 / 改尺寸后选区矩形已经失效：直接收起，等下次选区落定再算
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('mouseup', update)
      document.removeEventListener('keyup', update)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [update, hide])

  if (!anchor) return null

  return createPortal(
    <button
      type="button"
      data-testid="selection-quote-trigger"
      // 保住选区：按下不夺取焦点，选中的字不会因此被折叠，复制照常可用
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        const sideSessionId = useChatStore.getState().createSideSession(sessionId, anchor.quote)
        useWorkbenchStore.getState().openSideChat(sessionId, sideSessionId)
        setAnchor(null)
      }}
      style={{ top: `${anchor.top}px`, left: `${anchor.left}px` }}
      className="md-focus fixed z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainerHigh px-2 py-1 text-ui-xs text-dark-onSurface shadow-elevation-2 transition-colors hover:bg-dark-surfaceContainerHighest"
      aria-label={t('chat.selection.askAria')}
      title={t('chat.selection.askAria')}
    >
      <MessageSquareQuote size={13} aria-hidden />
      {t('chat.selection.ask')}
    </button>,
    document.body,
  )
}
