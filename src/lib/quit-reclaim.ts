/**
 * 退出回收账本（纯函数）。
 *
 * 「每份资源只回收一次」在退出路径上很容易破功：确认后要重新 `app.quit()`，
 * 于是 `before-quit` 会二次进入；进程被杀 / 重启循环也会重入。
 * 这里用一份显式账本把「已回收」变成可断言的状态，而不是靠各个 disposer 自己幂等
 * ——后者在终端（只有整体 dispose）与命令任务（stop 之后 finish 还会再跑一次）上并不成立。
 */
import type { ActivityKind } from './quit-activity'

export interface ReclaimTarget {
  kind: ActivityKind
  /** 资源 id：会话 id / 子代理所属会话 id / 命令任务 id / 终端 id / 工作流 runId */
  id: string
  sessionId?: string
}

export interface ReclaimHandlers {
  stopSession(sessionId: string): unknown
  /** 子代理只能按会话整体中止（进程内注册表就是按会话前缀扫的） */
  stopSubagents(sessionId: string): unknown
  stopCommand(sessionId: string, id: string): unknown
  stopWorkflow(sessionId: string, runId: string): unknown
  stopTerminal(id: string): unknown
  /** 全部停止之后统一落盘一次 */
  persist(): unknown
}

export interface ReclaimReport {
  stopped: Record<ActivityKind, number>
  persisted: number
  /** 账本里已经回收过、本轮直接跳过的条数（重复进入时必须 > 0 且不再触发任何 handler） */
  skipped: number
  errors: number
}

export class ReclaimLedger {
  private readonly claimed = new Set<string>()

  /** 首次认领返回 true；已认领过返回 false，调用方据此跳过 */
  claim(key: string): boolean {
    if (this.claimed.has(key)) return false
    this.claimed.add(key)
    return true
  }

  has(key: string): boolean {
    return this.claimed.has(key)
  }

  get size(): number {
    return this.claimed.size
  }

  keys(): string[] {
    return [...this.claimed]
  }
}

function emptyReport(): ReclaimReport {
  return {
    stopped: { session: 0, subagent: 0, command: 0, terminal: 0, workflow: 0 },
    persisted: 0,
    skipped: 0,
    errors: 0,
  }
}

/** 全局一次性动作（整体 dispose、落盘）也走账本，避免 before-quit 重入时做第二遍 */
export async function reclaimOnce(ledger: ReclaimLedger, key: string, run: () => unknown): Promise<boolean> {
  if (!ledger.claim(key)) return false
  await run()
  return true
}

/**
 * 按「停止 → 持久化」的顺序回收一批目标。
 *
 * 顺序不能乱：先把主轮停下，才不会在回收命令 / 工作流期间又派发新的；
 * 全部停稳之后再落盘一次，中途状态才不会写进库里。
 */
export async function reclaimTargets(
  targets: readonly ReclaimTarget[],
  handlers: ReclaimHandlers,
  ledger: ReclaimLedger,
): Promise<ReclaimReport> {
  const report = emptyReport()
  const sessionIds = new Set<string>()
  const subagentSessions = new Set<string>()
  const commands: Array<{ sessionId: string; id: string }> = []
  const workflows: Array<{ sessionId: string; runId: string }> = []
  const terminals: string[] = []

  for (const target of targets) {
    const id = typeof target.id === 'string' ? target.id.trim() : ''
    if (!id) continue
    const sessionId = typeof target.sessionId === 'string' ? target.sessionId.trim() : ''
    switch (target.kind) {
      case 'session':
        sessionIds.add(id)
        break
      case 'subagent':
        subagentSessions.add(id)
        break
      case 'command':
        commands.push({ sessionId, id })
        break
      case 'workflow':
        workflows.push({ sessionId, runId: id })
        break
      case 'terminal':
        terminals.push(id)
        break
    }
  }

  const attempt = async (key: string, run: () => unknown, onFirst: () => void): Promise<void> => {
    if (!ledger.claim(key)) {
      report.skipped += 1
      return
    }
    try {
      await run()
      onFirst()
    } catch {
      // 单个资源回收失败不能挡住其余资源：退出流程必须走到 app.exit
      report.errors += 1
    }
  }

  for (const sessionId of sessionIds) {
    await attempt(`session\u0000${sessionId}`, () => handlers.stopSession(sessionId), () => { report.stopped.session += 1 })
  }
  for (const sessionId of subagentSessions) {
    await attempt(`subagent\u0000${sessionId}`, () => handlers.stopSubagents(sessionId), () => { report.stopped.subagent += 1 })
  }
  for (const command of commands) {
    await attempt(
      `command\u0000${command.id}`,
      () => handlers.stopCommand(command.sessionId, command.id),
      () => { report.stopped.command += 1 },
    )
  }
  for (const workflow of workflows) {
    await attempt(
      `workflow\u0000${workflow.runId}`,
      () => handlers.stopWorkflow(workflow.sessionId, workflow.runId),
      () => { report.stopped.workflow += 1 },
    )
  }
  for (const id of terminals) {
    await attempt(`terminal\u0000${id}`, () => handlers.stopTerminal(id), () => { report.stopped.terminal += 1 })
  }

  await attempt('persist', () => handlers.persist(), () => { report.persisted += 1 })

  return report
}
