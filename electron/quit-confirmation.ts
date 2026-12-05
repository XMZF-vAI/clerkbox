/**
 * 退出前的任务确认（主进程）。
 *
 * 承担三件事，且都必须是「读宿主」而不是「问渲染层」——退出那一刻渲染层可能已经没了：
 * 1. 盘点还在跑的东西（会话 / 子代理 / 后台命令 / 终端 / 工作流），按会话去重；
 * 2. 只在「用户在场 + 确实有任务」时弹原生确认，取消即什么都不动；
 * 3. 确认后按既有流程停止 → 持久化 → 退出，每份资源经账本只回收一次。
 *
 * 判定逻辑全部在 src/lib/quit-*.ts（纯函数），这里只负责接线。
 */
import { dialog, powerMonitor, type BrowserWindow } from 'electron'
import i18n from '../src/i18n'
import { commandTasks } from './command-tasks'
import { disposeAllTerminals } from './terminal'
import { handlerRegistry } from './webui-server'
import { subscribeRemoteUiEvents } from './remote-ui-events'
import { abortSessionSubagents, hasRunningSubagents } from '../src/agent-core/session-context'
import { listWorkflowRuns, stopWorkflowRun } from '../src/lib/workflow-runtime'
import { aggregateQuitActivity, type QuitActivitySummary, type RawActivity } from '../src/lib/quit-activity'
import { classifyQuitTrigger, decideQuitPath, type QuitDecision, type QuitTrigger } from '../src/lib/quit-paths'
import { ReclaimLedger, reclaimTargets, type ReclaimReport, type ReclaimTarget } from '../src/lib/quit-reclaim'

interface InspectedSession {
  sessionId: string
  status: string
  queued: number
  pendingPermissions: number
  hasRun: boolean
  compacting: boolean
}

export interface HostSessionManagerLike {
  inspect(): InspectedSession[]
  handleCommand(cmd: { type: 'abort'; sessionId: string }, meta?: Record<string, unknown>): Promise<unknown>
}

export interface QuitGuardDeps {
  getMainWindow: () => BrowserWindow | null
  /** 宿主会话管理器（渲染层自跑循环时主进程拿不到会话明细） */
  getSessionManager: () => HostSessionManagerLike | null
  /** 宿主只知道「忙」的兜底信号（渲染层心跳 / 工具子进程） */
  isHostBusy: () => boolean
  isCrashLoop: () => boolean
  /** 确认后重新发起退出（走 main.ts 既有的 before-quit 收口流程） */
  requestQuit: () => void
  /** 强制落盘会话存储（main.ts 持有 ChatStore 引用） */
  persist: () => void
}

const activeCommands = new Map<string, { id: string; sessionId: string }>()
const liveTerminals = new Set<string>()
const ledger = new ReclaimLedger()

let deps: QuitGuardDeps | null = null
let trayQuitRequested = false
let windowCloseRequested = false
let shutdownRequested = false
let quitConfirmed = false
let confirmationPending = false
let pipelineStarted = false

function appLanguage(): string | undefined {
  try {
    const handler = handlerRegistry.get('kvGet')
    const raw = handler ? handler(null, 'appLanguage') : null
    const value = typeof raw === 'string' ? raw.replace(/^"|"$/g, '') : ''
    return value || undefined
  } catch {
    return undefined
  }
}

