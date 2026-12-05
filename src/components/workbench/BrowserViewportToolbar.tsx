import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react'
import { Camera, FileDown, Monitor } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import {
  BROWSER_VIEWPORT_MAX_EDGE,
  BROWSER_VIEWPORT_MIN_EDGE,
  BROWSER_VIEWPORT_PRESETS,
  browserViewportTabs,
  customSelection,
  emulationForSelection,
  presetSelection,
  type BrowserViewportSelection,
  type BrowserViewportSelectionId,
} from '../../lib/browser-viewport'
import { guestIdOf, useBrowserPageExport, type BrowserViewportNotice, type ExportableWebview } from './useBrowserPageExport'

/**
 * 从 DOM 反查这个面板属于哪个工作台标签。
 *
 * WorkbenchPanel 没有把 tab.id 传给浏览器面板，而视口要**按标签**保存（切标签 / 切会话回来要恢复）。
 * 标签按钮上就写着 `data-panel-tab`，面板容器用 aria-labelledby 指着它 —— 顺着这条现成的
 * 无障碍关系取，比在渲染层再复制一份标签表可靠。
 */
export function useWorkbenchTabId(rootRef: RefObject<HTMLElement | null>): string | null {
  const [tabId, setTabId] = useState<string | null>(null)
  useEffect(() => {
    const panel = rootRef.current?.closest('[role="tabpanel"]')
    const labelledBy = panel?.getAttribute('aria-labelledby')
    const tab = labelledBy ? document.getElementById(labelledBy) : null
    setTabId(tab?.getAttribute('data-panel-tab') ?? null)
  }, [rootRef])
  return tabId
}

type Mode = BrowserViewportSelectionId | 'full'

/**
 * 浏览器标签工具栏：设备预览（预设 + 自定义尺寸）与页面导出（PNG / PDF）。
 *
 * 视口选择按标签存进 browserViewportTabs：切标签、切会话再回来都能恢复；「恢复桌面」把这一页
 * 退回铺满面板的完整视图。设备指标由主进程下发到 guest（见 electron/browser-viewport.ts），
 * 页面导航后由主进程重新应用，这里只负责 guest 重新挂载（面板重挂载）时补发一次。
 */
