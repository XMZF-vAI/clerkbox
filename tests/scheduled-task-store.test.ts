import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 渲染层调度的四条产品约定（store 侧）：
 *  1. 只有计划触发才认领 + 抬高水位线；手动「立即运行」两者都不做；
 *  2. 一次性任务跑成功即自动停用，失败/中断保持启用以便手动重试；
 *  3. 停用 / 编辑 / 删除会作废该任务已抢到的认领；
 *  4. 认领表随任务表持久化，水合时剪枝。
 */
const { kv, ipcStub } = vi.hoisted(() => {
  const kv = new Map<string, string>()
  const ipcStub = {
    kvGet: vi.fn(async (key: string) => kv.get(key) ?? null),
    kvPatch: vi.fn(async ({ name, value }: { name: string; value: string | null }) => {
      if (value === null) kv.delete(name)
      else kv.set(name, value)
      return { value }
    }),
    kvSet: vi.fn(async (key: string, value: string) => {
      kv.set(key, value)
    }),
    kvRemove: vi.fn(async (key: string) => {
      kv.delete(key)
    }),
    setKeepAwake: vi.fn(async () => {}),
  }
  return { kv, ipcStub }
})
vi.mock('../src/lib/ipc-client', () => ({ ipc: ipcStub, isWebUIMode: false }))

let sessionCounter = 0
vi.mock('../src/stores/chat-store', () => ({
  useChatStore: {
    getState: () => ({
      createSession: () => `session-${(sessionCounter += 1)}`,
      streamingSessionIds: new Set<string>(),
      sessionStatus: {} as Record<string, string>,
      sessions: [] as Array<{ id: string; messages: Array<{ role: string; content: string }> }>,
    }),
  },
  getSessionAbortController: () => undefined,
}))

import { useScheduledTasksStore } from '../src/stores/scheduled-tasks-store'
import { claimKey, scheduleFingerprint } from '../src/lib/scheduled-task-claim'
import type { ScheduledTaskDraft } from '../src/types/scheduled-task'

const store = () => useScheduledTasksStore.getState()

const draft = (over: Partial<ScheduledTaskDraft> = {}): ScheduledTaskDraft => ({
  name: '任务',
  prompt: '汇总今天的提交。',
  schedule: { kind: 'daily', hour: 18, minute: 30 },
  model: null,
  enabled: true,
  ...over,
})

beforeEach(() => {
  kv.clear()
  sessionCounter = 0
  useScheduledTasksStore.setState({ tasks: [], runs: [], proposals: [], proposalDecisions: {}, queue: [], claims: {} })
})

describe('手动运行不消费计划触发', () => {
  it('enqueueRun(manual) 不写认领也不抬高水位线', () => {
    const id = store().addTask(draft())
    const before = store().tasks[0].lastRunAt
    const runId = store().enqueueRun(id, 'manual')
    expect(runId).toBeTruthy()
    expect(store().claims).toEqual({})
    expect(store().tasks.find((task) => task.id === id)?.lastRunAt).toBe(before)
    expect(store().runs[0]).toMatchObject({ trigger: 'manual', status: 'running' })
  })

  it('一次性任务被手动跑过之后，到点仍会按计划再跑一次', () => {
    const at = Date.now() + 60_000
    const id = store().addTask(draft({ schedule: { kind: 'once', at } }))
    const manualRunId = store().enqueueRun(id, 'manual') as string
    // 手动跑失败：任务保持启用，且计划触发没被吃掉
    store().finishRun(manualRunId, 'failed', 'boom')
    expect(store().tasks.find((task) => task.id === id)?.lastRunAt).toBeLessThan(at)
    expect(store().claims).toEqual({})
    // 计划触发照常认领
    expect(store().enqueueRun(id, 'schedule', at)).toBeTruthy()
    expect(store().claims[claimKey(id, at)]).toMatchObject({
      taskId: id,
      scheduledAt: at,
      fingerprint: scheduleFingerprint({ kind: 'once', at }),
    })
    expect(store().tasks.find((task) => task.id === id)?.lastRunAt).toBe(at)
  })
})

