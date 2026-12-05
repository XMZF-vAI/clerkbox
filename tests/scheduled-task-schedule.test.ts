import { beforeAll, describe, expect, it } from 'vitest'

/**
 * 计划时间计算的回归与新增判别分支。
 *
 * 这里钉的是两条互不混淆的语义：
 *  - 日历模式（daily/weekdays/weekly/monthly）按本地日历算，跨夏令时仍落在同一个墙上时刻；
 *  - once / interval 按时间戳算，跨夏令时不会被墙上时钟带偏。
 *
 * TZ 在测试内显式切到 America/New_York，否则夏令时用例在无夏令时的机器上等于没测。
 */
process.env.TZ = 'America/New_York'

import {
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
  clampIntervalMs,
  formatInterval,
  isCalendarSchedule,
  isIntervalSchedule,
  isOnceSchedule,
  nextTriggerAt,
  previousTriggerAt,
  scheduleLabel,
  scheduleLabelText,
} from '../src/lib/scheduled-task'
import type { TaskSchedule } from '../src/types/scheduled-task'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/** 本地墙上时刻 → epoch ms（与被测代码同一套本地日历语义） */
const local = (year: number, month: number, day: number, hour: number, minute = 0): number =>
  new Date(year, month - 1, day, hour, minute, 0, 0).getTime()

beforeAll(() => {
  // 确认时区真的切过去了：否则下面的夏令时断言全部失效
  // getTimezoneOffset 返回「落后 UTC 的分钟数」，美东夏令时（UTC-4）即 240
  expect(new Date(local(2026, 3, 8, 12)).getTimezoneOffset()).toBe(240)
})

describe('once：绝对时间戳，只触发一次', () => {
  const at = Date.parse('2026-12-05T09:00:00.000Z')
  const schedule: TaskSchedule = { kind: 'once', at }

  it('时间推进：到点前只给 next，到点后只给 previous', () => {
    expect(previousTriggerAt(schedule, at - 1)).toBeNull()
    expect(nextTriggerAt(schedule, at - 1)).toBe(at)
    expect(previousTriggerAt(schedule, at)).toBe(at)
    expect(nextTriggerAt(schedule, at)).toBeNull()
    expect(previousTriggerAt(schedule, at + 1)).toBe(at)
    expect(nextTriggerAt(schedule, at + 1)).toBeNull()
    // 早已过期的一次性任务不再声称有下次运行
    expect(nextTriggerAt(schedule, at + 400 * DAY)).toBeNull()
  })

  it('时钟回拨到触发点之前：没有「应触发」时刻，不会重复触发', () => {
    expect(previousTriggerAt(schedule, at - 60_000)).toBeNull()
  })

  it('脏时间戳不参与计算', () => {
    expect(previousTriggerAt({ kind: 'once', at: Number.NaN }, at)).toBeNull()
    expect(nextTriggerAt({ kind: 'once', at: Number.NaN }, at)).toBeNull()
  })
})

