import { useCallback, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import type { BrowserViewportActionResult } from '../../lib/browser-viewport'

/** 导出只需要 webview 的 guest id；其余能力各面板自己声明 */
export interface ExportableWebview extends HTMLElement {
  getWebContentsId?: () => number
}

/** guest 还没挂上时 getWebContentsId 会抛，按「暂时没有 guest」处理而不是让工具栏炸掉 */
export function guestIdOf(webview: ExportableWebview | null): number | null {
  if (!webview || typeof webview.getWebContentsId !== 'function') return null
  try {
    const id = webview.getWebContentsId()
    return Number.isInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

/** 工具栏上要显示的一句话：key 走 i18n，vars 是插值 */
export interface BrowserViewportNotice {
  key: string
  vars?: Record<string, string>
}

type Translate = (key: string, vars?: Record<string, string>) => string

export function describeBrowserViewportResult(
  result: BrowserViewportActionResult,
  t: Translate,
): BrowserViewportNotice | null {
  if (result.ok) return result.canceled ? null : { key: 'workbench.browserExportSaved', vars: { path: result.path ?? '' } }
  if (result.error?.code === 'not_available') return { key: 'workbench.browserExportUnavailable' }
  if (result.error?.code === 'guest_unavailable') return { key: 'workbench.browserViewportGuestMissing' }
  return { key: 'workbench.browserExportFailed', vars: { message: result.error?.message ?? '' } }
}

/**
 * 页面导出（PNG 截图 / PDF）。
 *
 * 目标路径由主进程弹桌面保存对话框决定：这里只发动作，取消与失败都由主进程回执，
 * 渲染层不碰文件系统，也就不会在用户取消时留下任何临时文件。
 */
export function useBrowserPageExport(
  webviewRef: RefObject<ExportableWebview | null>,
  onNotice: (notice: BrowserViewportNotice | null) => void,
): {
  busy: boolean
  exportPng: () => Promise<void>
  exportPdf: () => Promise<void>
} {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)

  const run = useCallback(async (action: 'capturePng' | 'exportPdf') => {
    const guestId = guestIdOf(webviewRef.current)
    if (guestId === null) {
      onNotice({ key: 'workbench.browserViewportGuestMissing' })
      return
    }
    setBusy(true)
    try {
      const title = t(action === 'capturePng' ? 'workbench.browserExportPng' : 'workbench.browserExportPdf')
      const result = await ipc.browserViewportAction({ action, guestId, title })
      onNotice(describeBrowserViewportResult(result, t as unknown as Translate))
    } catch (err) {
      onNotice({ key: 'workbench.browserExportFailed', vars: { message: err instanceof Error ? err.message : String(err) } })
    } finally {
      setBusy(false)
    }
  }, [onNotice, t, webviewRef])

  return {
    busy,
    exportPng: useCallback(() => run('capturePng'), [run]),
    exportPdf: useCallback(() => run('exportPdf'), [run]),
  }
}
