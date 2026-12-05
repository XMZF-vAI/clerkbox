import { describe, expect, it } from 'vitest'

/**
 * 认领表的幂等性与到点裁决。
 *
 * 幂等键取「任务 ID + 计划触发时刻」而不是实际启动时刻：桌面窗口与 WebUI
 * 各自跑同一个心跳，算出的应触发时刻完全一致，所以只有一方能抢到同一个键。
 */
import {
  CLAIM_RETENTION_MS,
  MAX_CLAIMS,
  claimKey,
  claimScheduledRun,
  decideDueTask,
  invalidateTaskClaims,
  pruneClaims,
  scheduleFingerprint,
  type TaskClaimTable,
} from '../src/lib/scheduled-task-claim'
import { TRIGGER_TOLERANCE_MS } from '../src/lib/scheduled-task'
import type { TaskSchedule } from '../src/types/scheduled-task'

const DAILY: TaskSchedule = { kind: 'daily', hour: 9, minute: 0 }
const ONCE: TaskSchedule = { kind: 'once', at: Date.UTC(2026, 11, 5, 9, 0, 0) }
const INTERVAL: TaskSchedule = { kind: 'interval', everyMs: 2 * 60 * 60 * 1000, anchorAt: Date.UTC(2026, 0, 1) }

/** 日历模式按本地日历算，所以基准时刻也取本地墙上 09:00 */
const at = new Date(2026, 4, 20, 9, 0, 0, 0).getTime()

const candidate = (over: Partial<{ id: string; enabled: boolean; prompt: string; schedule: TaskSchedule; lastRunAt: number }> = {}) => ({
  id: 'task-1',
  enabled: true,
  prompt: 'do the thing',
  schedule: DAILY,
  ...over,
})

describe('claimKey / scheduleFingerprint', () => {
  it('幂等键由任务 id 与计划触发时刻组成，与实际启动时刻无关', () => {
    expect(claimKey('task-1', at)).toBe(`task-1@${at}`)
    expect(claimKey('task-1', at)).not.toBe(claimKey('task-1', at + 1))
    expect(claimKey('task-1', at)).not.toBe(claimKey('task-2', at))
  })

  it('指纹随计划变化，计划不变则稳定', () => {
    expect(scheduleFingerprint(DAILY)).toBe(scheduleFingerprint({ kind: 'daily', hour: 9, minute: 0 }))
    expect(scheduleFingerprint(DAILY)).not.toBe(scheduleFingerprint({ kind: 'daily', hour: 9, minute: 1 }))
    expect(scheduleFingerprint({ kind: 'weekly', weekday: 1, hour: 9, minute: 0 }))
      .not.toBe(scheduleFingerprint({ kind: 'weekly', weekday: 2, hour: 9, minute: 0 }))
    expect(scheduleFingerprint({ kind: 'monthly', monthDay: 1, hour: 9, minute: 0 }))
      .not.toBe(scheduleFingerprint({ kind: 'monthly', monthDay: 2, hour: 9, minute: 0 }))
    expect(scheduleFingerprint(ONCE)).not.toBe(scheduleFingerprint({ kind: 'once', at: ONCE.kind === 'once' ? ONCE.at + 1 : 0 }))
    expect(scheduleFingerprint(INTERVAL))
      .not.toBe(scheduleFingerprint({ kind: 'interval', everyMs: 3 * 60 * 60 * 1000, anchorAt: Date.UTC(2026, 0, 1) }))
    // once / interval 的指纹里带的是时间戳本身
    expect(scheduleFingerprint(ONCE)).toContain(String(ONCE.kind === 'once' ? ONCE.at : 0))
  })
})

