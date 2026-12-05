/**
 * 主工作台 renderer 异常退出的原生操作入口（主进程）。
 *
 * 判定与防循环策略在 src/lib/crash-recovery.ts（纯函数），这里只负责：
 * - 把 render-process-gone 归类成「主工作台窗口」还是「浏览器 guest」；
 * - 只对前者弹原生入口，且把「重开窗口」与「完整重启」分成两个明确动作；
 * - guest 崩溃一律不弹：它由浏览器面板按标签自己恢复。
 */
import { app, dialog, type BrowserWindow } from 'electron'
import i18n from '../src/i18n'
import { handlerRegistry } from './webui-server'
import {
  CrashRecoveryGuard,
  classifyCrashTarget,
  isAbnormalRendererExit,
  type CrashDecision,
} from '../src/lib/crash-recovery'
import { isQuitPipelineStarted, markQuitConfirmed } from './quit-confirmation'

export interface CrashRecoveryDeps {
  getMainWindow: () => BrowserWindow | null
  /** 重开主工作台窗口（保留宿主里还在跑的任务） */
  reopenWindow: () => void
  /** 完整重启：先走既有退出收口流程，再 relaunch */
  restartApp: () => void
}

const guard = new CrashRecoveryGuard()

let deps: CrashRecoveryDeps | null = null
let promptOpen = false
let recovering = false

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

function t(key: string): string {
  return i18n.t(key, { lng: appLanguage() })
}

export function isCrashLoopActive(): boolean {
  return guard.isCrashLoop(Date.now())
}

/** 崩溃恢复期间重建窗口时不能让 window-all-closed 把应用带走 */
export function isCrashRecoveryActive(): boolean {
  return recovering
}

export function resetCrashRecovery(): void {
  guard.reset()
}

async function promptRecovery(decision: CrashDecision): Promise<void> {
  const buttons: string[] = decision.actions.map((action) =>
    action === 'reopen-window' ? t('crashRecovery.reopenWindow') : t('crashRecovery.fullRestart'),
  )
  buttons.push(t('crashRecovery.cancel'))
  const options: Electron.MessageBoxOptions = {
    type: 'error',
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
    title: t('crashRecovery.title'),
    message: t('crashRecovery.message'),
    detail: t('crashRecovery.detail'),
  }
  const win = deps?.getMainWindow() ?? null
  let response = buttons.length - 1
  try {
    const result = win && !win.isDestroyed()
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options)
    response = result.response
  } catch (error) {
    console.error('[crash] recovery dialog failed:', error)
    return
  }

  const action = decision.actions[response]
  if (action === 'reopen-window') {
    guard.noteReopen(Date.now())
    recovering = true
    try {
      deps?.reopenWindow()
    } finally {
      recovering = false
    }
    return
  }
  if (action === 'full-restart') {
    // 用户已经明确选了重启：退出收口流程不再重复弹确认
    markQuitConfirmed()
    deps?.restartApp()
  }
}

export function installCrashRecovery(crashDeps: CrashRecoveryDeps): void {
  deps = crashDeps
  app.on('render-process-gone', (_event, webContents, details) => {
    const win = deps?.getMainWindow() ?? null
    const isMainWorkbench = !!win && !win.isDestroyed() && win.webContents.id === webContents.id
    const target = classifyCrashTarget(isMainWorkbench, webContents.getType())
    const abnormal = isAbnormalRendererExit(details.reason)
    const decision = guard.record(target, Date.now(), abnormal)
    console.error(
      `[crash] renderer gone: target=${target} reason=${details.reason} exitCode=${details.exitCode} ` +
        `offer=${decision.offerAction} actions=${decision.actions.join(',')} loop=${decision.crashLoop} why=${decision.reason}`,
    )
    if (!decision.offerAction || promptOpen || isQuitPipelineStarted()) return
    promptOpen = true
    void promptRecovery(decision).finally(() => { promptOpen = false })
  })
}
