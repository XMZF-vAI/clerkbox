/**
 * 内置浏览器的设备预览与导出（视口 / PNG / PDF）。
 *
 * 三条硬约束：
 *  1. 只操作**调用窗口已登记**的 guest（见 agent-browser.ts 的 attachedGuests）。取不到就按
 *     失败返回，绝不去 webContents.getAllWebContents() 里全局捞一个回来。
 *  2. 只暴露三个动作：setViewport / capturePng / exportPdf。没有脚本执行、导航、cookie/存储读取入口。
 *  3. 落盘路径只能来自桌面保存对话框；用户取消就什么都不写、不留临时文件。
 *
 * 视口用 CDP 的 Emulation.setDeviceMetricsOverride 落到 guest 上：改的是 **CSS 视口 + 设备像素比**，
 * 所以 CSS 断点真的会按预设匹配。页面缩放（setZoomFactor / setPageScaleFactor）一律不碰，
 * 预览撤掉后用户的缩放原样保留。
 */
import { BrowserWindow, dialog, type WebContents } from 'electron'
import * as fs from 'fs'
import { resolveGuestForHost } from './agent-browser'
import {
  browserExportFileName,
  parseBrowserViewportAction,
  resolveBrowserExportTarget,
  type BrowserExportKind,
  type BrowserViewportActionResult,
  type BrowserViewportEmulation,
} from '../src/lib/browser-viewport'

/** CDP 调用超时兜底：页面卡死时不能让主进程永久挂住一条 IPC */
const COMMAND_TIMEOUT_MS = 20_000

interface GuestViewportBinding {
  emulation: BrowserViewportEmulation | null
  reapply: () => void
  detach: () => void
}

/** guest id → 当前预览绑定。guest 销毁时必须一并清掉，否则残留绑定会落到之后新建的 guest 上 */
const bindings = new Map<number, GuestViewportBinding>()
/** 由本模块自己 attach 的 debugger：只有自己挂的才能自己摘（Agent 浏览器那条会话属于 agent-browser） */
const ownedDebuggers = new Set<number>()

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

async function sendCommand<T>(guest: WebContents, method: string, params?: Record<string, unknown>): Promise<T> {
  // 已附着就直接复用：重复 attach 会抛，而 Agent 浏览器的会话是别人挂的，不能抢
  if (!guest.debugger.isAttached()) {
    guest.debugger.attach('1.3')
    ownedDebuggers.add(guest.id)
  }
  return withTimeout(
    guest.debugger.sendCommand(method as never, params as never) as Promise<T>,
    COMMAND_TIMEOUT_MS,
    `CDP ${method} timed out after ${COMMAND_TIMEOUT_MS}ms`,
  )
}

async function applyEmulation(guest: WebContents, emulation: BrowserViewportEmulation | null): Promise<void> {
  if (!emulation) {
    await sendCommand(guest, 'Emulation.clearDeviceMetricsOverride')
    return
  }
  await sendCommand(guest, 'Emulation.setDeviceMetricsOverride', {
    width: emulation.width,
    height: emulation.height,
    deviceScaleFactor: emulation.devicePixelRatio,
    mobile: emulation.mobile,
    screenWidth: emulation.width,
    screenHeight: emulation.height,
  })
}

function bindViewport(guest: WebContents, emulation: BrowserViewportEmulation | null): void {
  const existing = bindings.get(guest.id)
  if (existing) {
    existing.emulation = emulation
    return
  }
  const binding: GuestViewportBinding = { emulation, reapply: () => {}, detach: () => {} }
  // 导航可能换渲染进程，设备指标跟着丢；每次落定后重发一遍，保证预览跨页面导航仍然生效
  binding.reapply = () => {
    if (!binding.emulation) return
    void applyEmulation(guest, binding.emulation).catch((err) => {
      console.error('[browser-viewport] re-apply after navigation failed:', err)
    })
  }
  guest.on('did-navigate', binding.reapply)
  guest.on('did-navigate-in-page', binding.reapply)
  guest.on('did-finish-load', binding.reapply)
  binding.detach = () => {
    guest.removeListener('did-navigate', binding.reapply)
    guest.removeListener('did-navigate-in-page', binding.reapply)
    guest.removeListener('did-finish-load', binding.reapply)
  }
  bindings.set(guest.id, binding)
  guest.once('destroyed', () => {
    binding.detach()
    bindings.delete(guest.id)
    ownedDebuggers.delete(guest.id)
  })
}

