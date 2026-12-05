import { MAX_INTERVAL_MS, MIN_INTERVAL_MS } from './scheduled-task'

/**
 * 计划编辑表单的纯函数：datetime-local 取值与间隔换算。
 * 单独成文件是为了能在 node 环境下直接单测（组件本身不参与测试）。
 */

export type IntervalUnit = 'minutes' | 'hours' | 'days'

export const INTERVAL_UNIT_MS: Record<IntervalUnit, number> = {
  minutes: 60_000,
  hours: 60 * 60_000,
  days: 24 * 60 * 60_000,
}

export const INTERVAL_UNITS: readonly IntervalUnit[] = ['minutes', 'hours', 'days']

const pad = (value: number): string => String(value).padStart(2, '0')

/** epoch ms → `<input type="datetime-local">` 的本地取值 */
export function toDateTimeLocalValue(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * `<input type="datetime-local">` 取值 → epoch ms。
 * 逐字段回读校验：2026-02-31 这类「格式对但日期不存在」的输入必须判为非法。
 */
export function parseDateTimeLocalValue(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) return null
  const [, year, month, day, hour, minute, second] = match
  const at = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second ?? 0),
    0,
  ).getTime()
  if (!Number.isFinite(at)) return null
  const roundTrip = new Date(at)
  if (
    roundTrip.getFullYear() !== Number(year) ||
    roundTrip.getMonth() !== Number(month) - 1 ||
    roundTrip.getDate() !== Number(day) ||
    roundTrip.getHours() !== Number(hour) ||
    roundTrip.getMinutes() !== Number(minute)
  ) {
    return null
  }
  return at
}

/** 数量 + 单位 → 间隔毫秒；数量非法或落在 [MIN_INTERVAL_MS, MAX_INTERVAL_MS] 之外返回 null */
export function intervalMsFromForm(amount: string, unit: IntervalUnit): number | null {
  const numeric = typeof amount === 'number' ? amount : Number(amount.trim())
  if (!Number.isFinite(numeric) || numeric <= 0) return null
  const ms = Math.round(numeric * INTERVAL_UNIT_MS[unit])
  if (ms < MIN_INTERVAL_MS || ms > MAX_INTERVAL_MS) return null
  return ms
}

/** 现有间隔计划拆回「数量 + 单位」，尽量落在最大的整单位上 */
export function formFromIntervalMs(everyMs: number): { amount: string; unit: IntervalUnit } {
  if (everyMs % INTERVAL_UNIT_MS.days === 0) return { amount: String(everyMs / INTERVAL_UNIT_MS.days), unit: 'days' }
  if (everyMs % INTERVAL_UNIT_MS.hours === 0) return { amount: String(everyMs / INTERVAL_UNIT_MS.hours), unit: 'hours' }
  return { amount: String(Math.round(everyMs / INTERVAL_UNIT_MS.minutes)), unit: 'minutes' }
}
