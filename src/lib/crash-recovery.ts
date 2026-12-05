/**
 * 主工作台 renderer 异常退出的恢复策略（纯函数）。
 *
 * 三条约束同时成立才算做对：
 * 1. 只有主工作台 renderer 的异常退出给原生操作入口；浏览器 guest 崩溃留给对应标签恢复，
 *    主进程不该为一个 <webview> 弹全应用级别的框；
 * 2. 入口必须区分「重开窗口」与「完整重启」——前者保留宿主里还在跑的任务，后者才是真重启；
 * 3. 异常循环不能变成无限重开：每次重开都会把上次的会话重新恢复一遍，
 *    反复重开等于让同一个对话在屏幕上反复闪出。
 */
export type CrashTarget = 'main-window' | 'guest'
export type RecoveryAction = 'reopen-window' | 'full-restart'

export interface CrashRecoveryOptions {
  /** 判定「异常循环」的时间窗 */
  windowMs: number
  /** 时间窗内最多允许重开窗口几次，超过后只给完整重启 */
  maxReopens: number
  /** 时间窗内主窗口异常退出达到该次数即判定为异常循环：不再给任何入口 */
  loopLimit: number
}

export const DEFAULT_CRASH_RECOVERY_OPTIONS: CrashRecoveryOptions = {
  windowMs: 60_000,
  maxReopens: 1,
  loopLimit: 3,
}

export interface CrashDecision {
  target: CrashTarget
  /** 是否属于「异常退出」（clean-exit 不算） */
  abnormal: boolean
  /** 是否弹原生操作入口 */
  offerAction: boolean
  /** 可选动作；异常循环时为空 */
  actions: RecoveryAction[]
  crashLoop: boolean
  reason: string
}

const CLEAN_EXIT_REASONS = new Set(['clean-exit'])

export function isAbnormalRendererExit(reason: string | undefined | null): boolean {
  return typeof reason === 'string' && reason.length > 0 && !CLEAN_EXIT_REASONS.has(reason)
}

/**
 * 只有「主工作台窗口自身的 webContents」算 main-window。
 * `<webview>` guest 的 getType() 是 'webview'，浏览器面板 / Agent 浏览器都是这一档。
 */
export function classifyCrashTarget(isMainWorkbenchWebContents: boolean, webContentsType: string | undefined): CrashTarget {
  return isMainWorkbenchWebContents && webContentsType === 'window' ? 'main-window' : 'guest'
}

export class CrashRecoveryGuard {
  private readonly crashes: number[] = []
  private reopens = 0

  constructor(private readonly options: CrashRecoveryOptions = DEFAULT_CRASH_RECOVERY_OPTIONS) {}

  private prune(now: number): void {
    const cutoff = now - this.options.windowMs
    while (this.crashes.length > 0 && (this.crashes[0] as number) < cutoff) this.crashes.shift()
    if (this.crashes.length === 0) this.reopens = 0
  }

  /** 时间窗内的主窗口异常退出次数 */
  crashCount(now: number): number {
    this.prune(now)
    return this.crashes.length
  }

  isCrashLoop(now: number): boolean {
    return this.crashCount(now) >= this.options.loopLimit
  }

  /** 时间窗内是否还允许重开窗口（重开一次就把对话再恢复一遍，不能无限次） */
  canReopen(now: number): boolean {
    this.prune(now)
    return this.reopens < this.options.maxReopens && this.crashes.length < this.options.loopLimit
  }

  noteReopen(now: number): void {
    this.prune(now)
    this.reopens += 1
  }

  record(target: CrashTarget, now: number, abnormal = true): CrashDecision {
    if (!abnormal) {
      return { target, abnormal: false, offerAction: false, actions: [], crashLoop: false, reason: 'clean-exit' }
    }
    if (target === 'guest') {
      return { target, abnormal: true, offerAction: false, actions: [], crashLoop: false, reason: 'guest-tab-recovery' }
    }

    this.prune(now)
    this.crashes.push(now)
    const count = this.crashes.length

    if (count >= this.options.loopLimit) {
      return {
        target,
        abnormal: true,
        offerAction: false,
        actions: [],
        crashLoop: true,
        reason: 'crash-loop',
      }
    }

    if (this.reopens >= this.options.maxReopens) {
      return {
        target,
        abnormal: true,
        offerAction: true,
        actions: ['full-restart'],
        crashLoop: false,
        reason: 'reopen-exhausted',
      }
    }

    return {
      target,
      abnormal: true,
      offerAction: true,
      actions: ['reopen-window', 'full-restart'],
      crashLoop: false,
      reason: 'recoverable',
    }
  }

  reset(): void {
    this.crashes.length = 0
    this.reopens = 0
  }
}
