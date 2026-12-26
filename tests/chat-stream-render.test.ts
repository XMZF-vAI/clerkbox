import { createElement, StrictMode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import MessageList from '../src/components/chat/MessageList'
import { resetReasoningTrackForTests } from '../src/components/chat/ReasoningRow'
import type { Message } from '../src/types/agent'

vi.mock('../src/components/chat/SelectionQuoteTrigger', () => ({ default: () => null }))
vi.mock('../src/components/chat/MessageItem', () => ({ default: () => null }))
vi.mock('../src/components/chat/MarkdownContent', () => ({ MarkdownContent: ({ content }: { content: string }) => content }))

// Node 测试环境只提供挂载单个回合所需的 DOM 接口，保留 React 的真实调度和 effect。
function createContainer() {
  const noop = () => {}
  const events = { addEventListener: noop, removeEventListener: noop }
  const scrollIntoView = vi.fn()
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const view = { ...events, HTMLIFrameElement: class {}, ResizeObserver, setTimeout, clearTimeout }
  const doc = {
    ...events, nodeType: 9, defaultView: view, activeElement: null, documentElement: {},
    createElement: element,
    createElementNS: (_ns: string, tag: string) => element(tag),
    createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text }),
  }
  function element(tag: string): HTMLElement {
    return {
      ...events, nodeType: 1, nodeName: tag.toUpperCase(), tagName: tag.toUpperCase(), ownerDocument: doc,
      setAttribute: noop, removeAttribute: noop, appendChild: noop, insertBefore: noop, removeChild: noop,
      style: { setProperty: noop }, dataset: {}, scrollIntoView, scrollTo: noop,
      scrollTop: 0, scrollHeight: 100, clientHeight: 100, scrollWidth: 200, clientWidth: 100,
      querySelectorAll: () => [], querySelector: () => null,
      getBoundingClientRect: () => ({ top: 0, bottom: 100, width: 100, height: 100 }),
    } as unknown as HTMLElement
  }
  vi.stubGlobal('window', { ...view, document: doc })
  vi.stubGlobal('ResizeObserver', ResizeObserver)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  return { container: element('div'), frames, scrollIntoView }
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetReasoningTrackForTests()
})

it.each(['thinkingContent', 'content'] as const)('连续写入 %s 时不会触发 React 嵌套更新上限', async (field) => {
  const user: Message = { id: 'user', timestamp: 1, role: 'user', content: '问题' }
  const reply: Message = { id: 'reply', timestamp: 2, role: 'assistant', content: '', _isStreaming: true }
  const useStream = create(() => ({ messages: [user, reply] }))
  const errors: unknown[] = []
  const { container, frames, scrollIntoView } = createContainer()
  const root = createRoot(container, { onUncaughtError: (error) => errors.push(error) })
  let rendered: Message | undefined
  function Timeline() {
    const messages = useStream((state) => state.messages)
    rendered = messages[1]
    return createElement(MessageList, { messages, isStreaming: true, sessionId: field, onResend: () => {} })
  }
  try {
    flushSync(() => root.render(createElement(StrictMode, null, createElement(Timeline))))
    await new Promise<void>((resolve) => setImmediate(resolve))
    // 模拟渲染变慢时连续消费已积压的分片。每次让同步订阅先提交，但不插入定时器。
    for (let i = 1; i <= 100; i++) {
      useStream.setState({ messages: [user, { ...reply, [field]: '片'.repeat(i) }] })
      await Promise.resolve()
    }
    expect(errors).toEqual([])
    expect(rendered?.[field]).toHaveLength(100)
    // StrictMode 首次清理后仍能安排贴底，积压的分片共用一帧。
    for (const frame of [...frames.values()]) frame(0)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant' })
  } finally {
    root.unmount()
    // 在撤掉 window 前让 React 调度器处理已排队的 effect。
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
})
