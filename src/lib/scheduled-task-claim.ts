import { previousTriggerAt } from './scheduled-task'
import type { TaskSchedule } from '../types/scheduled-task'

/**
 * 到点触发的认领表（跨端去重）。
 *
 * 桌面窗口与 WebUI 各自跑同一个渲染层心跳，两边算出的「应触发时刻」完全一致，
 * 所以幂等键取「任务 ID + 计划触发时间」而不是「实际启动时间」——两端的键必然相同，
 * 只有一个能抢到。认领随任务表一起持久化，另一端下一拍就能看到。
 */

export interface TaskClaim {
  taskId: string
  /** 计划触发时刻（不是实际启动时刻） */
  scheduledAt: number
  /** 认领方：调度器实例 id */
  owner: string
  /** 认领时的计划指纹：计划改了，旧认领自动失效 */
  fingerprint: string
  claimedAt: number
}

export type TaskClaimTable = Record<string, TaskClaim>

/** 认领保留期：只需盖过一次完整的补跑/重启窗口 */
export const CLAIM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** 认领条数硬上限：超出的按认领时间保留最新的 */
export const MAX_CLAIMS = 500

export interface ClaimInput {
  taskId: string
  scheduledAt: number
  owner: string
  fingerprint: string
  now: number
}

/** 幂等键：任务 id + 计划触发时刻 */
export function claimKey(taskId: string, scheduledAt: number): string {
  return `${taskId}@${scheduledAt}`
}

/** 计划指纹：计划任何一项变了指纹就变，旧认领随之作废 */
export function scheduleFingerprint(schedule: TaskSchedule): string {
  switch (schedule.kind) {
    case 'once':
      return `once:${schedule.at}`
    case 'interval':
      return `interval:${schedule.everyMs}:${schedule.anchorAt}`
    case 'weekly':
      return `weekly:${schedule.weekday ?? 1}:${schedule.hour}:${schedule.minute}`
    case 'monthly':
      return `monthly:${schedule.monthDay ?? 1}:${schedule.hour}:${schedule.minute}`
    case 'weekdays':
      return `weekdays:${schedule.hour}:${schedule.minute}`
    case 'daily':
    default:
      return `daily:${schedule.hour}:${schedule.minute}`
  }
}

/**
 * 认领一次计划触发。键上已有指纹一致的认领（任何 owner）即失败：
 * 指纹不一致说明计划改过，那条认领是脏数据，可以直接覆盖。
 */
export function claimScheduledRun(
  claims: TaskClaimTable,
  input: ClaimInput,
): { ok: true; claims: TaskClaimTable } | { ok: false; reason: 'already-claimed' } {
  const key = claimKey(input.taskId, input.scheduledAt)
  const existing = claims?.[key]
  if (existing && existing.fingerprint === input.fingerprint) return { ok: false, reason: 'already-claimed' }
  return {
    ok: true,
    claims: {
      ...claims,
      [key]: {
        taskId: input.taskId,
        scheduledAt: input.scheduledAt,
        owner: input.owner,
        fingerprint: input.fingerprint,
        claimedAt: input.now,
      },
    },
  }
}

/** 丢弃某任务的全部认领（停用 / 改计划 / 删除时调用：旧触发必须作废） */
export function invalidateTaskClaims(claims: TaskClaimTable, taskId: string): TaskClaimTable {
  const source = claims ?? {}
  let changed = false
  const next: TaskClaimTable = {}
  for (const [key, claim] of Object.entries(source)) {
    if (claim?.taskId === taskId) {
      changed = true
      continue
    }
    next[key] = claim
  }
  return changed ? next : source
}

/** 过期与超量清理；没有可清理项时返回原引用（避免每次心跳都触发一次持久化写） */
export function pruneClaims(claims: TaskClaimTable, now: number): TaskClaimTable {
  const source = claims ?? {}
  let dropped = false
  const kept: Array<[string, TaskClaim]> = []
  for (const [key, claim] of Object.entries(source)) {
    if (!claim || typeof claim.claimedAt !== 'number' || !Number.isFinite(claim.claimedAt)) {
      dropped = true
      continue
    }
    if (now - claim.claimedAt > CLAIM_RETENTION_MS) {
      dropped = true
      continue
    }
    kept.push([key, claim])
  }
  if (kept.length > MAX_CLAIMS) {
    kept.sort((a, b) => b[1].claimedAt - a[1].claimedAt)
    kept.length = MAX_CLAIMS
    dropped = true
  }
  return dropped ? Object.fromEntries(kept) : source
}

export interface DueTaskCandidate {
  id: string
  enabled: boolean
  prompt: string
  schedule: TaskSchedule
  lastRunAt?: number
}

export interface DecideDueTaskInput {
  task: DueTaskCandidate
  now: number
  claims: TaskClaimTable
  toleranceMs: number
}

export interface DueDecision {
  action: 'run' | 'watermark' | 'skip'
  scheduledAt?: number
  reason?: string
}

/**
 * 单个任务这一拍的裁决。
 *
 * 只跑「最近一次」应触发时刻：更早的只抬水位线（睡眠/重启后的长空档不补跑）。
 */
export function decideDueTask(input: DecideDueTaskInput): DueDecision {
  const { task, now, claims, toleranceMs } = input
  if (!task.enabled) return { action: 'skip', reason: 'disabled' }
  if (!task.prompt.trim()) return { action: 'skip', reason: 'empty-prompt' }
  const due = previousTriggerAt(task.schedule, now)
  if (due === null) return { action: 'skip', reason: 'no-due-trigger' }
  if ((task.lastRunAt ?? 0) >= due) return { action: 'skip', reason: 'already-triggered', scheduledAt: due }
  if (now - due > toleranceMs) return { action: 'watermark', scheduledAt: due }
  const claim = claims?.[claimKey(task.id, due)]
  if (claim && claim.fingerprint === scheduleFingerprint(task.schedule)) {
    return { action: 'skip', reason: 'already-claimed', scheduledAt: due }
  }
  return { action: 'run', scheduledAt: due }
}