describe('计划触发按「任务 ID + 计划触发时刻」幂等认领', () => {
  it('同一计划触发时刻只认领一次', () => {
    const id = store().addTask(draft())
    const at = Date.now()
    expect(store().enqueueRun(id, 'schedule', at)).toBeTruthy()
    // 同一时刻再来一次：认领失败，不入队
    expect(store().enqueueRun(id, 'schedule', at)).toBeNull()
    expect(store().queue).toHaveLength(1)
  })

  it('计划触发必须带计划触发时刻', () => {
    const id = store().addTask(draft())
    expect(store().enqueueRun(id, 'schedule')).toBeNull()
    expect(store().claims).toEqual({})
  })
})

describe('一次性任务的成败决定是否自动停用', () => {
  const onceDraft = () => draft({ schedule: { kind: 'once', at: Date.now() + 60_000 } })

  it('跑成功 → 自动停用，不会再触发', () => {
    const id = store().addTask(onceDraft())
    const runId = store().enqueueRun(id, 'manual') as string
    store().finishRun(runId, 'success', undefined, undefined, 'done')
    const task = store().tasks.find((item) => item.id === id)
    expect(task?.enabled).toBe(false)
    expect(task?.updatedAt).toBeGreaterThan(0)
  })

  it('失败或中断 → 保持启用，用户可以「立即运行」重试', () => {
    for (const status of ['failed', 'aborted'] as const) {
      const id = store().addTask(onceDraft())
      const runId = store().enqueueRun(id, 'manual') as string
      store().finishRun(runId, status, status === 'failed' ? 'boom' : undefined)
      expect(store().tasks.find((item) => item.id === id)?.enabled, status).toBe(true)
      // 重试仍然排得上
      expect(store().enqueueRun(id, 'manual'), status).toBeTruthy()
    }
  })

  it('周期任务跑成功不会被停用', () => {
    const id = store().addTask(draft())
    const runId = store().enqueueRun(id, 'manual') as string
    store().finishRun(runId, 'success')
    expect(store().tasks.find((item) => item.id === id)?.enabled).toBe(true)
  })
})

describe('停用 / 编辑 / 删除会作废旧认领', () => {
  const seedClaim = () => {
    const id = store().addTask(draft())
    store().enqueueRun(id, 'schedule', Date.now())
    store().finishRun(store().queue[0].runId, 'success')
    expect(Object.keys(store().claims)).toHaveLength(1)
    return id
  }

  it('setTaskEnabled 丢掉该任务的认领，其他任务保留', () => {
    const id = seedClaim()
    const other = store().addTask(draft({ name: '另一个' }))
    store().enqueueRun(other, 'schedule', Date.now())
    store().finishRun(store().queue[0].runId, 'success')
    store().setTaskEnabled(id, false)
    expect(Object.values(store().claims).some((claim) => claim.taskId === id)).toBe(false)
    expect(Object.values(store().claims).some((claim) => claim.taskId === other)).toBe(true)
  })

  it('updateTask 丢掉该任务的认领', () => {
    const id = seedClaim()
    store().updateTask(id, draft({ name: '改过的任务' }))
    expect(Object.values(store().claims).some((claim) => claim.taskId === id)).toBe(false)
  })

  it('removeTask 丢掉该任务的认领', () => {
    const id = seedClaim()
    store().removeTask(id)
    expect(Object.values(store().claims).some((claim) => claim.taskId === id)).toBe(false)
  })
})

describe('认领表随任务表持久化', () => {
  it('认领写进 persist 信封，水合时剪掉过期条目', async () => {
    const id = store().addTask(draft())
    store().enqueueRun(id, 'schedule', Date.now())
    await new Promise((resolve) => setTimeout(resolve, 0))
    const persisted = JSON.parse(kv.get('clerkbox-scheduled-tasks') ?? '{}') as {
      state?: { claims?: Record<string, { taskId: string }> }
    }
    expect(Object.values(persisted.state?.claims ?? {}).some((claim) => claim.taskId === id)).toBe(true)

    // 手工把认领改到保留期之外，再走一次 merge
    const stale = JSON.parse(kv.get('clerkbox-scheduled-tasks') as string) as Record<string, unknown>
    const state = stale.state as Record<string, unknown>
    const claims = state.claims as Record<string, { claimedAt: number }>
    for (const claim of Object.values(claims)) claim.claimedAt = Date.now() - 30 * 24 * 60 * 60 * 1000
    kv.set('clerkbox-scheduled-tasks', JSON.stringify(stale))

    const merged = useScheduledTasksStore.persist.getOptions().merge?.(
      stale as never,
      useScheduledTasksStore.getState(),
    ) as { claims?: Record<string, unknown> } | undefined
    expect(merged?.claims).toEqual({})
  })
})