describe('interval：纯时间戳差，不受夏令时影响', () => {
  const anchorAt = Date.parse('2026-01-01T00:00:00.000Z')
  const everyMs = 90 * 60_000
  const schedule: TaskSchedule = { kind: 'interval', everyMs, anchorAt }

  it('锚点之前不触发，下一次就是锚点', () => {
    expect(previousTriggerAt(schedule, anchorAt - 1)).toBeNull()
    expect(nextTriggerAt(schedule, anchorAt - 1)).toBe(anchorAt)
    expect(previousTriggerAt(schedule, anchorAt - 400 * DAY)).toBeNull()
  })

  it('时间推进：previous 落在最近一次已过的格点，next 落在下一个格点', () => {
    expect(previousTriggerAt(schedule, anchorAt)).toBe(anchorAt)
    expect(nextTriggerAt(schedule, anchorAt)).toBe(anchorAt + everyMs)
    expect(previousTriggerAt(schedule, anchorAt + everyMs - 1)).toBe(anchorAt)
    expect(nextTriggerAt(schedule, anchorAt + everyMs - 1)).toBe(anchorAt + everyMs)
    expect(previousTriggerAt(schedule, anchorAt + everyMs)).toBe(anchorAt + everyMs)
    expect(nextTriggerAt(schedule, anchorAt + everyMs)).toBe(anchorAt + 2 * everyMs)
    const far = anchorAt + 10.5 * everyMs
    expect(previousTriggerAt(schedule, far)).toBe(anchorAt + 10 * everyMs)
    expect(nextTriggerAt(schedule, far)).toBe(anchorAt + 11 * everyMs)
  })

  it('时钟回拨到锚点之前：previous 为空，不会把已消费的时刻再算一遍', () => {
    expect(previousTriggerAt(schedule, anchorAt - 1)).toBeNull()
    expect(nextTriggerAt(schedule, anchorAt - 1)).toBe(anchorAt)
  })

  it('跨夏令时：间隔按时间戳推进，墙上时刻随偏移变化（与日历模式相反）', () => {
    // 2026-03-07 12:00 EST（-05:00）；第二天进入夏令时（-04:00）
    const beforeDst = Date.parse('2026-03-07T17:00:00.000Z')
    const daily = { kind: 'interval', everyMs: DAY, anchorAt: beforeDst } as const
    expect(new Date(beforeDst).getHours()).toBe(12)
    const next = nextTriggerAt(daily, beforeDst + DAY - 1)
    expect(next).toBe(beforeDst + DAY)
    // 纯时间戳算术：24 小时后本地是 13:00，而不是 12:00
    expect(new Date(next as number).getHours()).toBe(13)
    // 对照：日历模式跨夏令时仍然落在 12:00
    const calendarNext = nextTriggerAt({ kind: 'daily', hour: 12, minute: 0 }, beforeDst + DAY - 1)
    expect(new Date(calendarNext as number).getHours()).toBe(12)
  })

  it('非法间隔不参与计算', () => {
    expect(previousTriggerAt({ kind: 'interval', everyMs: 0, anchorAt }, anchorAt + DAY)).toBeNull()
    expect(nextTriggerAt({ kind: 'interval', everyMs: -1, anchorAt }, anchorAt)).toBeNull()
    expect(previousTriggerAt({ kind: 'interval', everyMs, anchorAt: Number.NaN }, anchorAt + DAY)).toBeNull()
  })
})

describe('日历模式：既有语义不回归，跨夏令时落在同一墙上时刻', () => {
  it('daily：当天已过取当天，否则取前一天', () => {
    const schedule: TaskSchedule = { kind: 'daily', hour: 18, minute: 30 }
    expect(previousTriggerAt(schedule, local(2026, 5, 20, 19, 0))).toBe(local(2026, 5, 20, 18, 30))
    expect(previousTriggerAt(schedule, local(2026, 5, 20, 18, 0))).toBe(local(2026, 5, 19, 18, 30))
    expect(nextTriggerAt(schedule, local(2026, 5, 20, 18, 30))).toBe(local(2026, 5, 21, 18, 30))
    expect(nextTriggerAt(schedule, local(2026, 5, 20, 18, 31))).toBe(local(2026, 5, 21, 18, 30))
  })

  it('weekdays：只在周一到周五', () => {
    const schedule: TaskSchedule = { kind: 'weekdays', hour: 9, minute: 0 }
    // 2026-05-16 是周六 → 上一次落在周五 05-15
    expect(previousTriggerAt(schedule, local(2026, 5, 16, 12))).toBe(local(2026, 5, 15, 9))
    // 下一次跳过周末到周一 05-18
    expect(nextTriggerAt(schedule, local(2026, 5, 16, 12))).toBe(local(2026, 5, 18, 9))
  })

  it('weekly / monthly：按周几与几号', () => {
    const weekly: TaskSchedule = { kind: 'weekly', weekday: 3, hour: 10, minute: 0 }
    // 2026-05-20 是周三
    expect(previousTriggerAt(weekly, local(2026, 5, 20, 11))).toBe(local(2026, 5, 20, 10))
    expect(nextTriggerAt(weekly, local(2026, 5, 20, 11))).toBe(local(2026, 5, 27, 10))

    const monthly: TaskSchedule = { kind: 'monthly', monthDay: 15, hour: 9, minute: 5 }
    expect(previousTriggerAt(monthly, local(2026, 5, 20, 12))).toBe(local(2026, 5, 15, 9, 5))
    expect(nextTriggerAt(monthly, local(2026, 5, 20, 12))).toBe(local(2026, 6, 15, 9, 5))
  })

  it('夏令时切换日仍落在同一个墙上时刻', () => {
    const daily: TaskSchedule = { kind: 'daily', hour: 9, minute: 0 }
    // 2026-03-08 02:00 拨快到 03:00（美国东部）
    const springNext = nextTriggerAt(daily, local(2026, 3, 8, 8))
    expect(springNext).toBe(local(2026, 3, 8, 9))
    expect(new Date(springNext as number).getHours()).toBe(9)
    // 2026-11-01 02:00 拨回 01:00
    const fallNext = nextTriggerAt(daily, local(2026, 11, 1, 8))
    expect(fallNext).toBe(local(2026, 11, 1, 9))
    expect(new Date(fallNext as number).getHours()).toBe(9)
    // 切换前后的相邻两次触发间隔不是 24 小时（正是日历模式与 interval 的分界）
    const before = previousTriggerAt(daily, local(2026, 3, 8, 8))
    expect(before).toBe(local(2026, 3, 7, 9))
    expect((springNext as number) - (before as number)).toBe(DAY - HOUR)
  })

  it('旧行（只有 kind + hour + minute）仍按日历模式计算', () => {
    const legacy = { kind: 'daily', hour: 8, minute: 15 } as TaskSchedule
    expect(isCalendarSchedule(legacy)).toBe(true)
    expect(previousTriggerAt(legacy, local(2026, 5, 20, 9))).toBe(local(2026, 5, 20, 8, 15))
  })
})

