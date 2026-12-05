/**
 * 退出前的任务确认：路径判定、活跃盘点、取消不动、确认只回收一次。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { classifyQuitTrigger, decideQuitPath } from '../src/lib/quit-paths'
import { aggregateQuitActivity, isSessionActive, type RawActivity } from '../src/lib/quit-activity'
import { ReclaimLedger, reclaimOnce, reclaimTargets, type ReclaimTarget } from '../src/lib/quit-reclaim'

const NONE = { tray: false, windowClose: false, shutdown: false, crashLoop: false }

describe('退出路径判定', () => {
  it('主动退出 / 托盘 / 关窗 / 系统关机 / 异常循环互不混淆', () => {
    expect(classifyQuitTrigger(NONE)).toBe('explicit')
    expect(classifyQuitTrigger({ ...NONE, tray: true })).toBe('tray')
    expect(classifyQuitTrigger({ ...NONE, windowClose: true })).toBe('window-close')
    expect(classifyQuitTrigger({ ...NONE, shutdown: true })).toBe('shutdown')
    expect(classifyQuitTrigger({ ...NONE, crashLoop: true })).toBe('crash-loop')
  })

  it('系统关机压过一切其它信号（弹窗只会挡住关机）', () => {
    expect(classifyQuitTrigger({ tray: true, windowClose: true, shutdown: true, crashLoop: true })).toBe('shutdown')
  })

  it('异常循环压过关窗与托盘', () => {
    expect(classifyQuitTrigger({ tray: true, windowClose: true, shutdown: false, crashLoop: true })).toBe('crash-loop')
  })

  it('有任务且用户在场才弹确认', () => {
    expect(decideQuitPath({ trigger: 'explicit', hasActivity: true, confirmed: false })).toBe('confirm')
    expect(decideQuitPath({ trigger: 'tray', hasActivity: true, confirmed: false })).toBe('confirm')
    expect(decideQuitPath({ trigger: 'window-close', hasActivity: true, confirmed: false })).toBe('confirm')
  })

  it('无任务退出一路直通', () => {
    expect(decideQuitPath({ trigger: 'explicit', hasActivity: false, confirmed: false })).toBe('proceed')
    expect(decideQuitPath({ trigger: 'tray', hasActivity: false, confirmed: false })).toBe('proceed')
  })

  it('系统关机与异常循环永不弹确认', () => {
    expect(decideQuitPath({ trigger: 'shutdown', hasActivity: true, confirmed: false })).toBe('proceed')
    expect(decideQuitPath({ trigger: 'crash-loop', hasActivity: true, confirmed: false })).toBe('proceed')
  })

  it('确认过之后二次进入 before-quit 不再问一遍', () => {
    expect(decideQuitPath({ trigger: 'explicit', hasActivity: true, confirmed: true })).toBe('proceed')
  })
})

describe('活跃任务盘点', () => {
  const empty: RawActivity = { sessions: [], subagents: [], commands: [], terminals: [], workflows: [] }

  it('空宿主：没有任何任务', () => {
    const summary = aggregateQuitActivity(empty)
    expect(summary.hasActivity).toBe(false)
    expect(summary.total).toBe(0)
    expect(summary.sessions).toEqual([])
    expect(summary.counts).toEqual({ sessions: 0, subagents: 0, commands: 0, terminals: 0, workflows: 0 })
    expect(summary.unattributed).toEqual({ subagents: 0, commands: 0, terminals: 0, workflows: 0, unknown: 0 })
  })

  it('空闲会话（有队列记录但没在跑）不算活跃', () => {
    const summary = aggregateQuitActivity({
      ...empty,
      sessions: [{ sessionId: 's1', running: false, queued: 0, awaiting: false }],
    })
    expect(summary.hasActivity).toBe(false)
  })

  it('同一会话挂着主轮 + 子代理 + 命令 + 工作流，只算一个会话', () => {
    const summary = aggregateQuitActivity({
      sessions: [{ sessionId: 's1', running: true, queued: 0, awaiting: false }],
      subagents: [{ sessionId: 's1', runId: 'sub-a' }, { sessionId: 's1', runId: 'sub-b' }],
      commands: [{ sessionId: 's1', id: 'cmd-a' }],
      terminals: [],
      workflows: [{ sessionId: 's1', runId: 'wf-a' }],
    })
    expect(summary.sessions).toEqual(['s1'])
    expect(summary.counts.sessions).toBe(1)
    expect(summary.counts.subagents).toBe(2)
    expect(summary.counts.commands).toBe(1)
    expect(summary.counts.workflows).toBe(1)
    expect(summary.unattributed.subagents).toBe(0)
    expect(summary.total).toBe(1)
    expect(summary.hasActivity).toBe(true)
  })

  it('无归属任务单独计，不并进会话数', () => {
    const summary = aggregateQuitActivity({
      sessions: [{ sessionId: 's1', running: true, queued: 0, awaiting: false }],
      subagents: [{ runId: 'sub-loose' }],
      commands: [{ id: 'cmd-loose' }],
      terminals: ['term-1', 'term-2'],
      workflows: [{ runId: 'wf-loose' }],
    })
    expect(summary.sessions).toEqual(['s1'])
    expect(summary.unattributed).toEqual({ subagents: 1, commands: 1, terminals: 2, workflows: 1, unknown: 0 })
    // 1 个会话 + 5 个无归属任务
    expect(summary.total).toBe(6)
  })

  it('同一份资源重复上报只算一次', () => {
    const summary = aggregateQuitActivity({
      ...empty,
      commands: [{ sessionId: 's1', id: 'cmd-a' }, { sessionId: 's1', id: 'cmd-a' }],
      workflows: [{ sessionId: 's1', runId: 'wf-a' }, { sessionId: 's1', runId: 'wf-a' }],
      terminals: ['term-1', 'term-1'],
    })
    expect(summary.counts.commands).toBe(1)
    expect(summary.counts.workflows).toBe(1)
    expect(summary.counts.terminals).toBe(1)
    expect(summary.sessions).toEqual(['s1'])
  })

  it('只有宿主「忙」信号、拿不到会话明细时计成一个无归属任务', () => {
    const summary = aggregateQuitActivity({ ...empty, busy: true })
    expect(summary.hasActivity).toBe(true)
    expect(summary.unattributed.unknown).toBe(1)
    expect(summary.total).toBe(1)
  })

  it('已有会话明细时不再重复计「忙」信号', () => {
    const summary = aggregateQuitActivity({
      ...empty,
      sessions: [{ sessionId: 's1', running: true, queued: 0, awaiting: false }],
      busy: true,
    })
    expect(summary.unattributed.unknown).toBe(0)
    expect(summary.total).toBe(1)
  })

  it('会话活跃判据', () => {
    expect(isSessionActive({ sessionId: 's', running: true, queued: 0, awaiting: false })).toBe(true)
    expect(isSessionActive({ sessionId: 's', running: false, queued: 2, awaiting: false })).toBe(true)
    expect(isSessionActive({ sessionId: 's', running: false, queued: 0, awaiting: true })).toBe(true)
    expect(isSessionActive({ sessionId: 's', running: false, queued: 0, awaiting: false })).toBe(false)
  })
})

describe('回收账本：每份资源只回收一次', () => {
  function makeHandlers() {
    return {
      stopSession: vi.fn(),
      stopSubagents: vi.fn(),
      stopCommand: vi.fn(),
      stopWorkflow: vi.fn(),
      stopTerminal: vi.fn(),
      persist: vi.fn(),
    }
  }

  const targets: ReclaimTarget[] = [
    { kind: 'session', id: 's1', sessionId: 's1' },
    { kind: 'subagent', id: 's1', sessionId: 's1' },
    { kind: 'command', id: 'cmd-a', sessionId: 's1' },
    { kind: 'workflow', id: 'wf-a', sessionId: 's1' },
    { kind: 'terminal', id: 'term-1' },
  ]

  it('确认后每类资源恰好停一次、落盘一次', async () => {
    const handlers = makeHandlers()
    const ledger = new ReclaimLedger()
    const report = await reclaimTargets(targets, handlers, ledger)
    expect(handlers.stopSession).toHaveBeenCalledTimes(1)
    expect(handlers.stopSession).toHaveBeenCalledWith('s1')
    expect(handlers.stopSubagents).toHaveBeenCalledTimes(1)
    expect(handlers.stopCommand).toHaveBeenCalledTimes(1)
    expect(handlers.stopWorkflow).toHaveBeenCalledTimes(1)
    expect(handlers.stopTerminal).toHaveBeenCalledTimes(1)
    expect(handlers.persist).toHaveBeenCalledTimes(1)
    expect(report.stopped).toEqual({ session: 1, subagent: 1, command: 1, terminal: 1, workflow: 1 })
    expect(report.persisted).toBe(1)
    expect(report.skipped).toBe(0)
  })

  it('停止先于持久化（中途状态不能写进库）', async () => {
    const order: string[] = []
    const ledger = new ReclaimLedger()
    await reclaimTargets(targets, {
      stopSession: () => { order.push('session') },
      stopSubagents: () => { order.push('subagent') },
      stopCommand: () => { order.push('command') },
      stopWorkflow: () => { order.push('workflow') },
      stopTerminal: () => { order.push('terminal') },
      persist: () => { order.push('persist') },
    }, ledger)
    expect(order[order.length - 1]).toBe('persist')
    expect(order.slice(0, -1)).toEqual(['session', 'subagent', 'command', 'workflow', 'terminal'])
  })

  it('before-quit 二次进入时全部跳过：没有双杀、没有双写', async () => {
    const handlers = makeHandlers()
    const ledger = new ReclaimLedger()
    await reclaimTargets(targets, handlers, ledger)
    const second = await reclaimTargets(targets, handlers, ledger)
    expect(handlers.stopSession).toHaveBeenCalledTimes(1)
    expect(handlers.stopSubagents).toHaveBeenCalledTimes(1)
    expect(handlers.stopCommand).toHaveBeenCalledTimes(1)
    expect(handlers.stopWorkflow).toHaveBeenCalledTimes(1)
    expect(handlers.stopTerminal).toHaveBeenCalledTimes(1)
    expect(handlers.persist).toHaveBeenCalledTimes(1)
    expect(second.stopped).toEqual({ session: 0, subagent: 0, command: 0, terminal: 0, workflow: 0 })
    expect(second.persisted).toBe(0)
    expect(second.skipped).toBeGreaterThan(0)
  })

  it('单个资源回收失败不挡住其余资源与落盘', async () => {
    const ledger = new ReclaimLedger()
    const persist = vi.fn()
    const report = await reclaimTargets(targets, {
      stopSession: () => { throw new Error('boom') },
      stopSubagents: vi.fn(),
      stopCommand: vi.fn(),
      stopWorkflow: vi.fn(),
      stopTerminal: vi.fn(),
      persist,
    }, ledger)
    expect(report.errors).toBe(1)
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('全局一次性动作走同一本账', async () => {
    const ledger = new ReclaimLedger()
    const run = vi.fn()
    expect(await reclaimOnce(ledger, 'terminals', run)).toBe(true)
    expect(await reclaimOnce(ledger, 'terminals', run)).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  })
})

// ── 主进程接线 ────────────────────────────────────────────────────
const h = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  powerMonitorOn: vi.fn(),
  stopTask: vi.fn(),
  disposeAllTerminals: vi.fn(),
  abortSessionSubagents: vi.fn(),
  hasRunningSubagents: vi.fn(() => false),
  listWorkflowRuns: vi.fn(() => [] as Array<{ id: string; sessionId: string; status: string }>),
  stopWorkflowRun: vi.fn(),
  subscribe: vi.fn(),
  subscribeRemoteUiEvents: vi.fn(),
  handlerRegistry: new Map<string, (...args: unknown[]) => unknown>(),
}))

vi.mock('electron', () => ({
  dialog: { showMessageBox: h.showMessageBox },
  powerMonitor: { on: h.powerMonitorOn },
}))
vi.mock('../electron/command-tasks', () => ({ commandTasks: { subscribe: h.subscribe, stopTask: h.stopTask } }))
vi.mock('../electron/terminal', () => ({ disposeAllTerminals: h.disposeAllTerminals }))
vi.mock('../electron/webui-server', () => ({ handlerRegistry: h.handlerRegistry }))
vi.mock('../electron/remote-ui-events', () => ({ subscribeRemoteUiEvents: h.subscribeRemoteUiEvents }))
vi.mock('../src/agent-core/session-context', () => ({
  abortSessionSubagents: h.abortSessionSubagents,
  hasRunningSubagents: h.hasRunningSubagents,
}))
vi.mock('../src/lib/workflow-runtime', () => ({
  listWorkflowRuns: h.listWorkflowRuns,
  stopWorkflowRun: h.stopWorkflowRun,
}))
vi.mock('../src/i18n', () => ({ default: { t: (key: string) => key } }))

interface Guard {
  getMainWindow: () => null
  getSessionManager: () => { inspect(): unknown[]; handleCommand: ReturnType<typeof vi.fn> } | null
  isHostBusy: () => boolean
  isCrashLoop: () => boolean
  requestQuit: ReturnType<typeof vi.fn>
  persist: ReturnType<typeof vi.fn>
}

async function setup(overrides: Partial<{
  sessions: Array<{ sessionId: string; status: string; queued: number; pendingPermissions: number; hasRun: boolean; compacting: boolean }>
  commands: Array<{ id: string; sessionId: string }>
  terminals: string[]
  workflows: Array<{ id: string; sessionId: string; status: string }>
  subagents: boolean
  busy: boolean
  crashLoop: boolean
}> = {}) {
  vi.resetModules()
  h.handlerRegistry.clear()
  h.handlerRegistry.set('ptyCreate', vi.fn(async () => ({ ok: true })))
  h.handlerRegistry.set('ptyKill', vi.fn())

  const mod = await import('../electron/quit-confirmation')
  mod.installQuitActivityTracking()

  // 模拟一条仍在跑的命令任务与若干终端
  const commandListener = h.subscribe.mock.calls.at(-1)?.[0] as ((snapshot: unknown) => void) | undefined
  for (const command of overrides.commands ?? []) {
    commandListener?.({ id: command.id, sessionId: command.sessionId, endedAt: undefined })
  }
  for (const id of overrides.terminals ?? []) {
    await h.handlerRegistry.get('ptyCreate')!(null, { id })
  }

  h.hasRunningSubagents.mockReturnValue(overrides.subagents === true)
  h.listWorkflowRuns.mockReturnValue(overrides.workflows ?? [])
  const handleCommand = vi.fn(async () => ({ ok: true }))
  const requestQuit = vi.fn()
  const persist = vi.fn()
  const guard: Guard = {
    getMainWindow: () => null,
    getSessionManager: () => ({
      inspect: () => overrides.sessions ?? [],
      handleCommand,
    }),
    isHostBusy: () => overrides.busy === true,
    isCrashLoop: () => overrides.crashLoop === true,
    requestQuit,
    persist,
  }
  mod.installQuitGuard(guard as never)
  return { mod, handleCommand, requestQuit, persist }
}

const ACTIVE = {
  sessions: [{ sessionId: 's1', status: 'working', queued: 0, pendingPermissions: 0, hasRun: true, compacting: false }],
  commands: [{ id: 'cmd-a', sessionId: 's1' }],
  terminals: ['term-1'],
  workflows: [{ id: 'wf-a', sessionId: 's1', status: 'running' }],
  subagents: true,
}

describe('主进程退出确认接线', () => {
  beforeEach(() => {
    h.showMessageBox.mockReset()
    h.stopTask.mockReset()
    h.disposeAllTerminals.mockReset()
    h.abortSessionSubagents.mockReset()
    h.stopWorkflowRun.mockReset()
    h.subscribe.mockReset()
    h.subscribeRemoteUiEvents.mockReset()
    h.powerMonitorOn.mockReset()
    h.hasRunningSubagents.mockReturnValue(false)
    h.listWorkflowRuns.mockReturnValue([])
  })

  it('有任务时弹确认，确认框里说的是真实条数', async () => {
    h.showMessageBox.mockResolvedValue({ response: 0 })
    const { mod } = await setup(ACTIVE)
    expect(mod.requestQuitConfirmation()).toBe(true)
    await vi.waitFor(() => expect(h.showMessageBox).toHaveBeenCalledTimes(1))
    const options = h.showMessageBox.mock.calls[0][0] as { detail: string; message: string }
    expect(options.message).toBe('quitConfirm.message')
    // 1 个会话（按会话去重）+ 终端这类无归属任务
    expect(options.detail).toContain('quitConfirm.sessions')
    expect(options.detail).toContain('quitConfirm.unattributed')
  })

  it('取消退出：什么都不停、什么都不落盘、任务继续跑', async () => {
    h.showMessageBox.mockResolvedValue({ response: 0 })
    const { mod, handleCommand, requestQuit, persist } = await setup(ACTIVE)
    expect(mod.requestQuitConfirmation()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handleCommand).not.toHaveBeenCalled()
    expect(h.abortSessionSubagents).not.toHaveBeenCalled()
    expect(h.stopTask).not.toHaveBeenCalled()
    expect(h.stopWorkflowRun).not.toHaveBeenCalled()
    expect(h.disposeAllTerminals).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(requestQuit).not.toHaveBeenCalled()
  })

  it('确认退出：每份资源恰好回收一次，终端与落盘不会被 before-quit 再做一遍', async () => {
    h.showMessageBox.mockResolvedValue({ response: 1 })
    const { mod, handleCommand, requestQuit, persist } = await setup(ACTIVE)
    expect(mod.requestQuitConfirmation()).toBe(true)
    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledTimes(1))
    expect(handleCommand).toHaveBeenCalledTimes(1)
    expect(handleCommand).toHaveBeenCalledWith({ type: 'abort', sessionId: 's1' })
    expect(h.abortSessionSubagents).toHaveBeenCalledTimes(1)
    expect(h.stopTask).toHaveBeenCalledTimes(1)
    expect(h.stopWorkflowRun).toHaveBeenCalledTimes(1)
    expect(h.disposeAllTerminals).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledTimes(1)
    // main.ts 的 before-quit 收口流程复用同一本账：终端与落盘都已被认领
    expect(mod.claimQuitReclaim('terminals')).toBe(false)
    expect(mod.claimQuitReclaim('persist')).toBe(false)
    expect(mod.claimQuitReclaim('command-tasks')).toBe(true)
  })

  it('确认后二次进入 before-quit 不再弹第二遍', async () => {
    h.showMessageBox.mockResolvedValue({ response: 1 })
    const { mod, requestQuit } = await setup(ACTIVE)
    expect(mod.requestQuitConfirmation()).toBe(true)
    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledTimes(1))
    expect(mod.requestQuitConfirmation()).toBe(false)
    expect(h.showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('确认框还开着时再次触发退出：继续挂起，不偷偷进收口流程', async () => {
    let resolveDialog: (value: { response: number }) => void = () => {}
    h.showMessageBox.mockReturnValue(new Promise((resolve) => { resolveDialog = resolve }))
    const { mod, handleCommand, requestQuit } = await setup(ACTIVE)
    expect(mod.requestQuitConfirmation()).toBe(true)
    expect(mod.requestQuitConfirmation()).toBe(true)
    expect(h.showMessageBox).toHaveBeenCalledTimes(1)
    expect(handleCommand).not.toHaveBeenCalled()
    resolveDialog({ response: 0 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handleCommand).not.toHaveBeenCalled()
    expect(requestQuit).not.toHaveBeenCalled()
    // 取消后可以重新问
    expect(mod.requestQuitConfirmation()).toBe(true)
  })

  it('无任务退出：不弹确认，直接放行', async () => {
    const { mod } = await setup({})
    expect(mod.requestQuitConfirmation()).toBe(false)
    expect(h.showMessageBox).not.toHaveBeenCalled()
  })

  it('系统关机：即便有任务也不弹确认', async () => {
    const { mod } = await setup(ACTIVE)
    const handlers = new Map<string, () => void>()
    mod.attachQuitSignalsToWindow({ on: (event: string, cb: () => void) => { handlers.set(event, cb) } } as never)
    handlers.get('session-end')?.()
    expect(mod.currentQuitTrigger()).toBe('shutdown')
    expect(mod.requestQuitConfirmation()).toBe(false)
    expect(h.showMessageBox).not.toHaveBeenCalled()
  })

  it('异常循环：即便有任务也不弹确认', async () => {
    const { mod } = await setup({ ...ACTIVE, crashLoop: true })
    expect(mod.currentQuitTrigger()).toBe('crash-loop')
    expect(mod.requestQuitConfirmation()).toBe(false)
    expect(h.showMessageBox).not.toHaveBeenCalled()
  })

  it('托盘退出与关窗退出各自被识别', async () => {
    h.showMessageBox.mockResolvedValue({ response: 0 })
    const tray = await setup(ACTIVE)
    tray.mod.markTrayQuit()
    expect(tray.mod.currentQuitTrigger()).toBe('tray')

    const close = await setup(ACTIVE)
    close.mod.markWindowCloseQuit()
    expect(close.mod.currentQuitTrigger()).toBe('window-close')
  })

  it('终端退出后不再计入占用（否则无任务退出会被误判成有任务）', async () => {
    const { mod } = await setup({ terminals: ['term-1'] })
    const exitListener = h.subscribeRemoteUiEvents.mock.calls.at(-1)?.[0] as ((event: { channel: string; args: unknown[] }) => void)
    expect(mod.collectQuitActivity().counts.terminals).toBe(1)
    exitListener({ channel: 'pty:exit', args: ['term-1', 0] })
    expect(mod.collectQuitActivity().counts.terminals).toBe(0)
    expect(mod.collectQuitActivity().hasActivity).toBe(false)
  })

  it('已结束的命令任务不再计入占用', async () => {
    const { mod } = await setup({ commands: [{ id: 'cmd-a', sessionId: 's1' }] })
    const commandListener = h.subscribe.mock.calls.at(-1)?.[0] as ((snapshot: unknown) => void)
    expect(mod.collectQuitActivity().counts.commands).toBe(1)
    commandListener({ id: 'cmd-a', sessionId: 's1', endedAt: Date.now() })
    expect(mod.collectQuitActivity().counts.commands).toBe(0)
  })

  it('收口流程只允许启动一次', async () => {
    const { mod } = await setup({})
    expect(mod.beginQuitPipeline()).toBe(true)
    expect(mod.beginQuitPipeline()).toBe(false)
    expect(mod.isQuitPipelineStarted()).toBe(true)
    expect(mod.requestQuitConfirmation()).toBe(false)
  })
})
