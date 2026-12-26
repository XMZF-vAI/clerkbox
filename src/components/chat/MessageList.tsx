import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, memo } from 'react'
import { ChevronDown } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { Message } from '../../types/agent'
import { isRewindableUserMessage, lastRewindableTurnIndex } from '../../lib/rewind'
import { clearMessageFocus, peekMessageFocus, subscribeMessageFocus } from '../../lib/message-focus'
import { parseBackgroundAgentNotices, type CommandTaskNotice } from '../../lib/command-task-notices'
import { CommandTaskNoticesContext } from '../../lib/command-tasks'
import MessageItem from './MessageItem'
import { AssistantTurnStream } from './AssistantTurnStream'
import AnnotationCards from './AnnotationCards'
import SelectionQuoteTrigger from './SelectionQuoteTrigger'
import AgentStatusIndicator, { useAgentActivity } from './AgentStatusIndicator'
import RewindActions from './RewindActions'
import { useChatStore } from '../../stores/chat-store'
import { groupAnnotationsByMessage, type SessionAnnotation } from '../../lib/selection-quote'
import {
  VIRTUALIZE_MIN_TURNS,
  VIRTUAL_OVERSCAN,
  distanceToBottomPx,
  estimateStartPx,
  estimateTotalSizePx,
  estimateTurnSizePx,
  findTopVisibleRow,
  isNearBottomDistance,
  selectTurnRows,
  shouldVirtualizeTurns,
  turnSizeEstimates,
  type RowSpan,
} from '../../lib/message-list-virtual'
import {
  anchorActionAfterContentChange,
  classifyScrollSource,
  reconcileFollowingForContentAnchor,
  resolveFollowingAfterScroll,
  shouldAdjustVirtualizerForItemSizeChange,
  timelineKeyboardScrollIntent,
  timelineTouchScrollIntent,
  timelineWheelScrollIntent,
  type TimelineScrollIntent,
} from '../../lib/timeline-scroll-anchor'
import { TimelineRowHeightCache } from '../../lib/timeline-row-height-cache'
import { splitLiveTail } from '../../lib/live-tail-split'
import {
  peekSessionScroll,
  rememberSessionScroll,
  resolveScrollRestore,
  type ScrollRestoreDecision,
  type SessionScrollMemory,
} from '../../lib/session-scroll-memory'

interface MessageListProps {
  messages: Message[]
  isStreaming: boolean
  /** 滚动记忆按会话隔离，必须由调用方显式下发（同排组件同一约定） */
  sessionId: string
  vibe?: boolean
  /** 编辑重发：撤回成功后由 ChatPage 用既有的 sendMessage 发新文本 */
  onResend: (content: string, anchor: Message) => void
}

/** A "turn" = user message + all AI messages until the next user message or end */
export interface Turn {
  userMsg: Message
  aiMessages: Message[]
  turnId: string
}

/** Group messages into turns */
export function groupIntoTurns(messages: Message[]): Turn[] {
  const turns: Turn[] = []
  let currentTurn: Turn | null = null

  for (const msg of messages) {
    // Compact boundary message — ends current turn, starts its own "turn"
    if (msg.role === 'system' && msg.isCompactSummary) {
      if (currentTurn) {
        turns.push(currentTurn)
        currentTurn = null
      }
      turns.push({ userMsg: msg, aiMessages: [], turnId: msg.id })
      continue
    }
    // Compact summary message (assistant + isCompactSummary) — also starts its own turn
    if (msg.isCompactSummary) {
      if (currentTurn) {
        turns.push(currentTurn)
        currentTurn = null
      }
      turns.push({ userMsg: msg, aiMessages: [], turnId: msg.id })
      continue
    }
    // 正在压缩上下文占位 —— 独立成 turn，确保压缩过程提示可见
    if (msg._isCompacting) {
      turns.push({ userMsg: msg, aiMessages: [], turnId: msg.id })
      continue
    }
    // 子 Agent 和命令在各自的卡片更新，只有工作流通知单独占一行。
    if (msg.isSubAgentNotice) {
      if (parseBackgroundAgentNotices(msg).workflows.length) turns.push({ userMsg: msg, aiMessages: [], turnId: msg.id })
      continue
    }
    if (msg.role === 'user') {
      // Start a new turn
      if (currentTurn) turns.push(currentTurn)
      currentTurn = { userMsg: msg, aiMessages: [], turnId: msg.id }
    } else if (currentTurn) {
      currentTurn.aiMessages.push(msg)
    }
  }
  if (currentTurn) turns.push(currentTurn)
  return turns
}

