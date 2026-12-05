import { describe, expect, it } from 'vitest'
import { filterArchivedSessions, pickReplacementSessionId } from '../src/lib/session-archive'

describe('pickReplacementSessionId', () => {
  const sessions = [
    { id: 'a', workingDir: 'D:/proj', archivedAt: 1 },
    { id: 'b', workingDir: 'D:/proj' },
    { id: 'c', workingDir: 'D:/other' },
    { id: 'd', workingDir: 'D:/other', archivedAt: 2 },
  ]

  it('优先顶上同项目的活动会话', () => {
    expect(pickReplacementSessionId(sessions, 'a')).toBe('b')
  })

  it('同项目没有活动会话时退回任意活动会话', () => {
    expect(pickReplacementSessionId([{ id: 'a', workingDir: 'D:/proj', archivedAt: 1 }, { id: 'c', workingDir: 'D:/other' }], 'a')).toBe('c')
  })

  it('归档会话不参与顶上', () => {
    expect(pickReplacementSessionId([{ id: 'a', archivedAt: 1 }, { id: 'd', archivedAt: 2 }], 'a')).toBeNull()
  })

  it('没有任何其它会话时返回 null（调用方新建）', () => {
    expect(pickReplacementSessionId([{ id: 'a' }], 'a')).toBeNull()
  })

  it('默认目录（无 workingDir）的会话按同一项目处理', () => {
    expect(pickReplacementSessionId([{ id: 'a', archivedAt: 1 }, { id: 'b' }], 'a')).toBe('b')
  })
})

describe('filterArchivedSessions', () => {
  const sessions = [
    { title: 'Alpha', workingDir: 'D:/proj', archivedAt: 10 },
    { title: 'Beta', workingDir: 'D:/other', archivedAt: 30 },
    { title: 'Gamma', workingDir: 'D:/proj' },
  ]

  it('只列归档会话，按归档时间倒序', () => {
    expect(filterArchivedSessions(sessions, '').map((s) => s.title)).toEqual(['Beta', 'Alpha'])
  })

  it('关键词命中标题或目录，大小写不敏感', () => {
    expect(filterArchivedSessions(sessions, 'alpha').map((s) => s.title)).toEqual(['Alpha'])
    expect(filterArchivedSessions(sessions, 'OTHER').map((s) => s.title)).toEqual(['Beta'])
    expect(filterArchivedSessions(sessions, 'proj').map((s) => s.title)).toEqual(['Alpha'])
  })

  it('没有命中时返回空列表', () => {
    expect(filterArchivedSessions(sessions, 'zzz')).toEqual([])
  })

  it('活动会话永远不出现在归档列表里', () => {
    expect(filterArchivedSessions(sessions, '').some((s) => s.title === 'Gamma')).toBe(false)
  })
})
