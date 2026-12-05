import { describe, expect, it } from 'vitest'
import { buildOutline, OUTLINE_PREVIEW_CHARS } from '../src/lib/session-outline'

describe('buildOutline', () => {
  it('按用户提问分组，助手消息不构成目录项', () => {
    const entries = buildOutline([
      { id: 'u1', role: 'user', content: '第一问' },
      { id: 'a1', role: 'assistant', content: '第一答' },
      { id: 'u2', role: 'user', content: '第二问' },
      { id: 'a2', role: 'assistant', content: '第二答' },
    ])
    expect(entries.map((e) => [e.index, e.messageId, e.text])).toEqual([
      [1, 'u1', '第一问'],
      [2, 'u2', '第二问'],
    ])
  })

  it('合成消息不进目录', () => {
    const entries = buildOutline([
      { id: 'u1', role: 'user', content: '真实提问' },
      { id: 'c1', role: 'user', content: '压缩摘要', isCompactSummary: true },
      { id: 'c2', role: 'user', content: '附件恢复', isCompactAttachment: true },
      { id: 'c3', role: 'user', content: '撤回回执', isRewindNotice: true },
      { id: 'c4', role: 'user', content: '子代理通知', isSubAgentNotice: true },
      { id: 'c5', role: 'user', content: '子代理卡片', isSubAgentCard: true },
      { id: 'c6', role: 'user', content: '子代理消息', subAgentId: 'run-1' },
      { id: 'c7', role: 'user', content: '目标事件', goalEvent: { kind: 'set' } },
    ])
    expect(entries.map((e) => e.messageId)).toEqual(['u1'])
  })

  it('空内容跳过，长文本截断并折叠换行', () => {
    const long = `${'问'.repeat(OUTLINE_PREVIEW_CHARS + 50)}`
    const entries = buildOutline([
      { id: 'u0', role: 'user', content: '   ' },
      { id: 'u1', role: 'user', content: `第一行\n第二行` },
      { id: 'u2', role: 'user', content: long },
    ])
    expect(entries.map((e) => e.messageId)).toEqual(['u1', 'u2'])
    expect(entries[0]!.text).toBe('第一行 第二行')
    expect(entries[1]!.text.endsWith('…')).toBe(true)
    expect(entries[1]!.text.length).toBe(OUTLINE_PREVIEW_CHARS + 1)
  })

  it('200+ 轮也能保持序号连续', () => {
    const messages = Array.from({ length: 250 }, (_, i) => [
      { id: `u${i}`, role: 'user', content: `问题 ${i}` },
      { id: `a${i}`, role: 'assistant', content: `回答 ${i}` },
    ]).flat()
    const entries = buildOutline(messages)
    expect(entries).toHaveLength(250)
    expect(entries[249]!.index).toBe(250)
  })
})
