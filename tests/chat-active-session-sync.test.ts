import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  let rev = 1
  return {
    nextRev: () => ++rev,
    dbGetRevision: vi.fn(async () => 1),
    dbGetAllSessions: vi.fn(async () => [] as Record<string, unknown>[]),
    dbGetMessages: vi.fn(async () => [] as Record<string, unknown>[]),
    dbDeleteSession: vi.fn(async () => undefined),
    dbGetRecents: vi.fn(async () => [] as string[]),
  }
})

vi.mock('../src/lib/ipc-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/ipc-client')>()
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      dbGetRevision: (...args: unknown[]) => {
        h.dbGetRevision(...args as [])
        return Promise.resolve(h.nextRev())
      },
      dbGetAllSessions: h.dbGetAllSessions,
      dbGetMessages: h.dbGetMessages,
      dbDeleteSession: h.dbDeleteSession,
      dbGetRecents: h.dbGetRecents,
    },
  }
})

import { useChatStore } from '../src/stores/chat-store'

beforeEach(() => {
  vi.clearAllMocks()
  useChatStore.setState({
    sessions: [
      { id: 'keep-1', title: '已有对话', messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 50 }], createdAt: 2, updatedAt: 50 } as never,
      { id: 'active-1', title: '新会话', messages: [], createdAt: 1, updatedAt: 10 } as never,
    ],
    activeSessionId: 'active-1',
    initialized: true,
    drafts: {},
    draftSubmitting: {},
    rewindingSessionIds: new Set<string>(),
    rewindRevisions: {},
    streamingSessionIds: new Set<string>(),
  })
})

describe('syncFromDb activeSessionId 收敛', () => {
  it('空壳 DB 行触发清理导致当前会话移出 sessions 时，activeSessionId 不悬空且新会话草稿可写入', async () => {
    h.dbGetAllSessions.mockResolvedValue([
      { id: 'active-1', title: '新会话', created_at: 1, updated_at: 10 },
      { id: 'keep-1', title: '已有对话', created_at: 2, updated_at: 40 },
    ] as never)
    h.dbGetMessages.mockResolvedValue([] as never)

    await useChatStore.getState().syncFromDb()

    const after = useChatStore.getState()
    expect(after.sessions.some((s) => s.id === 'active-1')).toBe(false)
    expect(after.activeSessionId).toBeNull()

    // ChatPage 自愈守卫（initialized && !activeSessionExists）补建新会话后可正常输入
    const newId = after.createSession()
    expect(useChatStore.getState().activeSessionId).toBe(newId)
    useChatStore.getState().updateDraft(newId, { content: '能打字了' })
    expect(useChatStore.getState().drafts[newId]?.content).toBe('能打字了')
  })

  it('当前会话仍在合并结果中时保持 activeSessionId 不变', async () => {
    useChatStore.setState({ activeSessionId: 'keep-1' })
    h.dbGetAllSessions.mockResolvedValue([
      { id: 'keep-1', title: '已有对话', created_at: 2, updated_at: 40 },
    ] as never)

    await useChatStore.getState().syncFromDb()

    expect(useChatStore.getState().activeSessionId).toBe('keep-1')
  })
})
