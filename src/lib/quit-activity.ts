/**
 * 退出前的活跃任务盘点（纯函数）。
 *
 * 确认框里要说真话，而宿主里「一个会话」会同时挂着主轮、子代理、后台命令与工作流。
 * 直接把这些条数相加，用户看到的是「17 个任务在跑」这种被放大好几倍的数字；
 * 因此按会话去重，无归属（没有会话 id）的任务单独计。
 */
export type ActivityKind = 'session' | 'subagent' | 'command' | 'terminal' | 'workflow'

export interface SessionActivity {
  sessionId: string
  /** 主轮在跑 */
  running: boolean
  /** 队列里还有待发消息 */
  queued: number
  /** 挂着待审批 / 待回答 */
  awaiting: boolean
}

export interface SubagentActivity {
  sessionId?: string
  runId: string
}

export interface CommandActivity {
  sessionId?: string
  id: string
}

export interface WorkflowActivity {
  sessionId?: string
  runId: string
}

export interface RawActivity {
  sessions: readonly SessionActivity[]
  subagents: readonly SubagentActivity[]
  commands: readonly CommandActivity[]
  terminals: readonly string[]
  workflows: readonly WorkflowActivity[]
  /**
   * 宿主只知道自己忙、拿不到明细（渲染层自跑循环时主进程只能看心跳）。
   * 只在没有任何会话级明细时计成一个无归属任务，避免与真实会话重复计数。
   */
  busy?: boolean
}

export interface ActivityCounts {
  sessions: number
  subagents: number
  commands: number
  terminals: number
  workflows: number
}

export interface UnattributedCounts {
  subagents: number
  commands: number
  terminals: number
  workflows: number
  /** 宿主只知忙碌、拿不到会话归属的兜底计数 */
  unknown: number
}

export interface QuitActivitySummary {
  /** 去重后的活跃会话 id（一个会话只出现一次） */
  sessions: string[]
  counts: ActivityCounts
  /** 没有会话归属的任务：终端天然无归属，子代理 / 命令 / 工作流可能拿不到会话 id */
  unattributed: UnattributedCounts
  /** 去重后的会话数 + 无归属任务数：确认框里真正该说的「还有几件事在跑」 */
  total: number
  hasActivity: boolean
}

const EMPTY_SUMMARY: QuitActivitySummary = {
  sessions: [],
  counts: { sessions: 0, subagents: 0, commands: 0, terminals: 0, workflows: 0 },
  unattributed: { subagents: 0, commands: 0, terminals: 0, workflows: 0, unknown: 0 },
  total: 0,
  hasActivity: false,
}

function normalizeSessionId(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

export function isSessionActive(session: SessionActivity): boolean {
  return session.running || session.queued > 0 || session.awaiting
}

/**
 * 盘点 + 去重。
 *
 * 去重有两层：同一份资源（同一个 runId / 任务 id）重复上报只算一次；
 * 同一个会话被多种资源引用时，在 `sessions` 里仍然只占一格。
 */
export function aggregateQuitActivity(raw: RawActivity): QuitActivitySummary {
  const sessionIds = new Set<string>()
  const seen = new Set<string>()
  const counts: ActivityCounts = { sessions: 0, subagents: 0, commands: 0, terminals: 0, workflows: 0 }
  const unattributed: UnattributedCounts = { subagents: 0, commands: 0, terminals: 0, workflows: 0, unknown: 0 }

  const claim = (kind: ActivityKind, id: string): boolean => {
    const key = `${kind}\u0000${id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }

  for (const session of raw.sessions) {
    const sessionId = normalizeSessionId(session.sessionId)
    if (!sessionId || !isSessionActive(session)) continue
    if (!claim('session', sessionId)) continue
    sessionIds.add(sessionId)
  }

  for (const subagent of raw.subagents) {
    const runId = typeof subagent.runId === 'string' ? subagent.runId.trim() : ''
    if (!runId || !claim('subagent', runId)) continue
    counts.subagents += 1
    const sessionId = normalizeSessionId(subagent.sessionId)
    if (sessionId) sessionIds.add(sessionId)
    else unattributed.subagents += 1
  }

  for (const command of raw.commands) {
    const id = typeof command.id === 'string' ? command.id.trim() : ''
    if (!id || !claim('command', id)) continue
    counts.commands += 1
    const sessionId = normalizeSessionId(command.sessionId)
    if (sessionId) sessionIds.add(sessionId)
    else unattributed.commands += 1
  }

  for (const workflow of raw.workflows) {
    const runId = typeof workflow.runId === 'string' ? workflow.runId.trim() : ''
    if (!runId || !claim('workflow', runId)) continue
    counts.workflows += 1
    const sessionId = normalizeSessionId(workflow.sessionId)
    if (sessionId) sessionIds.add(sessionId)
    else unattributed.workflows += 1
  }

  for (const terminal of raw.terminals) {
    const id = typeof terminal === 'string' ? terminal.trim() : ''
    if (!id || !claim('terminal', id)) continue
    counts.terminals += 1
    // 终端标签不挂在任何会话上，永远计入无归属
    unattributed.terminals += 1
  }

  counts.sessions = sessionIds.size
  if (raw.busy === true && sessionIds.size === 0) unattributed.unknown = 1
  const total =
    sessionIds.size +
    unattributed.subagents +
    unattributed.commands +
    unattributed.workflows +
    unattributed.terminals +
    unattributed.unknown

  if (total === 0) return { ...EMPTY_SUMMARY, sessions: [], counts, unattributed }

  return {
    sessions: [...sessionIds],
    counts,
    unattributed,
    total,
    hasActivity: true,
  }
}
