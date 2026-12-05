import { describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import {
  BROWSER_VIEWPORT_MAX_EDGE,
  BROWSER_VIEWPORT_MIN_EDGE,
  BROWSER_VIEWPORT_PRESETS,
  browserExportFileName,
  browserViewportPreset,
  browserViewportTabs,
  createBrowserViewportTabStore,
  customSelection,
  emulationForSelection,
  isBrowserViewportTabId,
  parseBrowserViewportAction,
  presetSelection,
  resolveBrowserExportTarget,
  validateBrowserViewportSize,
} from '../src/lib/browser-viewport'

/**
 * 内置浏览器「设备预览 + 导出」的纯逻辑守卫。
 *
 * 三件事必须一直成立：
 *  1. 预设是合法的 CSS 视口（CSS 断点按它匹配），自定义尺寸越界/非数一律拒绝而不是悄悄夹紧；
 *  2. 视口选择按标签保存，切标签/切会话回来能恢复，「恢复桌面」把该标签退回完整视图；
 *  3. IPC 入参只有三个动作，且导出目标只能来自保存对话框 —— 取消就什么都不写。
 */

describe('设备预设', () => {
  it('每个预设都是合法尺寸，且带 i18n key（工具栏不写死文案）', () => {
    expect(BROWSER_VIEWPORT_PRESETS.length).toBeGreaterThanOrEqual(4)
    for (const preset of BROWSER_VIEWPORT_PRESETS) {
      expect(preset.labelKey).toMatch(/^workbench\./)
      const size = validateBrowserViewportSize(preset.width, preset.height)
      expect(size.ok, preset.id).toBe(true)
      expect(preset.devicePixelRatio).toBeGreaterThanOrEqual(1)
      expect(preset.devicePixelRatio).toBeLessThanOrEqual(3)
    }
  })

  it('桌面 / 平板 / 手机 / 小屏手机四个预设都在表里', () => {
    expect(browserViewportPreset('desktop')).toMatchObject({ width: 1280, height: 800, mobile: false })
    expect(browserViewportPreset('tablet')).toMatchObject({ width: 768, height: 1024, mobile: true })
    expect(browserViewportPreset('phone')).toMatchObject({ width: 390, height: 844, mobile: true })
    expect(browserViewportPreset('small-phone')).toMatchObject({ width: 360, height: 640, mobile: true })
  })

  it('未知 id 一律拿不到预设', () => {
    expect(browserViewportPreset('watch')).toBeNull()
    expect(browserViewportPreset(null)).toBeNull()
    expect(presetSelection('watch')).toBeNull()
  })

  it('预设 id 不重复', () => {
    expect(new Set(BROWSER_VIEWPORT_PRESETS.map((preset) => preset.id)).size).toBe(BROWSER_VIEWPORT_PRESETS.length)
  })
})

describe('自定义尺寸校验', () => {
  it('接受区间内的整数', () => {
    expect(validateBrowserViewportSize(390, 844)).toEqual({ ok: true, width: 390, height: 844 })
    expect(validateBrowserViewportSize(BROWSER_VIEWPORT_MIN_EDGE, BROWSER_VIEWPORT_MAX_EDGE)).toEqual({
      ok: true,
      width: BROWSER_VIEWPORT_MIN_EDGE,
      height: BROWSER_VIEWPORT_MAX_EDGE,
    })
  })

  it('拒绝非有限数与字符串（不猜用户想填什么）', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '390', null, undefined, {}]) {
      expect(validateBrowserViewportSize(bad, 844).ok, String(bad)).toBe(false)
      expect(validateBrowserViewportSize(390, bad).ok, String(bad)).toBe(false)
    }
    expect(validateBrowserViewportSize(Number.NaN, 844)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('拒绝越界尺寸（不悄悄夹紧）', () => {
    expect(validateBrowserViewportSize(BROWSER_VIEWPORT_MIN_EDGE - 1, 800)).toEqual({ ok: false, reason: 'out_of_range' })
    expect(validateBrowserViewportSize(800, BROWSER_VIEWPORT_MAX_EDGE + 1)).toEqual({ ok: false, reason: 'out_of_range' })
    expect(validateBrowserViewportSize(-390, 844).ok).toBe(false)
    expect(validateBrowserViewportSize(0, 0).ok).toBe(false)
  })

  it('customSelection 只在合法时给出选择，否则 null（工具栏据此报错而不是下发）', () => {
    expect(customSelection(390, 844)).toEqual({ id: 'custom', width: 390, height: 844 })
    expect(customSelection(10, 10)).toBeNull()
    expect(customSelection(Number.NaN, 844)).toBeNull()
  })
})

describe('选择 → 设备指标', () => {
  it('预设带上自己的 DPR 与 mobile，自定义按 1x 非移动端', () => {
    expect(emulationForSelection(presetSelection('phone'))).toEqual({ width: 390, height: 844, devicePixelRatio: 3, mobile: true })
    expect(emulationForSelection(customSelection(500, 700))).toEqual({ width: 500, height: 700, devicePixelRatio: 1, mobile: false })
  })

  it('恢复桌面 = 清除模拟（null），而不是某个固定尺寸', () => {
    expect(emulationForSelection(null)).toBeNull()
  })
})

describe('按标签保存视口', () => {
  it('每个标签各存各的，互不串台', () => {
    const store = createBrowserViewportTabStore()
    store.set('browser-1', presetSelection('phone'))
    store.set('browser-2', customSelection(1000, 700))
    expect(store.get('browser-1')).toEqual({ id: 'phone', width: 390, height: 844 })
    expect(store.get('browser-2')).toEqual({ id: 'custom', width: 1000, height: 700 })
    expect(store.get('browser-3')).toBeNull()
  })

  it('恢复桌面后这个标签不再记得任何预览（切回来就是完整视图）', () => {
    const store = createBrowserViewportTabStore()
    store.set('browser-1', presetSelection('tablet'))
    store.set('browser-1', null)
    expect(store.get('browser-1')).toBeNull()
    expect(store.size()).toBe(0)
  })

  it('同标签重新写入按最新一次为准', () => {
    const store = createBrowserViewportTabStore()
    store.set('browser-1', presetSelection('phone'))
    store.set('browser-1', presetSelection('small-phone'))
    expect(store.get('browser-1')).toEqual({ id: 'small-phone', width: 360, height: 640 })
  })

  it('非法标签 id 一律忽略（不往表里塞垃圾）', () => {
    const store = createBrowserViewportTabStore()
    store.set('', presetSelection('phone'))
    store.set('x'.repeat(200), presetSelection('phone'))
    expect(store.size()).toBe(0)
    expect(isBrowserViewportTabId('')).toBe(false)
    expect(isBrowserViewportTabId('browser-1')).toBe(true)
  })

  it('标签只关不开也会淘汰最旧的记录，表不会无限增长', () => {
    const store = createBrowserViewportTabStore(2)
    store.set('a', presetSelection('phone'))
    store.set('b', presetSelection('phone'))
    store.set('c', presetSelection('phone'))
    expect(store.get('a')).toBeNull()
    expect(store.get('c')).not.toBeNull()
    expect(store.size()).toBe(2)
  })

  it('渲染层共用的那份单例确实存在（工具栏与测试走同一份实现）', () => {
    expect(typeof browserViewportTabs.get).toBe('function')
  })
})

describe('导出目标', () => {
  it('默认文件名带日期与扩展名', () => {
    const now = new Date(2026, 11, 4)
    expect(browserExportFileName('png', now)).toBe('page-2026-12-04.png')
    expect(browserExportFileName('pdf', now)).toBe('page-2026-12-04.pdf')
  })

  it('取消 / 缺路径一律 null（调用方据此什么都不写、不留临时文件）', () => {
    expect(resolveBrowserExportTarget({ canceled: true, filePath: 'C:/tmp/page.png' })).toBeNull()
    expect(resolveBrowserExportTarget({ canceled: false })).toBeNull()
    expect(resolveBrowserExportTarget({ filePath: '   ' })).toBeNull()
    expect(resolveBrowserExportTarget(null)).toBeNull()
    expect(resolveBrowserExportTarget(undefined)).toBeNull()
  })

  it('用户选定的路径原样返回', () => {
    expect(resolveBrowserExportTarget({ canceled: false, filePath: 'C:/Users/me/page-2026-12-04.png' }))
      .toBe('C:/Users/me/page-2026-12-04.png')
  })
})

describe('IPC 入参白名单', () => {
  it('三个动作各自解析成对应形状', () => {
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7, viewport: { width: 390, height: 844, devicePixelRatio: 3, mobile: true } }))
      .toEqual({ ok: true, value: { action: 'setViewport', guestId: 7, viewport: { width: 390, height: 844, devicePixelRatio: 3, mobile: true } } })
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7, viewport: null }))
      .toEqual({ ok: true, value: { action: 'setViewport', guestId: 7, viewport: null } })
    expect(parseBrowserViewportAction({ action: 'capturePng', guestId: 7, title: 'Save PNG screenshot' }))
      .toEqual({ ok: true, value: { action: 'capturePng', guestId: 7, title: 'Save PNG screenshot' } })
    expect(parseBrowserViewportAction({ action: 'exportPdf', guestId: 7 }))
      .toEqual({ ok: true, value: { action: 'exportPdf', guestId: 7 } })
  })

  it('未知动作一律拒绝（脚本执行 / 导航 / cookie 读取没有入口）', () => {
    for (const action of ['evaluate', 'navigate', 'cookies', 'printToPDF', '']) {
      const parsed = parseBrowserViewportAction({ action, guestId: 7 })
      expect(parsed.ok, action).toBe(false)
    }
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7 }).ok).toBe(true)
    expect(parseBrowserViewportAction({ action: 42, guestId: 7 }).ok).toBe(false)
  })

  it('guest id 必须是正整数', () => {
    for (const guestId of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '7', null, undefined]) {
      expect(parseBrowserViewportAction({ action: 'capturePng', guestId }).ok, String(guestId)).toBe(false)
    }
  })

  it('视口尺寸非有限数或越界一律拒绝', () => {
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7, viewport: { width: Number.NaN, height: 844 } }).ok).toBe(false)
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7, viewport: { width: 10, height: 844 } }).ok).toBe(false)
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7, viewport: { width: 390, height: 844, devicePixelRatio: 99 } }).ok).toBe(false)
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7, viewport: 'phone' }).ok).toBe(false)
    expect(parseBrowserViewportAction({ action: 'setViewport', guestId: 7, viewport: [390, 844] }).ok).toBe(false)
  })

  it('非对象入参拒绝', () => {
    for (const input of [null, undefined, 'setViewport', 42, []]) {
      expect(parseBrowserViewportAction(input).ok, JSON.stringify(input)).toBe(false)
    }
  })

  it('对话框标题只能是短字符串（控制字符与超长一律拒绝）', () => {
    expect(parseBrowserViewportAction({ action: 'exportPdf', guestId: 7, title: 'x'.repeat(500) }).ok).toBe(false)
    expect(parseBrowserViewportAction({ action: 'exportPdf', guestId: 7, title: 'bad\u0000title' }).ok).toBe(false)
    expect(parseBrowserViewportAction({ action: 'exportPdf', guestId: 7, title: 42 }).ok).toBe(false)
  })
})

