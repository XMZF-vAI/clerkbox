/**
 * 内置浏览器「设备预览 + 导出」的纯逻辑：预设表、尺寸校验、按标签保存的视口选择、
 * 导出文件名与 IPC 入参校验。
 *
 * 渲染层（工具栏）与主进程（electron/browser-viewport.ts）共用这一份，主进程据此决定
 * 是否执行动作。这里刻意不 import electron / DOM，tests/browser-viewport.test.ts 直接单测。
 */

/** 自定义尺寸的边界：低于下限页面没法用，高于上限单张截图会大到写不动 */
export const BROWSER_VIEWPORT_MIN_EDGE = 240
export const BROWSER_VIEWPORT_MAX_EDGE = 3840
/** 设备像素比边界：预览要真实（1x）也要清晰（3x），再高只会让截图体积失控 */
export const BROWSER_VIEWPORT_MIN_DPR = 1
export const BROWSER_VIEWPORT_MAX_DPR = 3

export type BrowserViewportPresetId = 'desktop' | 'tablet' | 'phone' | 'small-phone'

export interface BrowserViewportPreset {
  id: BrowserViewportPresetId
  /** i18n key：预设名走翻译，工具栏不写死文案 */
  labelKey: string
  width: number
  height: number
  devicePixelRatio: number
  mobile: boolean
}

/**
 * 设备预设。尺寸是 **CSS 视口**（媒体查询按它匹配），devicePixelRatio 是设备像素比，
 * 两者与页面缩放无关 —— 页面缩放属于用户设置，预览不得改它。
 */
export const BROWSER_VIEWPORT_PRESETS: readonly BrowserViewportPreset[] = [
  { id: 'desktop', labelKey: 'workbench.browserViewportDesktop', width: 1280, height: 800, devicePixelRatio: 1, mobile: false },
  { id: 'tablet', labelKey: 'workbench.browserViewportTablet', width: 768, height: 1024, devicePixelRatio: 2, mobile: true },
  { id: 'phone', labelKey: 'workbench.browserViewportPhone', width: 390, height: 844, devicePixelRatio: 3, mobile: true },
  { id: 'small-phone', labelKey: 'workbench.browserViewportSmallPhone', width: 360, height: 640, devicePixelRatio: 2, mobile: true },
]

export interface BrowserViewportEmulation {
  width: number
  height: number
  devicePixelRatio: number
  mobile: boolean
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function browserViewportPreset(id: unknown): BrowserViewportPreset | null {
  if (typeof id !== 'string') return null
  return BROWSER_VIEWPORT_PRESETS.find((preset) => preset.id === id) ?? null
}

export type BrowserViewportSizeResult =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: 'invalid' | 'out_of_range' }

/** 自定义宽高校验：非有限数一律拒绝（不猜用户想填什么），越界也拒绝而不是悄悄夹紧 */
export function validateBrowserViewportSize(width: unknown, height: unknown): BrowserViewportSizeResult {
  if (!isFiniteNumber(width) || !isFiniteNumber(height)) return { ok: false, reason: 'invalid' }
  const w = Math.round(width)
  const h = Math.round(height)
  if (w < BROWSER_VIEWPORT_MIN_EDGE || w > BROWSER_VIEWPORT_MAX_EDGE) return { ok: false, reason: 'out_of_range' }
  if (h < BROWSER_VIEWPORT_MIN_EDGE || h > BROWSER_VIEWPORT_MAX_EDGE) return { ok: false, reason: 'out_of_range' }
  return { ok: true, width: w, height: h }
}

export type BrowserViewportSelectionId = BrowserViewportPresetId | 'custom'

/** 某个标签当前选中的预览：null = 恢复默认（铺满面板的完整视图） */
export interface BrowserViewportSelection {
  id: BrowserViewportSelectionId
  width: number
  height: number
}

export function presetSelection(id: unknown): BrowserViewportSelection | null {
  const preset = browserViewportPreset(id)
  return preset ? { id: preset.id, width: preset.width, height: preset.height } : null
}

export function customSelection(width: unknown, height: unknown): BrowserViewportSelection | null {
  const size = validateBrowserViewportSize(width, height)
  return size.ok ? { id: 'custom', width: size.width, height: size.height } : null
}

/** 选择 → 要下发给 guest 的设备指标；null 表示清除模拟 */
export function emulationForSelection(selection: BrowserViewportSelection | null): BrowserViewportEmulation | null {
  if (!selection) return null
  const preset = browserViewportPreset(selection.id)
  return {
    width: selection.width,
    height: selection.height,
    devicePixelRatio: preset?.devicePixelRatio ?? 1,
    mobile: preset?.mobile ?? false,
  }
}

const MAX_TAB_ID_LENGTH = 128

export function isBrowserViewportTabId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TAB_ID_LENGTH
}

export interface BrowserViewportTabStore {
  get: (tabId: string) => BrowserViewportSelection | null
  /** 传 null = 恢复默认并忘掉这个标签的记录 */
  set: (tabId: string, selection: BrowserViewportSelection | null) => void
  remove: (tabId: string) => void
  clear: () => void
  size: () => number
}

/** 标签关掉不会通知这里，所以按「最近写入优先」淘汰，避免无限增长 */
export const BROWSER_VIEWPORT_MAX_TABS = 64

