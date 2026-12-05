/**
 * 退出路径判定（纯函数，主进程与单测共用，不依赖 electron）。
 *
 * 为什么要把「怎么退出的」单独判出来：同一个 `before-quit` 事件背后有四种完全不同的
 * 语义，只有用户自己发起的退出才值得弹确认——
 * - 系统关机 / 注销：弹窗会挡住关机，且系统随后会强杀进程，必须立刻收口；
 * - 主工作台 renderer 异常循环：没人能点弹窗，反复弹只会让界面一直闪；
 * - 托盘 / 关窗 / 菜单退出：用户在场，有任务就该先问一句。
 */
export type QuitTrigger = 'explicit' | 'tray' | 'window-close' | 'shutdown' | 'crash-loop'

/** 判定结果：confirm = 先弹原生确认；proceed = 直接走停止 → 持久化 → 退出 */
export type QuitDecision = 'confirm' | 'proceed'

export interface QuitSignals {
  /** 托盘菜单点了「退出」 */
  tray: boolean
  /** 关窗且没有被「关闭到托盘」拦下（此时关窗 = 真退出） */
  windowClose: boolean
  /** 系统关机 / 注销 / 重启（app session-end、powerMonitor shutdown） */
  shutdown: boolean
  /** 主工作台 renderer 正处在异常退出循环里 */
  crashLoop: boolean
}

/**
 * 把一堆布尔信号收敛成唯一一条退出路径。
 * 优先级按「谁最不可协商」排：系统关机 > 异常循环 > 关窗 > 托盘 > 兜底的主动退出。
 */
export function classifyQuitTrigger(signals: QuitSignals): QuitTrigger {
  if (signals.shutdown) return 'shutdown'
  if (signals.crashLoop) return 'crash-loop'
  if (signals.windowClose) return 'window-close'
  if (signals.tray) return 'tray'
  return 'explicit'
}

export interface QuitPathInput {
  trigger: QuitTrigger
  /** 宿主里确实还有在跑的东西 */
  hasActivity: boolean
  /** 本轮退出已经拿到用户确认（确认后重新 app.quit() 会二次进入 before-quit） */
  confirmed: boolean
}

/**
 * 只有「用户在场 + 确实有任务 + 还没确认过」才弹确认。
 * 无任务退出必须一路直通：每次退出都问一句会把「没事就关掉」变成骚扰。
 */
export function decideQuitPath(input: QuitPathInput): QuitDecision {
  if (input.trigger === 'shutdown' || input.trigger === 'crash-loop') return 'proceed'
  if (input.confirmed) return 'proceed'
  return input.hasActivity ? 'confirm' : 'proceed'
}