describe('判别辅助与间隔边界', () => {
  it('三种计划的判别函数互斥', () => {
    const once: TaskSchedule = { kind: 'once', at: 1 }
    const interval: TaskSchedule = { kind: 'interval', everyMs: 60_000, anchorAt: 0 }
    const calendar: TaskSchedule = { kind: 'monthly', monthDay: 3, hour: 1, minute: 2 }
    expect(isOnceSchedule(once)).toBe(true)
    expect(isCalendarSchedule(once)).toBe(false)
    expect(isIntervalSchedule(interval)).toBe(true)
    expect(isCalendarSchedule(interval)).toBe(false)
    expect(isCalendarSchedule(calendar)).toBe(true)
    expect(isOnceSchedule(calendar)).toBe(false)
  })

  it('间隔上下限常量与收紧', () => {
    expect(MIN_INTERVAL_MS).toBe(60_000)
    expect(MAX_INTERVAL_MS).toBe(30 * DAY)
    expect(clampIntervalMs(1)).toBe(MIN_INTERVAL_MS)
    expect(clampIntervalMs(59_999)).toBe(MIN_INTERVAL_MS)
    expect(clampIntervalMs(60_000)).toBe(60_000)
    expect(clampIntervalMs(90 * 60_000)).toBe(90 * 60_000)
    expect(clampIntervalMs(31 * DAY)).toBe(MAX_INTERVAL_MS)
    expect(clampIntervalMs(0)).toBeNull()
    expect(clampIntervalMs(-1)).toBeNull()
    expect(clampIntervalMs(Number.NaN)).toBeNull()
    expect(clampIntervalMs(Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('间隔文案语言中立', () => {
    expect(formatInterval(90 * 60_000)).toBe('1h 30m')
    expect(formatInterval(30 * 60_000)).toBe('30m')
    expect(formatInterval(2 * DAY)).toBe('2d')
    expect(formatInterval(0)).toBe('0m')
    expect(formatInterval(MIN_INTERVAL_MS)).toBe('1m')
    expect(formatInterval(MAX_INTERVAL_MS)).toBe('30d')
  })
})

describe('计划摘要：新旧 kind 都只吐 i18n key + 语言中立参数', () => {
  const fakeT = (key: string, options?: Record<string, unknown>): string => `${key}::${JSON.stringify(options ?? {})}`

  it('once 与 interval 走各自的 key', () => {
    const at = local(2026, 12, 5, 9, 30)
    expect(scheduleLabel({ kind: 'once', at })).toEqual({
      key: 'scheduledTasks.schedule.once',
      params: { datetime: '2026-12-05 09:30' },
    })
    expect(scheduleLabel({ kind: 'interval', everyMs: 90 * 60_000, anchorAt: at })).toEqual({
      key: 'scheduledTasks.schedule.interval',
      params: { every: '1h 30m' },
    })
    expect(scheduleLabelText({ kind: 'interval', everyMs: 2 * DAY, anchorAt: at }, fakeT))
      .toBe('scheduledTasks.schedule.interval::{"every":"2d"}')
  })

  it('日历模式的 key 与参数不变（周几仍由 UI 层再翻一层）', () => {
    expect(scheduleLabel({ kind: 'daily', hour: 18, minute: 30 }))
      .toEqual({ key: 'scheduledTasks.schedule.daily', params: { time: '18:30' } })
    expect(scheduleLabel({ kind: 'monthly', monthDay: 3, hour: 9, minute: 5 }))
      .toEqual({ key: 'scheduledTasks.schedule.monthly', params: { day: 3, time: '09:05' } })
    expect(scheduleLabelText({ kind: 'weekly', weekday: 2, hour: 10, minute: 0 }, fakeT))
      .toContain('scheduledTasks.weekday.tuesday')
  })
})
