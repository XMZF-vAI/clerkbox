import type { ScheduledTaskDraft, TaskSchedule } from '../types/scheduled-task'

/**
 * 现成的定时任务模板。
 *
 * 模板只负责把表单填满：名称、提示词、计划都可编辑，保存前用户想改什么都行。
 * 提示词必须自包含——到点跑的是一个没有任何上下文的全新会话。
 * 提示词与模板名里的默认文本一律用英文（语言中立，模型照做即可），
 * 界面上展示的名称与说明走 i18n。
 */

export interface ScheduledTaskTemplate {
  id: string
  nameKey: string
  descriptionKey: string
  draft: ScheduledTaskDraft
  /**
   * 一次性模板的触发时刻按「套用时刻 + 该偏移」重算：
   * 写死的时间戳一落地就过期，模板就废了。
   */
  onceOffsetMs?: number
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** 「现在就看看这个仓库」：套用后 15 分钟跑一次 */
const REVIEW_REPO_OFFSET_MS = 15 * MINUTE_MS

export const SCHEDULED_TASK_TEMPLATES: readonly ScheduledTaskTemplate[] = [
  {
    id: 'dailyStandup',
    nameKey: 'scheduledTasks.templates.dailyStandup.name',
    descriptionKey: 'scheduledTasks.templates.dailyStandup.description',
    draft: {
      name: 'Daily commit digest',
      prompt:
        'Read the git history of this repository and summarize the commits from the last 24 hours. ' +
        'Group them by theme, list the most important changes first, and call out anything that looks risky or unfinished. ' +
        'Finish with at most five bullet points a teammate could read in under a minute. ' +
        'If there were no commits, say so in one line.',
      schedule: { kind: 'daily', hour: 9, minute: 0 },
      model: null,
      enabled: true,
    },
  },
  {
    id: 'weeklyAudit',
    nameKey: 'scheduledTasks.templates.weeklyAudit.name',
    descriptionKey: 'scheduledTasks.templates.weeklyAudit.description',
    draft: {
      name: 'Weekly dependency and security audit',
      prompt:
        'Audit the dependencies of this repository. Read the manifest and lock files, then report: ' +
        '(1) packages that are outdated by a major version, ' +
        '(2) known security advisories that apply to the pinned versions, ' +
        '(3) packages that appear unused. ' +
        'For each finding give the package name, the current version, and a one-line recommendation. ' +
        'Do not modify any files; this run only produces a report.',
      schedule: { kind: 'weekly', weekday: 1, hour: 10, minute: 0 },
      model: null,
      enabled: true,
    },
  },
  {
    id: 'nightlyTests',
    nameKey: 'scheduledTasks.templates.nightlyTests.name',
    descriptionKey: 'scheduledTasks.templates.nightlyTests.description',
    draft: {
      name: 'Nightly test run',
      prompt:
        'Run the test suite of this repository using the project\'s own test command (read package.json or the equivalent manifest to find it). ' +
        'Report the final pass/fail counts, then list every failing test with its file, name and the shortest excerpt of the failure output. ' +
        'If the suite could not be started at all, explain exactly why. Do not edit any source files.',
      schedule: { kind: 'daily', hour: 2, minute: 0 },
      model: null,
      enabled: true,
    },
  },
  {
    id: 'monthlyChangelog',
    nameKey: 'scheduledTasks.templates.monthlyChangelog.name',
    descriptionKey: 'scheduledTasks.templates.monthlyChangelog.description',
    draft: {
      name: 'Monthly changelog draft',
      prompt:
        'Draft a changelog entry for this repository covering the last 30 days of commits. ' +
        'Use the sections Added / Changed / Fixed / Removed, one bullet per user-visible change, written for someone who does not read the code. ' +
        'Skip pure refactors, dependency bumps and formatting-only commits. ' +
        'Return the markdown in your final message; do not write any files.',
      schedule: { kind: 'monthly', monthDay: 1, hour: 9, minute: 0 },
      model: null,
      enabled: true,
    },
  },
  {
    id: 'reviewRepoNow',
    nameKey: 'scheduledTasks.templates.reviewRepoNow.name',
    descriptionKey: 'scheduledTasks.templates.reviewRepoNow.description',
    draft: {
      name: 'Review this repository now',
      prompt:
        'Review the current state of this repository. Read the README and the main entry points, then report: ' +
        '(1) what the project does in three sentences, ' +
        '(2) the three most important problems you can see in the code or the documentation, ' +
        '(3) the single change you would make first and why. ' +
        'Do not modify any files; this run only produces a review.',
      schedule: { kind: 'once', at: Date.now() + REVIEW_REPO_OFFSET_MS },
      model: null,
      enabled: true,
    },
    onceOffsetMs: REVIEW_REPO_OFFSET_MS,
  },
  {
    id: 'buildHealth',
    nameKey: 'scheduledTasks.templates.buildHealth.name',
    descriptionKey: 'scheduledTasks.templates.buildHealth.description',
    draft: {
      name: 'Build health check',
      prompt:
        'Check whether this repository still builds. Find the project\'s build command in its manifest, run it, and report the outcome. ' +
        'On success say so in one line. On failure list the first three errors with file, line and message. ' +
        'Do not modify any files.',
      schedule: { kind: 'interval', everyMs: 2 * HOUR_MS, anchorAt: Date.now() },
      model: null,
      enabled: true,
    },
  },
]

export function findTaskTemplate(id: string): ScheduledTaskTemplate | undefined {
  return SCHEDULED_TASK_TEMPLATES.find((template) => template.id === id)
}

/**
 * 把模板摊成一份可编辑的草稿：名称走当前语言，
 * 一次性模板按当前时刻重算触发点，其余原样复制。
 */
export function instantiateTemplate(
  template: ScheduledTaskTemplate,
  t: (key: string) => string,
  now = Date.now(),
): ScheduledTaskDraft {
  const schedule: TaskSchedule =
    template.draft.schedule.kind === 'once' && template.onceOffsetMs !== undefined
      ? { kind: 'once', at: now + template.onceOffsetMs }
      : template.draft.schedule
  return {
    ...template.draft,
    name: t(template.nameKey),
    schedule,
  }
}

export { MINUTE_MS, HOUR_MS, DAY_MS }