describe('claimScheduledRun：同一键只认领一次', () => {
  const input = { taskId: 'task-1', scheduledAt: at, owner: 'desktop', fingerprint: scheduleFingerprint(DAILY), now: 1_000 }

  it('首次认领成功并写入条目', () => {
    const result = claimScheduledRun({}, input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.claims[claimKey('task-1', at)]).toEqual({
      taskId: 'task-1',
      scheduledAt: at,
      owner: 'desktop',
      fingerprint: scheduleFingerprint(DAILY),
      claimedAt: 1_000,
    })
  })

  it('同任务同触发时刻再次认领失败（同一 owner 也不重入）', () => {
    const first = claimScheduledRun({}, input)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const again = claimScheduledRun(first.claims, { ...input, now: 2_000 })
    expect(again).toEqual({ ok: false, reason: 'already-claimed' })
    expect(first.claims[claimKey('task-1', at)].claimedAt).toBe(1_000)
  })

  it('两个 owner 抢同一个键：只有一个赢', () => {
    const desktop = claimScheduledRun({}, { ...input, owner: 'desktop' })
    expect(desktop.ok).toBe(true)
    if (!desktop.ok) return
    const webui = claimScheduledRun(desktop.claims, { ...input, owner: 'webui' })
    expect(webui.ok).toBe(false)
    // 反过来也一样：谁先写谁赢，后到的一方拿不到
    const webuiFirst = claimScheduledRun({}, { ...input, owner: 'webui' })
    expect(webuiFirst.ok).toBe(true)
    if (!webuiFirst.ok) return
    expect(claimScheduledRun(webuiFirst.claims, { ...input, owner: 'desktop' }).ok).toBe(false)
  })

  it('不同触发时刻互不干扰（同一任务的下一次触发照常认领）', () => {
    const first = claimScheduledRun({}, input)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const next = claimScheduledRun(first.claims, { ...input, scheduledAt: at + 86_400_000 })
    expect(next.ok).toBe(true)
  })

  it('指纹不同（计划改过）的旧认领视为不存在，可以覆盖', () => {
    const first = claimScheduledRun({}, input)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const edited = claimScheduledRun(first.claims, { ...input, fingerprint: scheduleFingerprint({ kind: 'daily', hour: 10, minute: 0 }) })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    expect(edited.claims[claimKey('task-1', at)].fingerprint).toBe(scheduleFingerprint({ kind: 'daily', hour: 10, minute: 0 }))
  })
})

describe('invalidateTaskClaims / pruneClaims', () => {
  it('停用/编辑/删除会丢掉该任务的全部认领，其他任务不动', () => {
    const claims: TaskClaimTable = {
      [claimKey('task-1', at)]: { taskId: 'task-1', scheduledAt: at, owner: 'o', fingerprint: 'f', claimedAt: 1 },
      [claimKey('task-1', at + 1)]: { taskId: 'task-1', scheduledAt: at + 1, owner: 'o', fingerprint: 'f', claimedAt: 2 },
      [claimKey('task-2', at)]: { taskId: 'task-2', scheduledAt: at, owner: 'o', fingerprint: 'f', claimedAt: 3 },
    }
    const next = invalidateTaskClaims(claims, 'task-1')
    expect(Object.keys(next).sort()).toEqual([claimKey('task-2', at)])
    // 无事可做时返回同一引用（避免每次心跳触发一次持久化写）
    expect(invalidateTaskClaims(next, 'task-1')).toBe(next)
  })

  it('超出保留期的认领被丢弃，仍在保留期的原样保留', () => {
    const now = 10 * CLAIM_RETENTION_MS
    const claims: TaskClaimTable = {
      old: { taskId: 'task-1', scheduledAt: at, owner: 'o', fingerprint: 'f', claimedAt: now - CLAIM_RETENTION_MS - 1 },
      fresh: { taskId: 'task-2', scheduledAt: at, owner: 'o', fingerprint: 'f', claimedAt: now - 1_000 },
    }
    const pruned = pruneClaims(claims, now)
    expect(Object.keys(pruned)).toEqual(['fresh'])
    // 没有可清理项时返回原引用
    expect(pruneClaims(pruned, now)).toBe(pruned)
  })

  it('条数超上限时保留最新的 MAX_CLAIMS 条', () => {
    const now = 1_000_000
    const claims: TaskClaimTable = Object.fromEntries(
      Array.from({ length: MAX_CLAIMS + 20 }, (_, index) => [
        `k-${index}`,
        { taskId: `task-${index}`, scheduledAt: at, owner: 'o', fingerprint: 'f', claimedAt: now - index },
      ]),
    )
    const pruned = pruneClaims(claims, now)
    expect(Object.keys(pruned)).toHaveLength(MAX_CLAIMS)
    expect(pruned['k-0']).toBeDefined()
    expect(pruned[`k-${MAX_CLAIMS + 19}`]).toBeUndefined()
  })

  it('脏条目（缺 claimedAt）被丢弃而不是把整表打死', () => {
    const pruned = pruneClaims({ broken: { taskId: 't', scheduledAt: at, owner: 'o', fingerprint: 'f' } } as unknown as TaskClaimTable, 1_000)
    expect(pruned).toEqual({})
  })
})

