/**
 * 崩溃恢复策略（主工作台 renderer 异常退出）。
 *
 * 覆盖三条硬约束：只有主工作台窗口给原生入口、guest 崩溃绝不弹、
 * 异常循环不许变成无限重开（每次重开都会把上次的会话再恢复一遍 = 反复闪出）。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  CrashRecoveryGuard,
  classifyCrashTarget,
  isAbnormalRendererExit,
  type CrashRecoveryOptions,
} from '../src/lib/crash-recovery'

const OPTIONS: CrashRecoveryOptions = { windowMs: 60_000, maxReopens: 1, loopLimit: 3 }

describe('崩溃目标归类', () => {
  it('主工作台窗口自身算 main-window', () => {
    expect(classifyCrashTarget(true, 'window')).toBe('main-window')
  })

  it('<webview> guest 一律算 guest，哪怕它挂在主窗口上', () => {
    expect(classifyCrashTarget(true, 'webview')).toBe('guest')
    expect(classifyCrashTarget(false, 'window')).toBe('guest')
    expect(classifyCrashTarget(false, undefined)).toBe('guest')
  })

  it('只有非 clean-exit 才算异常退出', () => {
    expect(isAbnormalRendererExit('clean-exit')).toBe(false)
    expect(isAbnormalRendererExit('crashed')).toBe(true)
    expect(isAbnormalRendererExit('oom')).toBe(true)
    expect(isAbnormalRendererExit('killed')).toBe(true)
    expect(isAbnormalRendererExit(undefined)).toBe(false)
  })
})

describe('CrashRecoveryGuard：guest 崩溃不给主窗口入口', () => {
  it('guest 崩溃不弹入口，也不计入主窗口异常循环', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    for (let i = 0; i < 10; i += 1) {
      const decision = guard.record('guest', 1_000 + i)
      expect(decision.offerAction).toBe(false)
      expect(decision.actions).toEqual([])
      expect(decision.reason).toBe('guest-tab-recovery')
    }
    expect(guard.crashCount(1_000)).toBe(0)
    expect(guard.isCrashLoop(1_000)).toBe(false)
  })
})

describe('CrashRecoveryGuard：重开窗口与完整重启要分开', () => {
  it('首次主窗口崩溃同时给「重开窗口」与「完整重启」', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    const decision = guard.record('main-window', 1_000)
    expect(decision.offerAction).toBe(true)
    expect(decision.actions).toEqual(['reopen-window', 'full-restart'])
    expect(decision.crashLoop).toBe(false)
  })

  it('重开过一次之后再崩，只剩完整重启：不让同一个对话反复闪出', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    guard.record('main-window', 1_000)
    guard.noteReopen(1_010)
    const decision = guard.record('main-window', 2_000)
    expect(decision.actions).toEqual(['full-restart'])
    expect(decision.reason).toBe('reopen-exhausted')
    expect(guard.canReopen(2_000)).toBe(false)
  })

  it('窗口滑出时间窗后重新允许重开', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    guard.record('main-window', 1_000)
    guard.noteReopen(1_010)
    expect(guard.canReopen(2_000)).toBe(false)
    expect(guard.canReopen(200_000)).toBe(true)
  })
})

describe('CrashRecoveryGuard：异常循环不无限重开', () => {
  it('时间窗内崩满 loopLimit 就不再给任何入口', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    guard.record('main-window', 1_000)
    guard.record('main-window', 2_000)
    const third = guard.record('main-window', 3_000)
    expect(third.crashLoop).toBe(true)
    expect(third.offerAction).toBe(false)
    expect(third.actions).toEqual([])
    expect(guard.isCrashLoop(3_000)).toBe(true)
  })

  it('循环期间再崩多少次都不会重新弹入口（没有无限闪屏）', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    for (let i = 0; i < 20; i += 1) {
      const decision = guard.record('main-window', 1_000 + i * 100)
      if (i >= 2) {
        expect(decision.offerAction).toBe(false)
        expect(decision.actions).toEqual([])
      }
    }
  })

  it('clean-exit 不推进异常循环计数', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    const decision = guard.record('main-window', 1_000, false)
    expect(decision.offerAction).toBe(false)
    expect(decision.reason).toBe('clean-exit')
    expect(guard.crashCount(1_000)).toBe(0)
  })

  it('reset 之后重新可恢复', () => {
    const guard = new CrashRecoveryGuard(OPTIONS)
    guard.record('main-window', 1_000)
    guard.record('main-window', 2_000)
    guard.record('main-window', 3_000)
    expect(guard.isCrashLoop(3_000)).toBe(true)
    guard.reset()
    expect(guard.isCrashLoop(3_000)).toBe(false)
    expect(guard.record('main-window', 3_100).actions).toEqual(['reopen-window', 'full-restart'])
  })
})

// ── 主进程接线：原生入口只在主工作台窗口上出现 ──────────────────────
const h = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  appOn: vi.fn(),
  reopenWindow: vi.fn(),
  restartApp: vi.fn(),
  markQuitConfirmed: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { on: h.appOn },
  dialog: { showMessageBox: h.showMessageBox },
}))

vi.mock('../electron/webui-server', () => ({ handlerRegistry: new Map() }))
vi.mock('../electron/quit-confirmation', () => ({
  isQuitPipelineStarted: () => false,
  markQuitConfirmed: h.markQuitConfirmed,
}))
vi.mock('../src/i18n', () => ({ default: { t: (key: string) => key } }))

async function loadCrashModule() {
  vi.resetModules()
  return import('../electron/crash-recovery')
}

function goneHandler(): (event: unknown, webContents: unknown, details: { reason: string; exitCode: number }) => void {
  const call = h.appOn.mock.calls.find(([event]) => event === 'render-process-gone')
  if (!call) throw new Error('render-process-gone listener was not registered')
  return call[1] as never
}

describe('主进程崩溃接线', () => {
  beforeEach(() => {
    h.showMessageBox.mockReset()
    h.appOn.mockReset()
    h.reopenWindow.mockReset()
    h.restartApp.mockReset()
    h.markQuitConfirmed.mockReset()
  })

  it('主工作台窗口异常退出弹入口，选重开窗口后重开', async () => {
    h.showMessageBox.mockResolvedValue({ response: 0 })
    const mod = await loadCrashModule()
    mod.installCrashRecovery({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }) as never,
      reopenWindow: h.reopenWindow,
      restartApp: h.restartApp,
    })
    goneHandler()(null, { id: 7, getType: () => 'window' }, { reason: 'crashed', exitCode: 1 })
    await vi.waitFor(() => expect(h.showMessageBox).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(h.reopenWindow).toHaveBeenCalledTimes(1))
    expect(h.restartApp).not.toHaveBeenCalled()
  })

  it('选完整重启时先标记已确认，再走重启', async () => {
    h.showMessageBox.mockResolvedValue({ response: 1 })
    const mod = await loadCrashModule()
    mod.installCrashRecovery({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }) as never,
      reopenWindow: h.reopenWindow,
      restartApp: h.restartApp,
    })
    goneHandler()(null, { id: 7, getType: () => 'window' }, { reason: 'crashed', exitCode: 1 })
    await vi.waitFor(() => expect(h.restartApp).toHaveBeenCalledTimes(1))
    expect(h.markQuitConfirmed).toHaveBeenCalledTimes(1)
    expect(h.reopenWindow).not.toHaveBeenCalled()
  })

  it('浏览器 guest 崩溃不弹任何主窗口入口（留给对应标签恢复）', async () => {
    const mod = await loadCrashModule()
    mod.installCrashRecovery({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }) as never,
      reopenWindow: h.reopenWindow,
      restartApp: h.restartApp,
    })
    goneHandler()(null, { id: 99, getType: () => 'webview' }, { reason: 'crashed', exitCode: 1 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.showMessageBox).not.toHaveBeenCalled()
    expect(h.reopenWindow).not.toHaveBeenCalled()
    expect(h.restartApp).not.toHaveBeenCalled()
  })

  it('主窗口 clean-exit 同样不弹入口', async () => {
    const mod = await loadCrashModule()
    mod.installCrashRecovery({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }) as never,
      reopenWindow: h.reopenWindow,
      restartApp: h.restartApp,
    })
    goneHandler()(null, { id: 7, getType: () => 'window' }, { reason: 'clean-exit', exitCode: 0 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.showMessageBox).not.toHaveBeenCalled()
  })

  it('异常循环期间不再弹入口', async () => {
    h.showMessageBox.mockResolvedValue({ response: 0 })
    const mod = await loadCrashModule()
    mod.installCrashRecovery({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }) as never,
      reopenWindow: h.reopenWindow,
      restartApp: h.restartApp,
    })
    const fire = goneHandler()
    fire(null, { id: 7, getType: () => 'window' }, { reason: 'crashed', exitCode: 1 })
    await vi.waitFor(() => expect(h.reopenWindow).toHaveBeenCalledTimes(1))
    fire(null, { id: 7, getType: () => 'window' }, { reason: 'crashed', exitCode: 1 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    fire(null, { id: 7, getType: () => 'window' }, { reason: 'crashed', exitCode: 1 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    // 第二次只剩「完整重启」，第三次直接放弃：窗口不会被反复重开
    expect(h.showMessageBox).toHaveBeenCalledTimes(2)
    expect(h.reopenWindow).toHaveBeenCalledTimes(1)
    expect(mod.isCrashLoopActive()).toBe(true)
  })
})
