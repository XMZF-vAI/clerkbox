/**
 * 划词追问与批注的纯逻辑 + 落库口径守卫。
 *
 * 这里锁三件在界面上很难一眼看出来、但错了就再也追不回来的事：
 *  1. 摘录随**侧聊会话行**落库、批注随**主会话行**落库 —— 撤回 / 压缩重写消息行都碰不到它们；
 *  2. 侧聊必须躲开三条「空会话清理」规则，否则刚开出来还没发问就被当垃圾删掉；
 *  3. 摘录找不到原文时判为断链，但摘录本身必须照常显示。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/lib/ipc-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/ipc-client')>()
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      dbCreateSession: vi.fn(async () => undefined),
      dbDeleteSession: vi.fn(async () => undefined),
      dbAddMessage: vi.fn(async () => undefined),
      dbUpdateSessionTitle: vi.fn(async () => undefined),
      ckptRemoveSession: vi.fn(async () => undefined),
      cancelSessionCommands: vi.fn(async () => undefined),
      agentDropSession: vi.fn(async () => undefined),
    },
  }
})

import { NEW_SESSION_TITLE } from '../src/lib/chat-row'
import {
  MAX_QUOTE_CHARS,
  SESSION_KIND_SIDE,
  buildSideChatFirstTurn,
  createSelectionQuote,
  decodeSessionSideFields,
  deriveSideSessionTitle,
  encodeSessionSideFields,
  groupAnnotationsByMessage,
  isQuoteBroken,
  isSideSessionRow,
  locateQuote,
  normalizeQuoteText,
  type SelectionQuote,
} from '../src/lib/selection-quote'
import { useChatStore } from '../src/stores/chat-store'
import { useWorkbenchStore } from '../src/stores/workbench-store'

const quoteOf = (overrides: Partial<SelectionQuote> = {}): SelectionQuote => ({
  sessionId: 'main',
  messageId: 'm1',
  role: 'assistant',
  text: '需要重构这段逻辑',
  offset: 4,
  contextBefore: '前面',
  contextAfter: '后面',
  createdAt: 1,
  ...overrides,
})

describe('摘录构造', () => {
  it('归一化不换行空格与 CRLF，并去掉首尾空白', () => {
    expect(normalizeQuoteText('  a\u00a0b\r\nc  ')).toBe('a b\nc')
  })

  it('太短（误触）与太长（全选）都不成摘录', () => {
    expect(createSelectionQuote({ sessionId: 's', messageId: 'm', role: 'user', text: '好', content: '好' })).toBeNull()
    const long = 'x'.repeat(MAX_QUOTE_CHARS + 1)
    expect(createSelectionQuote({ sessionId: 's', messageId: 'm', role: 'user', text: long, content: long })).toBeNull()
  })

  it('带上偏移与前后上下文', () => {
    const content = '前面这段需要重构这段逻辑，后面继续'
    const quote = createSelectionQuote({ sessionId: 's', messageId: 'm', role: 'assistant', text: '需要重构这段逻辑', content })
    expect(quote?.offset).toBe(content.indexOf('需要重构这段逻辑'))
    expect(quote?.contextBefore.endsWith('前面这段')).toBe(true)
    expect(quote?.contextAfter.startsWith('，后面')).toBe(true)
  })

  it('DOM 空白与原文对不上时退回空白宽容匹配，仍然给得出偏移', () => {
    expect(locateQuote('alpha beta gamma', 'alpha   beta')).toBe(0)
  })

  it('定位不到时只丢偏移，摘录本身照常保留', () => {
    const quote = createSelectionQuote({ sessionId: 's', messageId: 'm', role: 'assistant', text: '完全不在正文里', content: '别的内容' })
    expect(quote).not.toBeNull()
    expect(quote?.offset).toBeNull()
    expect(quote?.text).toBe('完全不在正文里')
  })
})

describe('断链判定', () => {
  const messages = [{ id: 'm1', content: '这里需要重构这段逻辑才对' }]

  it('原消息还在、正文也还找得到 → 链接完好', () => {
    expect(isQuoteBroken(messages, { messageId: 'm1', text: '需要重构这段逻辑' })).toBe(false)
  })

  it('原消息被撤回 / 压缩重写掉 → 断链', () => {
    expect(isQuoteBroken(messages, { messageId: 'gone', text: '需要重构这段逻辑' })).toBe(true)
  })

  it('消息还在但正文里已经没有这段话 → 断链', () => {
    expect(isQuoteBroken(messages, { messageId: 'm1', text: '早就不在正文里了' })).toBe(true)
  })
})

describe('侧聊标题与首轮注入', () => {
  it('标题永远不是「新会话」哨兵值（否则会被空会话清理规则删掉）', () => {
    expect(deriveSideSessionTitle('随便一段摘录')).not.toBe(NEW_SESSION_TITLE)
    expect(deriveSideSessionTitle('  ')).not.toBe(NEW_SESSION_TITLE)
    expect(deriveSideSessionTitle('x'.repeat(80)).length).toBeLessThanOrEqual(24)
  })

  it('首轮把摘录作为引用块参考数据拼在问题前面', () => {
    const turn = buildSideChatFirstTurn('为什么？', { text: '第一行\n第二行' }, { reference: '参考：', question: '问题：' })
    expect(turn).toBe('参考：\n> 第一行\n> 第二行\n\n问题：\n为什么？')
  })

  it('没有问题就不成一轮（不会发出只有摘录的空消息）', () => {
    expect(buildSideChatFirstTurn('   ', { text: '摘录' }, { reference: '参考：', question: '问题：' })).toBe('')
  })
})

describe('会话行编解码', () => {
  it('侧聊字段往返一致，且不带空键', () => {
    const row = encodeSessionSideFields({ kind: SESSION_KIND_SIDE, parentSessionId: 'main', selectionQuote: quoteOf() })
    expect(row.session_kind).toBe(SESSION_KIND_SIDE)
    expect(row.parent_session_id).toBe('main')
    expect(decodeSessionSideFields(row as unknown as Record<string, unknown>)).toEqual({
      kind: SESSION_KIND_SIDE,
      parentSessionId: 'main',
      selectionQuote: quoteOf(),
    })
    expect(encodeSessionSideFields({})).toEqual({})
  })

  it('写坏的摘录只丢摘录，会话本身照常解码', () => {
    expect(decodeSessionSideFields({ session_kind: SESSION_KIND_SIDE, selection_quote: { text: 1 } })).toEqual({ kind: SESSION_KIND_SIDE })
    expect(decodeSessionSideFields({ annotations: [{ id: 'a' }, { id: 'b', messageId: 'm', quote: 'q' }] }).annotations).toHaveLength(1)
  })

  it('老行（没有这些键）一律缺省', () => {
    expect(decodeSessionSideFields({})).toEqual({})
    expect(isSideSessionRow({})).toBe(false)
    expect(isSideSessionRow({ session_kind: SESSION_KIND_SIDE })).toBe(true)
  })

  it('批注按原消息分组', () => {
    const map = groupAnnotationsByMessage([
      { id: 'a', messageId: 'm1', quote: 'q', offset: null, contextBefore: '', contextAfter: '', note: '', createdAt: 1 },
      { id: 'b', messageId: 'm1', quote: 'q2', offset: null, contextBefore: '', contextAfter: '', note: '', createdAt: 2 },
    ])
    expect(map.get('m1')).toHaveLength(2)
  })
})

describe('侧聊会话在 store 里的生命周期', () => {
  beforeEach(() => {
    useChatStore.setState({
      sessions: [{ id: 'main', title: '主对话', messages: [], createdAt: 1, updatedAt: 1 }],
      activeSessionId: 'main',
      drafts: {},
      draftSubmitting: {},
      sessionErrors: {},
      queuedMessages: {},
      sessionStatus: {},
      streamingSessionIds: new Set<string>(),
      rewindingSessionIds: new Set<string>(),
    })
  })

  it('开侧聊不抢当前视图，摘录立刻随会话行落库', () => {
    const id = useChatStore.getState().createSideSession('main', quoteOf())
    const side = useChatStore.getState().sessions.find((s) => s.id === id)
    expect(useChatStore.getState().activeSessionId).toBe('main')
    expect(side?.kind).toBe('side')
    expect(side?.parentSessionId).toBe('main')
    expect(side?.selectionQuote?.text).toBe('需要重构这段逻辑')
    expect(side?.title).not.toBe(NEW_SESSION_TITLE)
  })

  it('还没发过消息的侧聊不会被空会话清理规则删掉', () => {
    const id = useChatStore.getState().createSideSession('main', quoteOf())
    useChatStore.getState().setActiveSession('main')
    expect(useChatStore.getState().sessions.some((s) => s.id === id)).toBe(true)
  })

  it('删主会话时，它名下的侧聊一并回收', () => {
    const id = useChatStore.getState().createSideSession('main', quoteOf())
    useChatStore.getState().deleteSession('main')
    expect(useChatStore.getState().sessions.some((s) => s.id === id)).toBe(false)
  })

  it('批注追加在主会话上（原消息撤回后仍在）', () => {
    useChatStore.getState().addAnnotation('main', {
      id: 'a1', messageId: 'm1', quote: '需要重构这段逻辑', offset: 4, contextBefore: '', contextAfter: '',
      note: '结论', sideSessionId: 'side-1', createdAt: 2,
    })
    expect(useChatStore.getState().sessions.find((s) => s.id === 'main')?.annotations).toHaveLength(1)
  })
})

describe('侧聊在工作台里的标签', () => {
  beforeEach(() => {
    useWorkbenchStore.setState({ slices: {}, boundSessionId: null })
  })

  it('开在主会话的分片里，重复打开只聚焦同一个标签', () => {
    const store = useWorkbenchStore.getState()
    store.bindSession('main')
    store.openSideChat('main', 'side-1')
    store.openSideChat('main', 'side-1')
    const slice = useWorkbenchStore.getState().slices.main
    expect(slice.tabs).toEqual([{ id: 'side-chat:side-1', kind: 'side-chat', sessionId: 'side-1' }])
    expect(slice.activeTabId).toBe('side-chat:side-1')
    expect(slice.visible).toBe(true)
  })
})
