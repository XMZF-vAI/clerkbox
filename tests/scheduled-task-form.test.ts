import { describe, expect, it } from 'vitest'

/**
 * 计划编辑表单的取值换算。
 *
 * 重点是 datetime-local 的回读校验：浏览器会给「2026-02-31T09:00」这种
 * 格式正确但日期不存在的值，保存前必须判为非法而不是悄悄滚到 3 月 3 日。
 */
import {
  formFromIntervalMs,
  intervalMsFromForm,
  parseDateTimeLocalValue,
  toDateTimeLocalValue,
} from '../src/lib/scheduled-task-form'
import { MAX_INTERVAL_MS, MIN_INTERVAL_MS } from '../src/lib/scheduled-task'

describe('datetime-local 取值', () => {
  it('epoch ms ↔ 本地取值可往返', () => {
    const at = new Date(2026, 11, 5, 9, 30, 0, 0).getTime()
    expect(toDateTimeLocalValue(at)).toBe('2026-12-05T09:30')
    expect(parseDateTimeLocalValue('2026-12-05T09:30')).toBe(at)
  })

  it('格式对但日期不存在 → 非法', () => {
    expect(parseDateTimeLocalValue('2026-02-31T09:00')).toBeNull()
    expect(parseDateTimeLocalValue('2026-13-01T09:00')).toBeNull()
    expect(parseDateTimeLocalValue('2026-04-31T09:00')).toBeNull()
  })

  it('空值、乱码与不完整取值 → 非法', () => {
    expect(parseDateTimeLocalValue('')).toBeNull()
    expect(parseDateTimeLocalValue('   ')).toBeNull()
    expect(parseDateTimeLocalValue('2026-12-05')).toBeNull()
    expect(parseDateTimeLocalValue('2026-12-05 09:00')).toBeNull()
    expect(parseDateTimeLocalValue('tomorrow')).toBeNull()
  })

  it('带秒的取值也接受', () => {
    expect(parseDateTimeLocalValue('2026-12-05T09:30:15')).toBe(new Date(2026, 11, 5, 9, 30, 15).getTime())
  })
})

describe('间隔表单', () => {
  it('数量 + 单位 → 毫秒', () => {
    expect(intervalMsFromForm('90', 'minutes')).toBe(90 * 60_000)
    expect(intervalMsFromForm('2', 'hours')).toBe(2 * 60 * 60_000)
    expect(intervalMsFromForm('3', 'days')).toBe(3 * 24 * 60 * 60_000)
  })

  it('越界与脏数量 → null（保存按钮据此禁用）', () => {
    expect(intervalMsFromForm('0', 'minutes')).toBeNull()
    expect(intervalMsFromForm('-1', 'hours')).toBeNull()
    expect(intervalMsFromForm('abc', 'days')).toBeNull()
    expect(intervalMsFromForm('', 'minutes')).toBeNull()
    expect(intervalMsFromForm('0.5', 'minutes')).toBeNull() // 低于下限
    expect(intervalMsFromForm('31', 'days')).toBeNull() // 高于上限
  })

  it('上下限边界可接受', () => {
    expect(intervalMsFromForm('1', 'minutes')).toBe(MIN_INTERVAL_MS)
    expect(intervalMsFromForm('30', 'days')).toBe(MAX_INTERVAL_MS)
  })

  it('已有间隔拆回表单时尽量落在最大的整单位上', () => {
    expect(formFromIntervalMs(2 * 24 * 60 * 60_000)).toEqual({ amount: '2', unit: 'days' })
    expect(formFromIntervalMs(90 * 60_000)).toEqual({ amount: '90', unit: 'minutes' })
    expect(formFromIntervalMs(2 * 60 * 60_000)).toEqual({ amount: '2', unit: 'hours' })
  })
})