function t(key: string, options?: Record<string, unknown>): string {
  return i18n.t(key, { ...(options ?? {}), lng: appLanguage() })
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 命令任务与终端的生命周期只能从主进程观察：
 * 命令任务走 commandTasks 的快照订阅；终端只能看到 ptyCreate / ptyKill 与 pty:exit
 * （terminal.ts 由别的改动负责，这里只包它的注册表入口、订阅它的退出广播，不改它的实现）。
 */
export function installQuitActivityTracking(): void {
  commandTasks.subscribe((snapshot) => {
    if (snapshot.endedAt !== undefined) activeCommands.delete(snapshot.id)
    else activeCommands.set(snapshot.id, { id: snapshot.id, sessionId: snapshot.sessionId })
  })

  subscribeRemoteUiEvents((event) => {
    if (event.channel !== 'pty:exit') return
    const id = readString(event.args[0])
    if (id) liveTerminals.delete(id)
  })

  const create = handlerRegistry.get('ptyCreate')
  if (create) {
    handlerRegistry.set('ptyCreate', async (...args: unknown[]) => {
      const result = await create(...args)
      const info = args[1] as { id?: unknown } | undefined
      const id = readString(info?.id)
      // 只认成功创建的终端：创建失败的 id 不该在退出确认里占一格
      if (id) liveTerminals.add(id)
      return result
    })
  } else {
    console.warn('[quit] ptyCreate handler not registered; terminal activity will not be counted')
  }

  const kill = handlerRegistry.get('ptyKill')
  if (kill) {
    handlerRegistry.set('ptyKill', (...args: unknown[]) => {
      try {
        return kill(...args)
      } finally {
        const id = readString(args[1] ?? args[0])
        if (id) liveTerminals.delete(id)
      }
    })
  }
}

function collectRawActivity(): RawActivity {
  const sessions: RawActivity['sessions'][number][] = []
  const subagents: RawActivity['subagents'][number][] = []
  const workflows: RawActivity['workflows'][number][] = []

  const manager = deps?.getSessionManager() ?? null
  for (const inspected of manager?.inspect() ?? []) {
    sessions.push({
      sessionId: inspected.sessionId,
      running: inspected.hasRun || inspected.status === 'working' || inspected.compacting,
      queued: inspected.queued,
      awaiting: inspected.status === 'awaiting' || inspected.pendingPermissions > 0,
    })
    // 进程内子代理注册表只能按会话判定「有没有在跑」，拿不到逐个 runId
    if (hasRunningSubagents(inspected.sessionId)) {
      subagents.push({ sessionId: inspected.sessionId, runId: inspected.sessionId })
    }
  }

  for (const run of listWorkflowRuns()) {
    if (run.status === 'running') workflows.push({ sessionId: run.sessionId, runId: run.id })
  }

  return {
    sessions,
    subagents,
    commands: [...activeCommands.values()].map((task) => ({ id: task.id, sessionId: task.sessionId })),
    terminals: [...liveTerminals],
    workflows,
    busy: deps?.isHostBusy() === true,
  }
}

export function collectQuitActivity(): QuitActivitySummary {
  return aggregateQuitActivity(collectRawActivity())
}

function describeActivity(summary: QuitActivitySummary): string {
  const parts: string[] = []
  const { counts, unattributed } = summary
  if (counts.sessions > 0) parts.push(t('quitConfirm.sessions', { count: counts.sessions }))
  if (counts.subagents > 0) parts.push(t('quitConfirm.subagents', { count: counts.subagents }))
  if (counts.commands > 0) parts.push(t('quitConfirm.commands', { count: counts.commands }))
  if (counts.workflows > 0) parts.push(t('quitConfirm.workflows', { count: counts.workflows }))
  if (counts.terminals > 0) parts.push(t('quitConfirm.terminals', { count: counts.terminals }))
  const loose =
    unattributed.subagents +
    unattributed.commands +
    unattributed.workflows +
    unattributed.terminals +
    unattributed.unknown
  const detail = parts.join(t('quitConfirm.separator'))
  if (loose > 0) {
    return `${detail}${detail ? t('quitConfirm.separator') : ''}${t('quitConfirm.unattributed', { count: loose })}`
  }
  return detail
}

async function showQuitConfirmation(summary: QuitActivitySummary): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: [t('quitConfirm.cancel'), t('quitConfirm.confirm')],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: t('quitConfirm.title'),
    message: t('quitConfirm.message'),
    detail: describeActivity(summary),
  }
  const win = deps?.getMainWindow() ?? null
  try {
    const result = win && !win.isDestroyed()
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options)
    return result.response === 1
  } catch (error) {
    // 弹窗本身失败时按取消处理：宁可让任务继续跑，也不能替用户把任务杀掉
    console.error('[quit] confirmation dialog failed:', error)
    return false
  }
}

function reclaimPlan(raw: RawActivity): ReclaimTarget[] {
  const targets: ReclaimTarget[] = []
  for (const session of raw.sessions) {
    if (session.running || session.queued > 0 || session.awaiting) {
      targets.push({ kind: 'session', id: session.sessionId, sessionId: session.sessionId })
    }
  }
  for (const subagent of raw.subagents) {
    targets.push({ kind: 'subagent', id: subagent.runId, sessionId: subagent.sessionId })
  }
  for (const command of raw.commands) {
    targets.push({ kind: 'command', id: command.id, sessionId: command.sessionId })
  }
  for (const workflow of raw.workflows) {
    targets.push({ kind: 'workflow', id: workflow.runId, sessionId: workflow.sessionId })
  }
  for (const id of raw.terminals) targets.push({ kind: 'terminal', id })
  return targets
}