/** Turn panel - 用户气泡 + 助手会话流（ZCode 层级：全行平铺，无回合级折叠头） */
type TurnPanelProps = {
  turn: Turn
  isLastTurn: boolean
  isStreaming: boolean
  vibe?: boolean
  sessionId: string
  /** 这一轮是不是「最后一条可撤回的用户消息」——撤回/编辑的唯一合法锚点 */
  canRewindAnchor: boolean
  onResend: (content: string, anchor: Message) => void
  /** 原消息 id → 批注（由 MessageList 按 annotations 记忆化；流式期间身份不变，不破坏行级 memo） */
  annotationMap?: Map<string, SessionAnnotation[]>
}

function areTurnPanelPropsEqual(previous: TurnPanelProps, next: TurnPanelProps): boolean {
  if (
    previous.isLastTurn !== next.isLastTurn ||
    previous.isStreaming !== next.isStreaming ||
    previous.vibe !== next.vibe ||
    previous.sessionId !== next.sessionId ||
    previous.canRewindAnchor !== next.canRewindAnchor ||
    previous.onResend !== next.onResend ||
    previous.annotationMap !== next.annotationMap ||
    previous.turn.turnId !== next.turn.turnId ||
    previous.turn.userMsg !== next.turn.userMsg ||
    previous.turn.aiMessages.length !== next.turn.aiMessages.length
  ) {
    return false
  }
  // groupIntoTurns creates fresh arrays on each stream update. Compare their
  // message references so completed turns remain memoized.
  return previous.turn.aiMessages.every((message, index) => message === next.turn.aiMessages[index])
}

const TurnPanel = memo(function TurnPanel({ turn, isLastTurn, vibe, sessionId, canRewindAnchor, onResend, isStreaming, annotationMap }: TurnPanelProps) {
  const annotations = useMemo(() => {
    if (!annotationMap || annotationMap.size === 0) return undefined
    const list: SessionAnnotation[] = []
    for (const message of [turn.userMsg, ...turn.aiMessages]) {
      const found = annotationMap.get(message.id)
      if (found) list.push(...found)
    }
    return list.length > 0 ? list : undefined
  }, [annotationMap, turn])
  return (
    <div className="flex flex-col gap-4">
      {/* 每条真实用户消息都可撤回；编辑和单独撤销文件仍限定最后一轮。 */}
      <MessageItem
        message={turn.userMsg}
        vibe={vibe}
        extraActions={isRewindableUserMessage(turn.userMsg) ? (
          <RewindActions
            sessionId={sessionId}
            anchor={turn.userMsg}
            canRewindAnchor={canRewindAnchor}
            isStreaming={isStreaming}
            vibe={vibe}
            onResend={onResend}
          />
        ) : undefined}
      />
      {/* 助手侧会话流（照抄 ZCode）：思考行 / 正文段 / 工具行按自然顺序平铺，无回合级折叠头 */}
      <AssistantTurnStream messages={turn.aiMessages} vibe={vibe} sessionId={sessionId} isStreaming={isLastTurn && isStreaming} />
      {/* 用户从侧聊显式提交回来的批注：摘录存在主会话行上，原文没了也照常显示 */}
      {annotations && <AnnotationCards sessionId={sessionId} annotations={annotations} vibe={vibe} />}
    </div>
  )
}, areTurnPanelPropsEqual)

/** 滚动停住多久之后补一次「行锚点」记忆（锚点要读全部行矩形，不能每个 scroll 事件都读） */
const SCROLL_MEMORY_SETTLE_MS = 200

/** 用户滚动意图的有效期：过期后 scroll 事件不再算作用户输入（ZCode 同款 1.2s） */
const USER_INTENT_TTL_MS = 1200
/** 程序化贴底 / 回到底部后的宽限期：期间产生的 scroll 不算用户输入 */
const PROGRAMMATIC_WINDOW_MS = 200
/** 布局保护窗：初始落位 / 虚拟化切换 / 测高补偿引发的 scroll 不夺走跟随权 */
const LAYOUT_GUARD_MS = 250
/** 容器宽度变化后的窗口：多条消息分帧重排期间不做逐条测高补偿 */
const WIDTH_CHANGE_WINDOW_MS = 300