describe('decideDueTask：单拍裁决表', () => {
  const now = at + 60_000
  const base = { now, claims: {} as TaskClaimTable, toleranceMs: TRIGGER_TOLERANCE_MS }

  it('停用或提示词为空 → skip', () => {
    expect(decideDueTask({ ...base, task: candidate({ enabled: false }) })).toMatchObject({ action: 'skip', reason: 'disabled' })
    expect(decideDueTask({ ...base, task: candidate({ prompt: '   ' }) })).toMatchObject({ action: 'skip', reason: 'empty-prompt' })
  })

  it('没有应触发时刻 → skip（一次性任务还没到点）', () => {
    const decision = decideDueTask({ ...base, task: candidate({ schedule: { kind: 'once', at: now + 3_600_000 } }) })
    expect(decision).toMatchObject({ action: 'skip', reason: 'no-due-trigger' })
  })

  it('水位线已盖过应触发时刻 → skip（时钟回拨也不会重复触发）', () => {
    expect(decideDueTask({ ...base, task: candidate({ lastRunAt: at }) }))
      .toMatchObject({ action: 'skip', reason: 'already-triggered' })
    expect(decideDueTask({ ...base, task: candidate({ lastRunAt: at + 1 }) }))
      .toMatchObject({ action: 'skip', reason: 'already-triggered' })
  })

  it('超出容差窗口 → 只抬水位线，不补跑', () => {
    const late = at + TRIGGER_TOLERANCE_MS + 1
    const decision = decideDueTask({ ...base, now: late, task: candidate() })
    expect(decision).toMatchObject({ action: 'watermark', scheduledAt: at })
    // 睡眠/重启后的长空档同理：一次性任务也只抬水位线
    const onceAt = ONCE.kind === 'once' ? ONCE.at : 0
    const onceDecision = decideDueTask({
      ...base,
      now: onceAt + TRIGGER_TOLERANCE_MS + 1,
      task: candidate({ schedule: ONCE }),
    })
    expect(onceDecision).toMatchObject({ action: 'watermark', scheduledAt: onceAt })
  })

  it('该键已被认领 → skip（另一端已经抢到）', () => {
    const claims: TaskClaimTable = {
      [claimKey('task-1', at)]: { taskId: 'task-1', scheduledAt: at, owner: 'webui', fingerprint: scheduleFingerprint(DAILY), claimedAt: now },
    }
    expect(decideDueTask({ ...base, claims, task: candidate() }))
      .toMatchObject({ action: 'skip', reason: 'already-claimed', scheduledAt: at })
  })

  it('认领指纹已过期（计划改过）→ 视为没认领，照常 run', () => {
    const claims: TaskClaimTable = {
      [claimKey('task-1', at)]: { taskId: 'task-1', scheduledAt: at, owner: 'webui', fingerprint: scheduleFingerprint({ kind: 'daily', hour: 8, minute: 0 }), claimedAt: now },
    }
    expect(decideDueTask({ ...base, claims, task: candidate() }))
      .toMatchObject({ action: 'run', scheduledAt: at })
  })

  it('其余情况 → run，并回吐计划触发时刻（认领键用它，不是启动时刻）', () => {
    expect(decideDueTask({ ...base, task: candidate() })).toMatchObject({ action: 'run', scheduledAt: at })
    // 容差窗口的边界：刚好落在窗口内照跑
    expect(decideDueTask({ ...base, now: at + TRIGGER_TOLERANCE_MS, task: candidate() }))
      .toMatchObject({ action: 'run', scheduledAt: at })
  })

  it('一次性任务到点 → run；跑过之后水位线盖住，不再 run', () => {
    const onceAt = ONCE.kind === 'once' ? ONCE.at : 0
    expect(decideDueTask({ ...base, now: onceAt + 1_000, task: candidate({ schedule: ONCE }) }))
      .toMatchObject({ action: 'run', scheduledAt: onceAt })
    expect(decideDueTask({ ...base, now: onceAt + 1_000, task: candidate({ schedule: ONCE, lastRunAt: onceAt }) }))
      .toMatchObject({ action: 'skip', reason: 'already-triggered' })
  })

  it('间隔任务按格点裁决：只跑最近一次', () => {
    const anchor = INTERVAL.kind === 'interval' ? INTERVAL.anchorAt : 0
    const every = INTERVAL.kind === 'interval' ? INTERVAL.everyMs : 0
    const gridNow = anchor + every * 5 + 1_000
    const decision = decideDueTask({ ...base, now: gridNow, task: candidate({ schedule: INTERVAL }) })
    expect(decision).toMatchObject({ action: 'run', scheduledAt: anchor + every * 5 })
    // 睡过去 10 个格点 → 只抬水位线到最近一次，不补跑
    const slept = decideDueTask({
      ...base,
      now: anchor + every * 15 + TRIGGER_TOLERANCE_MS + 1,
      task: candidate({ schedule: INTERVAL }),
    })
    expect(slept).toMatchObject({ action: 'watermark', scheduledAt: anchor + every * 15 })
  })
})