describe('主进程侧守卫（读源码，不跑 Electron）', () => {
  const read = (relative: string): string => fs.readFileSync(path.join(process.cwd(), relative), 'utf-8')
  /** 注释里可以写「不要用 X」，所以断言只对真正的代码生效 */
  const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const mainProcess = code(read('electron/browser-viewport.ts'))
  const agentBrowser = read('electron/agent-browser.ts')
  const main = read('electron/main.ts')
  const preload = read('electron/preload.ts')
  const types = read('src/types/ipc.ts')
  const client = read('src/lib/ipc-client.ts')

  it('只暴露一条通道，且四个面（类型 / preload / 客户端 / 主进程）都接上了', () => {
    expect(main).toContain("ipcMain.handle('browserViewport:action'")
    expect(preload).toContain("ipcRenderer.invoke('browserViewport:action'")
    expect(types).toContain('browserViewportAction:')
    expect(client).toContain('window.clerkbox.browserViewportAction')
  })

  it('能抓页面内容 / 写文件的通道必须在远程黑名单里', async () => {
    vi.resetModules()
    vi.doMock('electron', () => ({ app: { getPath: () => '' } }))
    const { REMOTE_INVOKE_BLOCKLIST } = await import('../electron/webui-server')
    expect(REMOTE_INVOKE_BLOCKLIST).toContain('browserViewport:action')
    vi.doUnmock('electron')
    vi.resetModules()
  })

  it('guest 归属只有一个登记表：did-attach-webview 登记，按调用窗口 id 解析', () => {
    expect(agentBrowser).toContain('const attachedGuests = new Map')
    expect(agentBrowser).toContain('export function registerAttachedGuest')
    expect(agentBrowser).toContain('export function resolveGuestForHost')
    expect(main).toContain('registerAttachedGuest(guestContents, hostWindow.webContents)')
    // 预览/导出只经由这张表取 guest，不允许全局捞
    expect(mainProcess).toContain("from './agent-browser'")
    expect(mainProcess).not.toContain('getAllWebContents')
  })

  it('预览改的是设备指标，不碰页面缩放；PDF 走打印布局', () => {
    expect(mainProcess).toContain('Emulation.setDeviceMetricsOverride')
    expect(mainProcess).toContain('Emulation.clearDeviceMetricsOverride')
    expect(mainProcess).toContain('Page.printToPDF')
    expect(mainProcess).not.toContain('setZoomFactor')
    expect(mainProcess).not.toContain('setPageScaleFactor')
  })

  it('保存路径只能来自 showSaveDialog；取消直接返回，不写盘', () => {
    expect(mainProcess).toContain('dialog.showSaveDialog(win')
    expect(mainProcess).toContain('resolveBrowserExportTarget(result)')
    expect(mainProcess).toContain('if (!target) return { ok: true, canceled: true }')
    expect(mainProcess).not.toContain('writeFileSync(temp')
  })

  it('远程调用（event 为 null）直接 not_available，不去别处写文件', () => {
    expect(mainProcess).toContain("code: 'not_available'")
    expect(client).toContain("code: 'not_available'")
  })

  it('guest 页面沿用既有加固：预览模块不新增 preload / 不放开 nodeIntegration', () => {
    expect(mainProcess).not.toContain('setWindowOpenHandler')
    expect(main).toContain('delete webPreferences.preload')
    expect(main).toContain('webPreferences.nodeIntegration = false')
  })
})