/** 时间窗是否仍有效 */
function withinWindow(until: number): boolean {
  return until > Date.now()
}

/**
 * 首帧滚动落位：底部与行顶都只认真实 DOM。
 * 早先这里返回的是「估算总高」，而估算口径是 184+72/条（`TURN_BASE_PX`），
 * 带代码块或工具输出的真实 turn 远高于它——写进 scrollTop 后浏览器不会替你夹到底，
 * 于是打开会话停在中间，且非流式时「回到底部」按钮并不出现，用户没有逃生口。
 */
function applyInitialScroll(el: HTMLDivElement, decision: ScrollRestoreDecision, sizes: number[]): void {
  if (decision.kind === 'turn') {
    const row = el.querySelector<HTMLElement>(`[data-turn-index="${decision.index}"]`)
    // 行已在 DOM 里（未虚拟化分支必然如此）：按真实矩形对齐，避免估算坐标与真实坐标两套体系混用
    if (row) {
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + decision.offsetWithinTurn
      return
    }
    el.scrollTop = estimateStartPx(sizes, decision.index) + decision.offsetWithinTurn
    return
  }
  if (decision.kind === 'offset') {
    el.scrollTop = decision.offset
    return
  }
  el.scrollTop = el.scrollHeight
}

/** 挂载时的滚动落点：有记忆按记忆恢复，无记忆（或上次贴底）则看最新消息——与虚拟化前一致 */
function planInitialScroll(turns: Turn[], memory: SessionScrollMemory | undefined): ScrollRestoreDecision {
  return resolveScrollRestore(turns, memory)
}

/** 行矩形取 DOM 真实值，两条渲染分支同一套口径（行用 data-turn-index 标记，与虚拟库共用） */
function readTopTurnRow(el: HTMLDivElement): { index: number; offsetWithinRow: number } | null {
  const scrollerTop = el.getBoundingClientRect().top
  const spans: RowSpan[] = []
  el.querySelectorAll<HTMLElement>('[data-turn-index]').forEach((node) => {
    const index = Number(node.dataset.turnIndex)
    if (!Number.isInteger(index)) return
    const rect = node.getBoundingClientRect()
    spans.push({ index, top: rect.top - scrollerTop, bottom: rect.bottom - scrollerTop })
  })
  return findTopVisibleRow(spans, 0)
}

/** 记下当前视口所在 turn，切走再切回来时原位恢复 */
function captureScrollMemory(el: HTMLDivElement, turns: Turn[], distance: number): SessionScrollMemory {
  const anchor = readTopTurnRow(el)
  const turn = anchor ? turns[anchor.index] : undefined
  return {
    turnId: turn?.turnId ?? null,
    offsetWithinTurn: anchor?.offsetWithinRow ?? 0,
    offset: el.scrollTop,
    atBottom: isNearBottomDistance(distance),
  }
}

/** 虚拟列表首帧要渲染哪一段：那套坐标系由估算行高构成，与真实 DOM 几何无关 */
function estimateOffsetFor(decision: ScrollRestoreDecision, sizes: number[]): number {
  if (decision.kind === 'bottom') return estimateTotalSizePx(sizes)
  if (decision.kind === 'offset') return decision.offset
  return estimateStartPx(sizes, decision.index) + decision.offsetWithinTurn
}

