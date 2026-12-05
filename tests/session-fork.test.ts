import { describe, expect, it } from 'vitest'
import type { MessageRow } from '../src/types/ipc'
import {
  collectSnapshotRefs,
  forkErrorFromMessage,
  forkHistoryVersion,
  forkMessageRows,
  isClosedToolBoundary,
  makeForkMessageId,
  makeForkSessionId,
  planSessionFork,
} from '../src/lib/session-fork'

function row(overrides: Partial<MessageRow> & { id: string }): MessageRow {
  return {
    session_id: 'src',
    role: 'assistant',
    content: '',
    timestamp: 1,
    ...overrides,
  } as MessageRow
}

describe('isClosedToolBoundary', () => {
  it('没有工具调用的消息天然闭合', () => {
    expect(isClosedToolBoundary(row({ id: 'a' }))).toBe(true)
  })

  it('每个调用都有对应结果才算闭合', () => {
    const calls = JSON.stringify([{ id: 'c1', name: 'read_file', arguments: {} }, { id: 'c2', name: 'list_dir', arguments: {} }])
    const closed = row({ id: 'a', tool_calls: calls, tool_results: JSON.stringify([{ toolCallId: 'c1', content: 'ok' }, { toolCallId: 'c2', content: 'ok' }]) })
    const half = row({ id: 'a', tool_calls: calls, tool_results: JSON.stringify([{ toolCallId: 'c1', content: 'ok' }]) })
    const none = row({ id: 'a', tool_calls: calls })
    expect(isClosedToolBoundary(closed)).toBe(true)
    expect(isClosedToolBoundary(half)).toBe(false)
    expect(isClosedToolBoundary(none)).toBe(false)
  })

  it('坏掉的 JSON 列按「未闭合」处理（fail-closed）', () => {
    expect(isClosedToolBoundary(row({ id: 'a', tool_calls: '{not json' }))).toBe(true)
    expect(isClosedToolBoundary(row({ id: 'a', tool_calls: JSON.stringify([{ id: 'c1', name: 'x', arguments: {} }]), tool_results: 'oops' }))).toBe(false)
  })
})

describe('planSessionFork', () => {
  const rows: MessageRow[] = [
    row({ id: 'm1', role: 'user', content: 'hi' }),
    row({ id: 'm2', content: 'hello' }),
    row({ id: 'm3', role: 'user', content: 'again' }),
    row({ id: 'm4', content: 'sure' }),
  ]

  it('前缀含锚点且保持原顺序', () => {
    const decision = planSessionFork(rows, 'm2')
    expect(decision.ok).toBe(true)
    if (!decision.ok) return
    expect(decision.plan.prefix.map((r) => r.id)).toEqual(['m1', 'm2'])
  })

  it('锚点不存在时拒绝', () => {
    expect(planSessionFork(rows, 'nope')).toEqual({ ok: false, error: 'anchor-not-found' })
  })

  it('锚点落在未闭合的工具序列上时拒绝', () => {
    const withHalfTool = [
      row({ id: 'm1', role: 'user', content: 'hi' }),
      row({ id: 'm2', tool_calls: JSON.stringify([{ id: 'c1', name: 'x', arguments: {} }]) }),
    ]
    expect(planSessionFork(withHalfTool, 'm2')).toEqual({ ok: false, error: 'anchor-not-closed' })
  })

  it('历史版本对不上时整体拒绝（并发历史变动）', () => {
    expect(planSessionFork(rows, 'm2', 'stale-version')).toEqual({ ok: false, error: 'history-changed' })
    expect(planSessionFork(rows, 'm2', forkHistoryVersion(rows)).ok).toBe(true)
  })

  it('历史版本随内容变化', () => {
    const changed = rows.map((r) => (r.id === 'm2' ? { ...r, content: 'changed' } : r))
    expect(forkHistoryVersion(changed)).not.toBe(forkHistoryVersion(rows))
  })
})

describe('collectSnapshotRefs', () => {
  it('收集前缀里的快照正文名并去重', () => {
    const checkpoint = (ref: string) => JSON.stringify([{
      id: `ck-${ref}`,
      toolCallId: 'c1',
      toolName: 'write_file',
      path: '/tmp/a.txt',
      existedBefore: true,
      beforeRef: ref,
      afterHash: 'h',
      beforeBytes: 1,
      createdAt: 0,
    }])
    const rows = [
      row({ id: 'm1', file_checkpoints: checkpoint('ck-1.txt') }),
      row({ id: 'm2', file_checkpoints: checkpoint('ck-1.txt') }),
      row({ id: 'm3', file_checkpoints: checkpoint('ck-2.txt') }),
    ]
    expect(collectSnapshotRefs(rows)).toEqual(['ck-1.txt', 'ck-2.txt'])
  })

  it('坏掉的快照列不产生引用', () => {
    expect(collectSnapshotRefs([row({ id: 'm1', file_checkpoints: 'oops' })])).toEqual([])
  })
})

describe('forkMessageRows', () => {
  it('换新 id 与 session_id，其余列原样保留', () => {
    const source = [
      row({ id: 'm1', role: 'user', content: 'hi', attachments: JSON.stringify([{ id: 'a1', kind: 'image', name: 'p.png', dataUrl: 'data:' }]) }),
      row({ id: 'm2', content: 'hello', tool_calls: JSON.stringify([{ id: 'c1', name: 'x', arguments: {} }]), tool_results: JSON.stringify([{ toolCallId: 'c1', content: 'ok' }]) }),
    ]
    let counter = 0
    const copies = forkMessageRows(source, 'new-session', () => `copy-${++counter}`)
    expect(copies.map((r) => r.id)).toEqual(['copy-1', 'copy-2'])
    expect(copies.every((r) => r.session_id === 'new-session')).toBe(true)
    expect(copies[0]!.attachments).toBe(source[0]!.attachments)
    // 工具调用与结果的配对在同一行内，复制后仍然闭合
    expect(isClosedToolBoundary(copies[1]!)).toBe(true)
    // 源行不被改动
    expect(source[0]!.id).toBe('m1')
    expect(source[0]!.session_id).toBe('src')
  })

  it('两次分叉拿到互相独立的 id', () => {
    const a = forkMessageRows([row({ id: 'm1' })], 'a', makeForkMessageId)
    const b = forkMessageRows([row({ id: 'm1' })], 'b', makeForkMessageId)
    expect(a[0]!.id).not.toBe(b[0]!.id)
  })
})

describe('id 生成与错误归一', () => {
  it('会话与消息 id 形状稳定且互不重复', () => {
    expect(makeForkSessionId(1)).toMatch(/^sess-1-[a-z0-9]{6}$/)
    expect(makeForkMessageId(1)).toMatch(/^msg-1-[a-z0-9]{6}$/)
    expect(makeForkMessageId(1)).not.toBe(makeForkMessageId(1))
  })

  it('主进程错误文案映射到稳定原因码', () => {
    expect(forkErrorFromMessage('fork-anchor-not-found')).toBe('anchor-not-found')
    expect(forkErrorFromMessage('fork-anchor-not-closed')).toBe('anchor-not-closed')
    expect(forkErrorFromMessage('fork-history-changed')).toBe('history-changed')
    expect(forkErrorFromMessage('fork-source-not-found')).toBe('source-not-found')
    expect(forkErrorFromMessage('fork-local-only')).toBe('host-failed')
    expect(forkErrorFromMessage('boom')).toBe('host-failed')
  })
})