/** 确认后按「停止 → 持久化」回收，随后把退出交回 main.ts 的既有收口流程 */
async function reclaimConfirmedActivity(raw: RawActivity): Promise<ReclaimReport> {
  return reclaimTargets(
    reclaimPlan(raw),
    {
      // 沿用宿主既有的中断命令：它自己会连带收掉本会话的工作流与命令
      stopSession: (sessionId) => {
        void deps?.getSessionManager()?.handleCommand({ type: 'abort', sessionId }).catch((error) => {
          console.error(`[quit] abort session ${sessionId} failed:`, error)
        })
      },
      stopSubagents: (sessionId) => abortSessionSubagents(sessionId),
      stopCommand: (sessionId, id) => { commandTasks.stopTask(sessionId, id) },
      stopWorkflow: (_sessionId, runId) => { stopWorkflowRun(runId) },
      // terminal.ts 只导出整体回收：逐个 id 的请求在账本里收敛成一次 dispose
      stopTerminal: () => { if (claimQuitReclaim('terminals')) disposeAllTerminals() },
      persist: () => deps?.persist(),
    },
    ledger,
  )
}

/**
 * 供 main.ts 复用账本：既有的整体 dispose / 落盘也要只做一遍，
 * 否则「确认后先回收一遍 → before-quit 再收一遍」就是双杀、双写。
 */
export function claimQuitReclaim(key: string): boolean {
  return ledger.claim(key)
}

export function markTrayQuit(): void {
  trayQuitRequested = true
}

export function markWindowCloseQuit(): void {
  windowCloseRequested = true
}

export function markQuitConfirmed(): void {
  quitConfirmed = true
}

export function isQuitPipelineStarted(): boolean {
  return pipelineStarted
}

export function beginQuitPipeline(): boolean {
  if (pipelineStarted) return false
  pipelineStarted = true
  return true
}

export function currentQuitTrigger(): QuitTrigger {
  return classifyQuitTrigger({
    tray: trayQuitRequested,
    windowClose: windowCloseRequested,
    shutdown: shutdownRequested,
    crashLoop: deps?.isCrashLoop() === true,
  })
}

/**
 * before-quit 的第一道闸：需要确认时接管本次退出并返回 true。
 * 返回 false 表示直接进入既有收口流程（无任务 / 已确认 / 系统关机 / 异常循环）。
 */
export function requestQuitConfirmation(): boolean {
  if (!deps || pipelineStarted) return false
  // 已经有一个确认框在等用户：本次退出必须继续挂起，
  // 否则第二个 app.quit() 会直接进收口流程，把任务在用户眼皮底下杀掉
  if (confirmationPending) return true
  const trigger = currentQuitTrigger()
  const raw = collectRawActivity()
  const summary = aggregateQuitActivity(raw)
  const decision: QuitDecision = decideQuitPath({ trigger, hasActivity: summary.hasActivity, confirmed: quitConfirmed })
  console.log(
    `[quit] trigger=${trigger} decision=${decision} sessions=${summary.counts.sessions} ` +
      `subagents=${summary.counts.subagents} commands=${summary.counts.commands} ` +
      `workflows=${summary.counts.workflows} terminals=${summary.counts.terminals} total=${summary.total}`,
  )
  if (decision === 'proceed') return false

  confirmationPending = true
  void (async () => {
    try {
      const confirmed = await showQuitConfirmation(summary)
      if (!confirmed) {
        // 取消 = 什么都不动：任务继续跑、没有任何资源被回收或落盘
        console.log('[quit] cancelled by user; running tasks keep going')
        return
      }
      quitConfirmed = true
      const report = await reclaimConfirmedActivity(raw)
      console.log(`[quit] confirmed; reclaim=${JSON.stringify(report)}`)
      deps?.requestQuit()
    } finally {
      confirmationPending = false
    }
  })()
  return true
}

export function installQuitGuard(guardDeps: QuitGuardDeps): void {
  deps = guardDeps
  powerMonitor.on('shutdown', () => {
    shutdownRequested = true
    console.log('[quit] system shutdown signal; skipping confirmation')
  })
}

/**
 * 关机 / 注销 / 重启信号挂在窗口上（Electron 只在 BaseWindow 上暴露 session-end）。
 * 每个新窗口都要挂一次，否则重建后的窗口会退回「当作普通退出」并弹确认挡住关机。
 */
export function attachQuitSignalsToWindow(win: BrowserWindow): void {
  const markShutdown = () => {
    shutdownRequested = true
    console.log('[quit] system session is ending; skipping confirmation')
  }
  win.on('query-session-end', markShutdown)
  win.on('session-end', markShutdown)
}