export default function MessageList({ messages, isStreaming, sessionId, vibe, onResend }: MessageListProps) {
  const { t } = useTranslation()
  const agentActivity = useAgentActivity(sessionId, isStreaming)
  // 批注随主会话行落库：撤回 / 压缩都不会丢，这里只是把它按原消息分好组
  const annotations = useChatStore((s) => s.sessions.find((session) => session.id === sessionId)?.annotations)
  const annotationMap = useMemo(() => groupAnnotationsByMessage(annotations ?? []), [annotations])
  // 原消息已经不存在的批注没有可挂载的行：统一落在时间线尾部（卡片自带「链接已断」标记）
  const orphanAnnotations = useMemo(() => {
    if (!annotations || annotations.length === 0) return undefined
    const known = new Set(messages.map((message) => message.id))
    const list = annotations.filter((annotation) => !known.has(annotation.messageId))
    return list.length > 0 ? list : undefined
  }, [annotations, messages])
  const scrollRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const scrollRafRef = useRef<number | null>(null)
  const touchYRef = useRef<number | null>(null)

  const turns = useMemo(() => groupIntoTurns(messages), [messages])
  const commandNotices = useMemo(() => {
    const tasks = new Map<string, CommandTaskNotice>()
    for (const message of messages) {
      if (!message.isSubAgentNotice) continue
      for (const task of parseBackgroundAgentNotices(message).tasks) tasks.set(task.id, task)
    }
    return tasks
  }, [messages])
  const turnSizes = useMemo(() => turnSizeEstimates(turns), [turns])

  const [scrollPlan] = useState(() => planInitialScroll(turns, peekSessionScroll(sessionId)))
  // 滚动权状态机（timeline-scroll-anchor）：following 表达用户滚动权，只有用户输入能翻转。
  // 初值按恢复落点定：落点在底 → 跟随；否则打开会话即处于阅读位置。
  const followingRef = useRef(scrollPlan.kind === 'bottom')
  const intentRef = useRef<{ intent: TimelineScrollIntent; at: number }>({ intent: 'none', at: 0 })
  const lastObservedScrollTopRef = useRef(0)
  const programmaticUntilRef = useRef(0)
  const guardUntilRef = useRef(0)
  const suppressAdjustUntilRef = useRef(0)
  const contentWidthChangingUntilRef = useRef(0)
  // 用户上翻后置 true：配合 isStreaming 控制悬浮「回到底部」按钮的显隐
  const [awayFromBottom, setAwayFromBottom] = useState(scrollPlan.kind !== 'bottom')
  // 流式分片可能连续触发同步渲染。用 ref 先判定跟随权是否变化，
  // 避免每次提交后都向 React 排入一次相同的状态更新。
  const updateFollowing = useCallback((following: boolean) => {
    if (followingRef.current === following) return
    followingRef.current = following
    setAwayFromBottom(!following)
  }, [])
  const [virtualized, setVirtualized] = useState(() => turns.length >= VIRTUALIZE_MIN_TURNS)

  // 测高缓存：turnId 键的组件实例内持久缓存。MessageList 按 sessionId remount，会话天然隔离。
  const heightCacheRef = useRef<TimelineRowHeightCache | null>(null)
  const rowResizeObserverRef = useRef<ResizeObserver | null>(null)

  // 流式尾行拆分（live-tail-split）：最后一个正在流式的 turn 走普通文档流，不进虚拟行——
  // 正文 DOM 先长高、ResizeObserver 下一帧才回填 totalSize，虚拟行里轮尾的
  // 「工作状态指示器」会跟着抖一下。非流式时 liveTurn=null，行为与拆分前完全一致。
  const { virtualizedTurns, liveTurn, liveTurnIndex } = useMemo(
    () => splitLiveTail(turns, isStreaming),
    [turns, isStreaming],
  )
  const lastTurnId = turns.length > 0 ? turns[turns.length - 1].turnId : null

  const useVirtual = shouldVirtualizeTurns(turns.length, virtualized, !awayFromBottom)

  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const sizesRef = useRef(turnSizes)
  sizesRef.current = turnSizes

  /** TTL 内的用户滚动意图；过期即视为 none（拖滚动条等无意图输入按落点判） */
  const readUserIntent = useCallback((): TimelineScrollIntent => {
    const record = intentRef.current
    return record.intent !== 'none' && Date.now() - record.at <= USER_INTENT_TTL_MS ? record.intent : 'none'
  }, [])

  /** 行测量镜像：共享一个 ResizeObserver 把真实测量写进 turnId 键缓存——虚拟库自带的
   *  测量缓存会在重建（turns 数组重建 / StrictMode 重挂）时清回估算值，这份镜像让
   *  「重建后仍用上次的真实测量」。borderBoxSize 含行自身的 pt-6 间距，与测量口径一致。 */
  const getRowObserver = useCallback(() => {
    if (!rowResizeObserverRef.current) {
      rowResizeObserverRef.current = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const node = entry.target as HTMLElement
          const turn = turnsRef.current[Number(node.dataset.turnIndex)]
          if (!turn) continue
          const box = entry.borderBoxSize?.[0]
          heightCacheRef.current?.set(turn.turnId, box ? box.blockSize : node.offsetHeight)
        }
      })
    }
    return rowResizeObserverRef.current
  }, [])

  // getItemKey / estimateSize 必须保持恒定身份：它们是虚拟库测量缓存的
  // memo 依赖，每个 token 换一次引用会让整列（可达上千行）重算。
  const getItemKey = useCallback((index: number) => turnsRef.current[index]?.turnId ?? index, [])
  const estimateSize = useCallback((index: number) => {
    const turn = turnsRef.current[index]
    const fallback = sizesRef.current[index] ?? estimateTurnSizePx(1)
    return turn ? heightCacheRef.current?.estimate(turn.turnId, fallback) ?? fallback : fallback
  }, [])

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: useVirtual ? virtualizedTurns.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    getItemKey,
    indexAttribute: 'data-turn-index',
    overscan: VIRTUAL_OVERSCAN,
    initialOffset: () => estimateOffsetFor(scrollPlan, sizesRef.current),
  })

  // 虚拟行的测高 ref：观察真实尺寸写入缓存 + 交给虚拟库测量（React 19 支持 cleanup 退订）
  const measureRow = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    getRowObserver().observe(node)
    virtualizer.measureElement(node)
    return () => {
      getRowObserver().unobserve(node)
    }
  }, [getRowObserver, virtualizer])
  // 流式尾行（live tail）不交给虚拟库测量，但仍观察写入缓存——流结束进入虚拟列表时，
  // 第一帧就用得上它的真实高度，不会闪回估算值。
  const liveRowRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    getRowObserver().observe(node)
    return () => {
      getRowObserver().unobserve(node)
    }
  }, [getRowObserver])

  // 搜索命中 / 会话目录点击：滚到目标消息所在的 turn。
  // 目标可能还没水合进 turns（切会话后历史是异步拉的），虚拟行也可能还没挂载，
  // 所以订阅请求 + 逐帧重试，直到真的把那一行对到视口顶部才消费掉请求。
  useEffect(() => {
    let raf = 0
    let attempts = 0
    const attempt = () => {
      const request = peekMessageFocus()
      if (!request || request.sessionId !== sessionId) return
      const index = turnsRef.current.findIndex(
        (turn) => turn.userMsg.id === request.messageId || turn.aiMessages.some((m) => m.id === request.messageId),
      )
      const el = scrollRef.current
      if (index < 0 || !el) {
        if (attempts++ < 30) raf = requestAnimationFrame(attempt)
        return
      }
      const row = el.querySelector<HTMLElement>(`[data-turn-index="${index}"]`)
      if (!row) {
        virtualizer.scrollToIndex(index, { align: 'start' })
        if (attempts++ < 30) raf = requestAnimationFrame(attempt)
        return
      }
      clearMessageFocus()
      // 定位是显式阅读动作：交出跟随权，否则下一帧流式/贴底逻辑会把视口拽回底部
      updateFollowing(false)
      programmaticUntilRef.current = Date.now() + 400
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top
    }
    attempt()
    const unsubscribe = subscribeMessageFocus(() => {
      cancelAnimationFrame(raf)
      attempts = 0
      attempt()
    })
    return () => {
      cancelAnimationFrame(raf)
      unsubscribe()
    }
  }, [sessionId, turns, virtualizer, updateFollowing])

  // 测高补偿裁决：following 中 / 恢复期 / 宽度重排窗内一律不补偿（贴底与补偿互不打架）；
  // 其余沿用「整行在视口上方才补偿」的口径，防止下方行长高把视口往下拽。
  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item) =>
      shouldAdjustVirtualizerForItemSizeChange({
        following: followingRef.current,
        suppressAdjustment: withinWindow(suppressAdjustUntilRef.current),
        contentWidthChanging: withinWindow(contentWidthChangingUntilRef.current),
        itemEnd: item.end,
        scrollTop: scrollRef.current?.scrollTop ?? 0,
      })
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [virtualizer])

  // 用户滚动意图捕获：capture 阶段监听（抢在 scroll 事件派发之前），滚轮/触摸/键盘三类。
  // 1.2s TTL 过后 scroll 事件不再算用户输入。容器宽度变化记入宽窗（测高补偿的让位输入）。
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const setIntent = (intent: TimelineScrollIntent) => {
      if (intent === 'none') return
      intentRef.current = { intent, at: Date.now() }
    }
    const onWheel = (event: WheelEvent) => setIntent(timelineWheelScrollIntent(event.deltaY))
    const onTouchStart = (event: TouchEvent) => {
      touchYRef.current = event.touches[0]?.clientY ?? null
    }
    const onTouchMove = (event: TouchEvent) => {
      const previous = touchYRef.current
      const next = event.touches[0]?.clientY ?? null
      if (previous !== null && next !== null) setIntent(timelineTouchScrollIntent(previous, next))
      touchYRef.current = next
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const editableTarget =
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      setIntent(timelineKeyboardScrollIntent({ key: event.key, shiftKey: event.shiftKey, editableTarget }))
    }
    el.addEventListener('wheel', onWheel, { capture: true, passive: true })
    el.addEventListener('touchstart', onTouchStart, { capture: true, passive: true })
    el.addEventListener('touchmove', onTouchMove, { capture: true, passive: true })
    window.addEventListener('keydown', onKeyDown, true)
    let lastWidth = el.clientWidth
    const widthObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? lastWidth
      if (width !== lastWidth) {
        lastWidth = width
        contentWidthChangingUntilRef.current = Date.now() + WIDTH_CHANGE_WINDOW_MS
      }
    })
    widthObserver.observe(el)
    return () => {
      el.removeEventListener('wheel', onWheel, true)
      el.removeEventListener('touchstart', onTouchStart, true)
      el.removeEventListener('touchmove', onTouchMove, true)
      window.removeEventListener('keydown', onKeyDown, true)
      widthObserver.disconnect()
    }
  }, [])

  const memoryRef = useRef<SessionScrollMemory | null>(null)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    lastObservedScrollTopRef.current = el.scrollTop
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const capture = () => captureScrollMemory(el, turnsRef.current, distanceToBottomPx(el.scrollTop, el.scrollHeight, el.clientHeight))
    const onScroll = () => {
      const distance = distanceToBottomPx(el.scrollTop, el.scrollHeight, el.clientHeight)
      const atBottom = isNearBottomDistance(distance)
      // 来源裁决（顺序不可反）：用户意图（TTL 内）> 程序化贴底 > 布局保护窗 > 默认按用户处理。
      // 只有 user 来源能翻转 following——测高补偿 / 程序化贴底产生的 scroll
      // 不得夺走用户已交出的滚动权。
      const source = classifyScrollSource({
        hasUserIntent: readUserIntent() !== 'none',
        programmaticScrollActive: withinWindow(programmaticUntilRef.current),
        withinLayoutGuardWindow: withinWindow(guardUntilRef.current),
      })
      updateFollowing(resolveFollowingAfterScroll({ following: followingRef.current, atBottom, source }))
      // 写后记账：下一次内容 commit 的对账以本次事件落点为基准
      lastObservedScrollTopRef.current = el.scrollTop
      // 锚点要读每一行的真实矩形（querySelectorAll + 每行一次 getBoundingClientRect），
      // 挂在每个 scroll 事件上等于每帧强制重排一次。改成滚动停住后补锚点，
      // 其间只刷新便宜的 scrollTop / 贴底标记，卸载时拿这份近似值记忆。
      if (!memoryRef.current) memoryRef.current = capture()
      else memoryRef.current = { ...memoryRef.current, offset: el.scrollTop, atBottom }
      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = setTimeout(() => {
        settleTimer = null
        memoryRef.current = capture()
      }, SCROLL_MEMORY_SETTLE_MS)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (settleTimer) clearTimeout(settleTimer)
      if (sessionId && memoryRef.current) rememberSessionScroll(sessionId, memoryRef.current)
    }
  }, [sessionId, readUserIntent, updateFollowing])

  // 滚动落位在布局阶段写入：浏览器绘制前就位，长会话首帧不会先画顶部再跳底。
  const restoredRef = useRef(false)
  useLayoutEffect(() => {
    if (restoredRef.current) return
    const el = scrollRef.current
    if (!el) return
    restoredRef.current = true
    applyInitialScroll(el, scrollPlan, sizesRef.current)
    const distance = distanceToBottomPx(el.scrollTop, el.scrollHeight, el.clientHeight)
    updateFollowing(isNearBottomDistance(distance))
    lastObservedScrollTopRef.current = el.scrollTop
    // 初始落位与首帧测量都在保护窗内：它们产生的 scroll / 测高不夺走跟随权、不触发补偿
    guardUntilRef.current = Date.now() + LAYOUT_GUARD_MS
    suppressAdjustUntilRef.current = guardUntilRef.current
  }, [scrollPlan, updateFollowing])

  const scrollToEnd = useCallback((behavior: 'instant' | 'smooth') => {
    // live tail 拆分后虚拟行不含流式尾行，scrollToIndex(count-1) 不再等价于真贴底；
    // bottomRef 挂在全部内容（含尾行 / 状态指示器）之后，两条分支同一路径。
    bottomRef.current?.scrollIntoView({ behavior })
  }, [scrollRef, bottomRef])

  // 内容变化（流式 delta / 新消息 / 测高修正）后的锚定：先对账用户滚动权，再决定贴底。
  // following=false（上滑读历史）时绝不拉回；贴底动作标记程序化窗口并写后回读记账。
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const atBottom = isNearBottomDistance(distanceToBottomPx(el.scrollTop, el.scrollHeight, el.clientHeight))
    const following = reconcileFollowingForContentAnchor({
      following: followingRef.current,
      atBottom,
      scrollTop: el.scrollTop,
      lastObservedScrollTop: lastObservedScrollTopRef.current,
      userScrollIntent: readUserIntent(),
    })
    updateFollowing(following)
    if (anchorActionAfterContentChange(following) !== 'stickToBottom') {
      // 已解除跟随：撤掉还在排队中的贴底帧，避免旧意图把用户拽回去
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
      return
    }
    // Streaming can update state many times per frame. Coalesce scroll work
    // to one layout pass per animation frame instead of forcing a layout on
    // every token.
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      programmaticUntilRef.current = Date.now() + PROGRAMMATIC_WINDOW_MS
      bottomRef.current?.scrollIntoView({ behavior: isStreaming ? 'instant' : 'smooth' })
      const elNow = scrollRef.current
      if (elNow) lastObservedScrollTopRef.current = elNow.scrollTop
    })
  }, [messages, isStreaming, readUserIntent, updateFollowing])

  // 达到阈值后只在粘底时切入虚拟化：上翻阅读历史时切换布局会让整列按估算重排、视口跳位。
  useEffect(() => {
    if (virtualized || awayFromBottom) return
    if (turns.length >= VIRTUALIZE_MIN_TURNS) setVirtualized(true)
  }, [virtualized, awayFromBottom, turns.length])

  useEffect(() => () => {
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current)
      // StrictMode 会保留 ref 并重跑 effect，已取消的帧不能阻止后续贴底。
      scrollRafRef.current = null
    }
  }, [])

  /** 悬浮「回到底部」：滚到底并恢复跟随（随后的 scroll 事件经来源裁决保持跟随） */
  const scrollToBottom = () => {
    updateFollowing(true)
    programmaticUntilRef.current = Date.now() + PROGRAMMATIC_WINDOW_MS
    scrollToEnd('smooth')
  }