/** 恢复桌面：撤掉重放监听，并把自己挂的 debugger 摘掉（Agent 浏览器那条会话不是我们挂的，不碰） */
function unbindViewport(guest: WebContents): void {
  const binding = bindings.get(guest.id)
  if (binding) {
    binding.detach()
    bindings.delete(guest.id)
  }
  if (ownedDebuggers.delete(guest.id) && !guest.isDestroyed() && guest.debugger.isAttached()) {
    try {
      guest.debugger.detach()
    } catch {
      // guest 已经在销毁路上：摘不掉也无妨
    }
  }
}

async function capturePng(guest: WebContents): Promise<Buffer> {
  // CDP 截图按模拟后的视口与 DPR 出图；拿不到 CDP 时退回宿主合成（guest 销毁等极端时序）
  const shot = await sendCommand<{ data?: string }>(guest, 'Page.captureScreenshot', { format: 'png' }).catch(() => null)
  if (shot?.data) return Buffer.from(shot.data, 'base64')
  const image = await guest.capturePage()
  if (image.isEmpty()) throw new Error('The page produced an empty screenshot.')
  return image.toPNG()
}

async function printPdf(guest: WebContents): Promise<Buffer> {
  const binding = bindings.get(guest.id)
  const emulation = binding?.emulation ?? null
  // 打印布局不能被屏幕模拟的 CSS 视口夹住：先摘掉设备指标，按 print 媒体出 PDF，再装回去
  if (emulation) await applyEmulation(guest, null).catch(() => undefined)
  try {
    const pdf = await sendCommand<{ data?: string }>(guest, 'Page.printToPDF', {
      printBackground: true,
      preferCSSPageSize: true,
    })
    if (!pdf?.data) throw new Error('The page produced an empty PDF.')
    return Buffer.from(pdf.data, 'base64')
  } finally {
    if (emulation) await applyEmulation(guest, emulation).catch(() => undefined)
  }
}

async function exportPage(
  sender: WebContents,
  guest: WebContents,
  action: { action: 'capturePng' | 'exportPdf'; title?: string },
): Promise<BrowserViewportActionResult> {
  const win = BrowserWindow.fromWebContents(sender)
  if (!win || win.isDestroyed()) {
    return { ok: false, error: { code: 'not_available', message: 'No desktop window is available to show the save dialog.' } }
  }
  const kind: BrowserExportKind = action.action === 'capturePng' ? 'png' : 'pdf'
  const result = await dialog.showSaveDialog(win, {
    ...(action.title ? { title: action.title } : {}),
    defaultPath: browserExportFileName(kind),
    filters: [{ name: kind.toUpperCase(), extensions: [kind] }],
  })
  const target = resolveBrowserExportTarget(result)
  // 取消：不截、不写、不建临时文件
  if (!target) return { ok: true, canceled: true }
  try {
    const data = action.action === 'capturePng' ? await capturePng(guest) : await printPdf(guest)
    fs.writeFileSync(target, data)
    return { ok: true, path: target }
  } finally {
    // 这一页没有预览绑定时，导出用的 debugger 是临时挂的，用完就摘
    if (!bindings.has(guest.id) && ownedDebuggers.has(guest.id) && !guest.isDestroyed() && guest.debugger.isAttached()) {
      try {
        guest.debugger.detach()
      } catch {
        // guest 已在销毁：忽略
      }
      ownedDebuggers.delete(guest.id)
    }
  }
}

/** IPC 入口。event 为 null 表示远程 / WebUI 调用：没有窗口就没有 guest 归属，也没有保存对话框可弹。 */
export async function runBrowserViewportAction(
  event: Electron.IpcMainInvokeEvent | null,
  request: unknown,
): Promise<BrowserViewportActionResult> {
  if (!event || !event.sender || event.sender.isDestroyed()) {
    return {
      ok: false,
      error: { code: 'not_available', message: 'Device preview and export are only available in the desktop window.' },
    }
  }
  const parsed = parseBrowserViewportAction(request)
  if (!parsed.ok) return { ok: false, error: { code: 'invalid_request', message: parsed.message } }

  const action = parsed.value
  const guest = resolveGuestForHost(event.sender.id, action.guestId)
  if (!guest) {
    return {
      ok: false,
      error: { code: 'guest_unavailable', message: 'This page is no longer available. Reopen the browser tab and try again.' },
    }
  }

  try {
    if (action.action === 'setViewport') {
      await applyEmulation(guest, action.viewport)
      if (action.viewport) bindViewport(guest, action.viewport)
      else unbindViewport(guest)
      return { ok: true, viewport: action.viewport }
    }
    return await exportPage(event.sender, guest, action)
  } catch (err) {
    return { ok: false, error: { code: 'failed', message: err instanceof Error ? err.message : String(err) } }
  }
}