export function createBrowserViewportTabStore(maxTabs: number = BROWSER_VIEWPORT_MAX_TABS): BrowserViewportTabStore {
  const tabs = new Map<string, BrowserViewportSelection>()
  return {
    get(tabId) {
      if (!isBrowserViewportTabId(tabId)) return null
      return tabs.get(tabId) ?? null
    },
    set(tabId, selection) {
      if (!isBrowserViewportTabId(tabId)) return
      tabs.delete(tabId)
      if (selection) tabs.set(tabId, selection)
      while (tabs.size > Math.max(1, maxTabs)) {
        const oldest = tabs.keys().next()
        if (oldest.done) break
        tabs.delete(oldest.value)
      }
    },
    remove(tabId) {
      tabs.delete(tabId)
    },
    clear() {
      tabs.clear()
    },
    size() {
      return tabs.size
    },
  }
}

/** 渲染层共用的那份：标签 id → 视口选择，切会话/切标签回来还能恢复 */
export const browserViewportTabs = createBrowserViewportTabStore()

export type BrowserExportKind = 'png' | 'pdf'

/** 默认文件名：page-2026-12-04.png / page-2026-12-04.pdf（按本地日期，用户看到的就是今天） */
export function browserExportFileName(kind: BrowserExportKind, now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return `page-${stamp}.${kind}`
}

/**
 * 保存对话框结果 → 落盘目标。
 * 取消（canceled）或没有路径一律 null：调用方据此什么都不写、不留临时文件。
 */
export function resolveBrowserExportTarget(
  result: { canceled?: boolean; filePath?: string } | null | undefined,
): string | null {
  if (!result || result.canceled === true) return null
  const filePath = typeof result.filePath === 'string' ? result.filePath.trim() : ''
  return filePath ? filePath : null
}

export type BrowserViewportAction =
  | { action: 'setViewport'; guestId: number; viewport: BrowserViewportEmulation | null }
  | { action: 'capturePng'; guestId: number; title?: string }
  | { action: 'exportPdf'; guestId: number; title?: string }

export type BrowserViewportErrorCode = 'invalid_request' | 'guest_unavailable' | 'not_available' | 'failed'

export interface BrowserViewportActionResult {
  ok: boolean
  /** 用户在保存对话框里按了取消：什么都没写 */
  canceled?: boolean
  path?: string
  viewport?: BrowserViewportEmulation | null
  error?: { code: BrowserViewportErrorCode; message: string }
}

const BROWSER_VIEWPORT_ACTIONS = ['setViewport', 'capturePng', 'exportPdf'] as const
const MAX_DIALOG_TITLE_LENGTH = 120

function parseGuestId(value: unknown): number | null {
  if (!isFiniteNumber(value) || !Number.isInteger(value) || value <= 0) return null
  return value
}

function parseEmulation(value: unknown): { ok: true; viewport: BrowserViewportEmulation | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, viewport: null }
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false }
  const raw = value as Record<string, unknown>
  const size = validateBrowserViewportSize(raw.width, raw.height)
  if (!size.ok) return { ok: false }
  const dpr = isFiniteNumber(raw.devicePixelRatio) ? raw.devicePixelRatio : 1
  if (dpr < BROWSER_VIEWPORT_MIN_DPR || dpr > BROWSER_VIEWPORT_MAX_DPR) return { ok: false }
  return {
    ok: true,
    viewport: { width: size.width, height: size.height, devicePixelRatio: dpr, mobile: raw.mobile === true },
  }
}

function parseDialogTitle(value: unknown): { ok: true; title?: string } | { ok: false } {
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== 'string') return { ok: false }
  const title = value.trim()
  if (!title || title.length > MAX_DIALOG_TITLE_LENGTH || /[\u0000-\u001f]/.test(title)) return { ok: false }
  return { ok: true, title }
}

/**
 * 入参白名单：只有三个动作，其余（含任意脚本执行、导航、cookie 读取）一律拒绝。
 * 主进程只按这里解析出来的形状执行，不透传调用方给的任何其它字段。
 */
export function parseBrowserViewportAction(
  input: unknown,
): { ok: true; value: BrowserViewportAction } | { ok: false; message: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: 'Browser viewport request must be an object.' }
  }
  const raw = input as Record<string, unknown>
  const action = raw.action
  if (typeof action !== 'string' || !(BROWSER_VIEWPORT_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, message: `Unknown browser viewport action "${String(action)}".` }
  }
  const guestId = parseGuestId(raw.guestId)
  if (guestId === null) return { ok: false, message: 'Browser viewport request needs a valid guest id.' }

  if (action === 'setViewport') {
    const emulation = parseEmulation(raw.viewport)
    if (!emulation.ok) return { ok: false, message: 'Invalid viewport size for the device preview.' }
    return { ok: true, value: { action, guestId, viewport: emulation.viewport } }
  }

  const title = parseDialogTitle(raw.title)
  if (!title.ok) return { ok: false, message: 'Invalid save dialog title.' }
  return { ok: true, value: title.title ? { action: action as 'capturePng' | 'exportPdf', guestId, title: title.title } : { action: action as 'capturePng' | 'exportPdf', guestId } }
}
