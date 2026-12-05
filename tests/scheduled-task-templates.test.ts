import { describe, expect, it } from 'vitest'

/**
 * 模板目录的完整性。
 *
 * 模板摊开就是一份可直接保存的草稿：名称、提示词、计划一项都不能缺，
 * 提示词必须自包含（到点跑的是没有任何上下文的全新会话），双语键必须齐。
 */
import { SCHEDULED_TASK_TEMPLATES, findTaskTemplate, instantiateTemplate } from '../src/lib/scheduled-task-templates'
import { MAX_INTERVAL_MS, MIN_INTERVAL_MS, nextTriggerAt } from '../src/lib/scheduled-task'
import en from '../src/i18n/locales/en'
import zh from '../src/i18n/locales/zh-CN'
import type { TaskSchedule } from '../src/types/scheduled-task'

const CALENDAR_KINDS = ['daily', 'weekdays', 'weekly', 'monthly']

function isValidSchedule(schedule: TaskSchedule): boolean {
  if (schedule.kind === 'once') return Number.isFinite(schedule.at)
  if (schedule.kind === 'interval') {
    return (
      Number.isFinite(schedule.everyMs) &&
      schedule.everyMs >= MIN_INTERVAL_MS &&
      schedule.everyMs <= MAX_INTERVAL_MS &&
      Number.isFinite(schedule.anchorAt)
    )
  }
  if (!CALENDAR_KINDS.includes(schedule.kind)) return false
  if (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23) return false
  if (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) return false
  if (schedule.kind === 'weekly') return Number.isInteger(schedule.weekday) && schedule.weekday! >= 0 && schedule.weekday! <= 6
  if (schedule.kind === 'monthly') return Number.isInteger(schedule.monthDay) && schedule.monthDay! >= 1 && schedule.monthDay! <= 28
  return true
}

const lookup = (locale: unknown, key: string): unknown =>
  key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale)

describe('模板目录', () => {
  it('有 5~6 个可用模板，且 id 不重复', () => {
    expect(SCHEDULED_TASK_TEMPLATES.length).toBeGreaterThanOrEqual(5)
    expect(SCHEDULED_TASK_TEMPLATES.length).toBeLessThanOrEqual(6)
    const ids = SCHEDULED_TASK_TEMPLATES.map((template) => template.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(findTaskTemplate(id)?.id).toBe(id)
    expect(findTaskTemplate('nope')).toBeUndefined()
  })

  it('每个模板的草稿都是完整的：名称、提示词、合法计划', () => {
    for (const template of SCHEDULED_TASK_TEMPLATES) {
      expect(template.draft.name.trim().length, `${template.id}.name`).toBeGreaterThan(0)
      expect(template.draft.prompt.trim().length, `${template.id}.prompt`).toBeGreaterThan(20)
      expect(isValidSchedule(template.draft.schedule), `${template.id}.schedule`).toBe(true)
      expect(template.draft.enabled, template.id).toBe(true)
    }
  })

  it('提示词自包含：不依赖「刚才/上面」这类本会话上下文', () => {
    for (const template of SCHEDULED_TASK_TEMPLATES) {
      expect(template.draft.prompt, template.id).not.toMatch(/刚才|上面那|as we discussed|earlier in this chat/i)
    }
  })

  it('模板名与说明在中英双语都有落位', () => {
    for (const template of SCHEDULED_TASK_TEMPLATES) {
      for (const key of [template.nameKey, template.descriptionKey]) {
        const zhValue = lookup(zh, key)
        const enValue = lookup(en, key)
        expect(typeof zhValue, `zh ${key}`).toBe('string')
        expect(String(zhValue).trim().length, `zh ${key}`).toBeGreaterThan(0)
        expect(typeof enValue, `en ${key}`).toBe('string')
        expect(String(enValue).trim().length, `en ${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('模板覆盖日历、一次性与固定间隔三种计划', () => {
    const kinds = new Set(SCHEDULED_TASK_TEMPLATES.map((template) => template.draft.schedule.kind))
    expect(kinds.has('once')).toBe(true)
    expect(kinds.has('interval')).toBe(true)
    expect([...kinds].some((kind) => CALENDAR_KINDS.includes(kind))).toBe(true)
  })
})

describe('instantiateTemplate', () => {
  const t = (key: string): string => `T(${key})`

  it('名称走当前语言，其余字段原样复制', () => {
    const template = SCHEDULED_TASK_TEMPLATES[0]
    const draft = instantiateTemplate(template, t, 1_000)
    expect(draft.name).toBe(`T(${template.nameKey})`)
    expect(draft.prompt).toBe(template.draft.prompt)
    expect(draft.schedule).toEqual(template.draft.schedule)
    expect(draft.enabled).toBe(true)
  })

  it('一次性模板按套用时刻重算触发点，写死的旧时间戳不会一落地就过期', () => {
    const template = SCHEDULED_TASK_TEMPLATES.find((item) => item.onceOffsetMs !== undefined)
    expect(template).toBeDefined()
    if (!template || template.onceOffsetMs === undefined) return
    const offset = template.onceOffsetMs
    const now = Date.UTC(2030, 0, 1)
    const draft = instantiateTemplate(template, t, now)
    expect(draft.schedule).toEqual({ kind: 'once', at: now + offset })
    expect(nextTriggerAt(draft.schedule, now)).toBe(now + offset)
    // 模板自带的时间戳已经过去 → 必须被重算掉
    expect(nextTriggerAt(template.draft.schedule, now)).toBeNull()
  })

  it('固定间隔模板保持间隔与锚点不变', () => {
    const template = SCHEDULED_TASK_TEMPLATES.find((item) => item.draft.schedule.kind === 'interval')
    expect(template).toBeDefined()
    if (!template) return
    const draft = instantiateTemplate(template, t, 1_000)
    expect(draft.schedule).toEqual(template.draft.schedule)
  })
})