export default function BrowserViewportToolbar({
  tabId,
  webviewRef,
  vibe,
  allowViewport = true,
}: {
  tabId: string | null
  webviewRef: RefObject<ExportableWebview | null>
  vibe?: boolean
  /** Agent 浏览器由模型驱动：视口归 AI（改了会让它手上的坐标失效），只给导出 */
  allowViewport?: boolean
}) {
  const { t } = useTranslation()
  const selectId = useId()
  const widthId = useId()
  const heightId = useId()
  const [selection, setSelection] = useState<BrowserViewportSelection | null>(null)
  const [mode, setMode] = useState<Mode>('full')
  const [customWidth, setCustomWidth] = useState('390')
  const [customHeight, setCustomHeight] = useState('844')
  const [notice, setNotice] = useState<BrowserViewportNotice | null>(null)
  const selectionRef = useRef<BrowserViewportSelection | null>(null)
  const { busy, exportPng, exportPdf } = useBrowserPageExport(webviewRef, setNotice)

  const apply = useCallback(async (next: BrowserViewportSelection | null, silent = false) => {
    const guestId = guestIdOf(webviewRef.current)
    if (guestId === null) {
      if (!silent) setNotice({ key: 'workbench.browserViewportGuestMissing' })
      return
    }
    const result = await ipc.browserViewportAction({ action: 'setViewport', guestId, viewport: emulationForSelection(next) })
    if (!result.ok) {
      if (silent) return
      setNotice(result.error?.code === 'not_available'
        ? { key: 'workbench.browserExportUnavailable' }
        : { key: 'workbench.browserViewportFailed', vars: { message: result.error?.message ?? '' } })
      return
    }
    selectionRef.current = next
    setSelection(next)
    if (tabId) browserViewportTabs.set(tabId, next)
    setNotice(null)
  }, [tabId, webviewRef])

  // 标签换了（会话切换后同一标签重建）→ 读回这个标签自己的选择并重新下发
  useEffect(() => {
    const stored = tabId ? browserViewportTabs.get(tabId) : null
    selectionRef.current = stored
    setSelection(stored)
    setMode(stored?.id ?? 'full')
    if (stored) {
      setCustomWidth(String(stored.width))
      setCustomHeight(String(stored.height))
      void apply(stored, true)
    }
  }, [apply, tabId])

  // guest 重新挂载（面板重挂载 / 首次就绪）后补发一次；主进程负责页面导航后的重放
  useEffect(() => {
    const webview = webviewRef.current
    if (!webview) return
    const reapply = () => {
      const current = selectionRef.current
      if (current) void apply(current, true)
    }
    webview.addEventListener('dom-ready', reapply)
    reapply()
    return () => webview.removeEventListener('dom-ready', reapply)
  }, [apply, webviewRef])

  const onModeChange = (value: string) => {
    if (value === 'full') {
      setMode('full')
      void apply(null)
      return
    }
    if (value === 'custom') {
      // 先让用户填尺寸，点「应用」才下发：半截的宽高不该真的作用到页面上
      setMode('custom')
      return
    }
    const next = presetSelection(value)
    if (!next) return
    setMode(next.id)
    setCustomWidth(String(next.width))
    setCustomHeight(String(next.height))
    void apply(next)
  }

  const applyCustom = () => {
    const next = customSelection(Number(customWidth), Number(customHeight))
    if (!next) {
      setNotice({ key: 'workbench.browserViewportInvalid', vars: { min: String(BROWSER_VIEWPORT_MIN_EDGE), max: String(BROWSER_VIEWPORT_MAX_EDGE) } })
      return
    }
    setMode('custom')
    void apply(next)
  }

  const iconBtn = `md-focus flex h-7 w-7 shrink-0 items-center justify-center rounded-md3-sm transition-colors disabled:opacity-30 ${
    vibe ? 'text-white/70 hover:bg-white/10 hover:text-white' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'
  }`
  const field = `h-7 rounded-md3-sm border px-1.5 text-ui-xs outline-none ${
    vibe ? 'border-white/10 bg-white/10 text-white' : 'border-dark-onSurfaceVariant/15 bg-dark-surface text-dark-onSurface'
  }`

  return (
    <div className="flex flex-wrap items-center gap-1">
      {allowViewport && (
        <>
          <label htmlFor={selectId} className="sr-only">{t('workbench.browserViewport')}</label>
          <select id={selectId} className={field} value={mode} onChange={(event) => onModeChange(event.target.value)}>
            <option value="full">{t('workbench.browserViewportFull')}</option>
            {BROWSER_VIEWPORT_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>{t(preset.labelKey)}</option>
            ))}
            <option value="custom">{t('workbench.browserViewportCustom')}</option>
          </select>
          {mode === 'custom' && (
            <>
              <label htmlFor={widthId} className="sr-only">{t('workbench.browserViewportWidth')}</label>
              <input
                id={widthId}
                className={`${field} w-16`}
                inputMode="numeric"
                value={customWidth}
                onChange={(event) => setCustomWidth(event.target.value)}
              />
              <span aria-hidden className="text-ui-xs opacity-60">×</span>
              <label htmlFor={heightId} className="sr-only">{t('workbench.browserViewportHeight')}</label>
              <input
                id={heightId}
                className={`${field} w-16`}
                inputMode="numeric"
                value={customHeight}
                onChange={(event) => setCustomHeight(event.target.value)}
              />
              <button
                type="button"
                className={`md-focus h-7 shrink-0 rounded-md3-sm px-2 text-ui-xs transition-colors ${
                  vibe ? 'text-white/70 hover:bg-white/10 hover:text-white' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'
                }`}
                onClick={applyCustom}
              >
                {t('workbench.browserViewportApply')}
              </button>
            </>
          )}
          <button
            type="button"
            className={iconBtn}
            disabled={!selection}
            onClick={() => void apply(null)}
            aria-label={t('workbench.browserViewportReset')}
            title={t('workbench.browserViewportReset')}
          >
            <Monitor size={14} />
          </button>
        </>
      )}

      <button type="button" className={iconBtn} disabled={busy} onClick={() => void exportPng()} aria-label={t('workbench.browserExportPng')} title={t('workbench.browserExportPng')}>
        <Camera size={14} />
      </button>
      <button type="button" className={iconBtn} disabled={busy} onClick={() => void exportPdf()} aria-label={t('workbench.browserExportPdf')} title={t('workbench.browserExportPdf')}>
        <FileDown size={14} />
      </button>

      {notice && (
        <span role="status" className={`min-w-0 truncate text-ui-xs ${vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'}`}>
          {t(notice.key, notice.vars)}
        </span>
      )}
    </div>
  )
}