// 空对话**也必须渲染这个 flex-1 容器**，不能 return null。
// 它是消息区撑满剩余高度的唯一依据：少了它，整列就没有任何可伸展的元素，
// 输入框会紧跟在顶部那几行后面浮在半空，底下留一大片死区 ——
// 消息越多它越往下走，看起来像「输入框能被人拖着换位置」。
// 空态下面就是没有内容，容器本身不可见，所以视觉上与原来一致。
if (messages.length === 0) {
  return <div className="relative flex-1 min-h-0 flex flex-col" aria-hidden />
}

  // 撤回/编辑的锚点判定用「最后一条可撤回的用户消息」而不是「最后一个 turn」：
  // 只撤销文件时会在尾部多出一条合成回执 turn，按后者算会让上一轮的两个按钮凭空消失。
  const rewindAnchorIndex = lastRewindableTurnIndex(messages)
  const rewindAnchorId = rewindAnchorIndex >= 0 ? (messages[rewindAnchorIndex]?.id ?? null) : null
  const rows = useVirtual ? selectTurnRows(virtualizedTurns, virtualizer.getVirtualItems()) : []

  // overflow-clip：根自身不可滚，且不再把内层 scroller 的内容高度传播给祖先
  // （传播会让外层 overflow-hidden 祖先也获得假 scrollHeight，bug 换层复发）
  return (
    <CommandTaskNoticesContext.Provider value={commandNotices}>
    <div className="relative flex-1 min-h-0 flex flex-col overflow-clip">
      {/* 划词追问入口：只认本时间线内的选区，弹出的按钮走 portal，不占布局 */}
      <SelectionQuoteTrigger sessionId={sessionId} containerRef={scrollRef} />
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 pb-6">
        {/* 行距由每行自身的 pt-6 承载（rem，随字号缩放），两条分支共用，切换时总高不变 */}
        <div
          className={useVirtual ? 'relative' : undefined}
          style={useVirtual ? { height: virtualizer.getTotalSize() } : undefined}
        >
          {useVirtual
            ? rows.map(({ turn, row }) => (
                <div
                  key={row.turnId}
                  data-turn-index={row.index}
                  ref={measureRow}
                  className="absolute left-0 right-0 top-0 pt-6"
                  style={{ transform: `translateY(${row.start}px)` }}
                >
                  <TurnPanel
                    turn={turn}
                    isLastTurn={turn.turnId === lastTurnId}
                    isStreaming={isStreaming}
                    vibe={vibe}
                    sessionId={sessionId}
                    canRewindAnchor={turn.userMsg.id === rewindAnchorId}
                    onResend={onResend}
                    annotationMap={annotationMap}
                  />
                </div>
              ))
            : virtualizedTurns.map((turn, index) => (
                <div key={turn.turnId} data-turn-index={index} className="pt-6">
                  <TurnPanel
                    turn={turn}
                    isLastTurn={turn.turnId === lastTurnId}
                    isStreaming={isStreaming}
                    vibe={vibe}
                    sessionId={sessionId}
                    canRewindAnchor={turn.userMsg.id === rewindAnchorId}
                    onResend={onResend}
                    annotationMap={annotationMap}
                  />
                </div>
              ))}
        </div>
        {/*
          流式尾行（live tail）：不进虚拟行。正文 DOM 先长高、ResizeObserver 下一帧才回填
          totalSize——虚拟行里轮尾的「工作状态指示器」会跟着抖一下，普通文档流没有这个窗口期。
          只拆真正的最后一个流式 turn，历史或陈旧 running 行仍归虚拟列表。
        */}
        {liveTurn && (
          <div key={liveTurn.turnId} data-turn-index={liveTurnIndex ?? undefined} ref={liveRowRef} className="pt-6">
            <TurnPanel
              turn={liveTurn}
              isLastTurn
              isStreaming={isStreaming}
              vibe={vibe}
              sessionId={sessionId}
              canRewindAnchor={liveTurn.userMsg.id === rewindAnchorId}
              onResend={onResend}
              annotationMap={annotationMap}
            />
          </div>
        )}
        {/* 行间距口径与上方一致：指示器前 24、其后再留 24 + 容器 pb-6，等价改造前 space-y-6 + py-6 */}
        {agentActivity.active && (
          <div className="pt-6">
            {/* Agent 工作状态指示器：像素网格 + 阶段文案 + 耗时，固定在对话最底部 */}
            <AgentStatusIndicator messages={messages} sessionId={sessionId} activity={agentActivity} vibe={vibe} />
          </div>
        )}
        {orphanAnnotations && (
          <div className="pt-6">
            <AnnotationCards sessionId={sessionId} annotations={orphanAnnotations} vibe={vibe} />
          </div>
        )}
        <div ref={bottomRef} className="pt-6" />
      </div>
      {/* 流式期间用户上翻：底部中央悬浮「回到底部」按钮 */}
      {awayFromBottom && agentActivity.active && (
        <button
          type="button"
          onClick={scrollToBottom}
          aria-label={t('chat.scrollToBottom')}
          title={t('chat.scrollToBottom')}
          className={`absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex h-8 w-8 items-center justify-center rounded-full border shadow-elevation-2 transition-colors animate-fade-in ${
            vibe
              ? 'bg-black/60 border-white/15 text-white/80 hover:bg-black/80'
              : 'bg-dark-surfaceContainerHigh border-dark-onSurfaceVariant/15 text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHighest'
          }`}
        >
          <ChevronDown size={16} />
        </button>
      )}
    </div>
    </CommandTaskNoticesContext.Provider>
  )
}
