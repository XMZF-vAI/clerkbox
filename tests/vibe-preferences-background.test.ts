import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { Button, Input, Modal, SegmentedControl, Select, Sheet, Slider } from 'glisse'
import type { StateCreator } from 'zustand'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  webUI: false, scope: 'menu', cursor: 0, slots: {} as Record<string, any[]>,
  effects: [] as Array<{ effect: () => void | (() => void); deps: unknown }>,
  mobile: false, write: vi.fn(), selectImage: vi.fn(), selectAudio: vi.fn(), selectFolder: vi.fn(),
  fileExists: vi.fn(), listDir: vi.fn(), readImage: vi.fn(), glassSet: vi.fn(), glassClear: vi.fn(), wallpaper: vi.fn(),
}))
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useId: () => 'vibe-test',
  useState: (initial: any) => {
    const slots = h.slots[h.scope] ??= []
    const index = h.cursor++
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
    return [slots[index], (next: any) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
  },
  useRef: (initial: any) => {
    const slots = h.slots[h.scope] ??= []
    const index = h.cursor++
    return slots[index] ??= { current: initial }
  },
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void), deps: unknown) => h.effects.push({ effect, deps }),
}))
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  const create = <T>(initializer?: StateCreator<T>): unknown => {
    if (!initializer) return (next: StateCreator<T>) => create(next)
    const store = actual.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  }
  return { ...actual, create }
})
vi.mock('../src/lib/shared-storage', () => ({ sharedStorage: { getItem: () => null, setItem: h.write, removeItem: vi.fn() } }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => h.mobile }))
vi.mock('../src/hooks/use-vibe-dialog', () => ({ useVibeDialog: () => ({ current: null }) }))
vi.mock('../src/components/ui/HostFolderPicker', () => ({ default: () => null }))
vi.mock('../src/lib/ipc-client', () => ({
  get isWebUIMode() { return h.webUI },
  ipc: { selectImageFile: h.selectImage, selectAudioFile: h.selectAudio, selectFolder: h.selectFolder, selectMusicFolder: h.selectFolder,
    homeDir: () => 'D:/host', fileExists: h.fileExists, listDir: h.listDir, readImageFileBase64: h.readImage,
    vibeGlassSet: h.glassSet, vibeGlassClear: h.glassClear, vibeGetWallpaper: h.wallpaper },
}))

import { useVibeStore, mergeVibePreferences, DEFAULT_VIBE_BACKGROUND } from '../src/stores/vibe-store'
import VibeBackground from '../src/components/vibe/VibeBackground'
import HostFolderPicker from '../src/components/ui/HostFolderPicker'
import VibeCustomizeMenu, { isVibeMediaUrl } from '../src/components/vibe/VibeCustomizeMenu'
import { glassTint } from '../src/components/vibe/VibeSurface'
import en from '../src/i18n/locales/en'
import zh from '../src/i18n/locales/zh-CN'

const initial = useVibeStore.getState()
afterEach(() => { vi.unstubAllGlobals() })
type Element = ReactElement<Record<string, any>>
function nodes(root: ReactNode): Element[] {
  if (Array.isArray(root)) return root.flatMap(nodes)
  if (!isValidElement<Record<string, any>>(root)) return []
  return [root, ...nodes(root.props.children)]
}
function render(scope: string, component: () => ReactNode) {
  h.scope = scope; h.cursor = 0; h.effects = []
  return nodes(component())
}
function backgroundChild(name: string) {
  return render('background', VibeBackground).find((node) => typeof node.type === 'function' && node.type.name === name)!
}
function renderChild(child: Element, scope = 'child') { return render(scope, () => (child.type as (props: any) => ReactNode)(child.props)) }
async function settle() { for (let index = 0; index < 10; index++) await Promise.resolve() }
const close = vi.fn()
const menu = (initialTab: 'background' | 'audio' = 'background') => render('menu', () => VibeCustomizeMenu({ onClose: close, initialTab }))
function text(node: ReactNode): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join(' ')
  return isValidElement<{ children?: ReactNode }>(node) ? text(node.props.children) : ''
}
function button(view: Element[], label: string) { return view.find((node) => node.type === Button && text(node).trim() === label)! }

beforeEach(() => {
  vi.clearAllMocks()
  useVibeStore.setState(initial)
  h.mobile = false; h.webUI = false; h.slots = {}; h.effects = []; h.cursor = 0
  h.fileExists.mockResolvedValue(true)
  h.listDir.mockResolvedValue([])
  h.readImage.mockResolvedValue('data:image/png;base64,eA==')
  h.glassSet.mockResolvedValue({ track: 'acrylic' })
  h.glassClear.mockResolvedValue(undefined)
  h.wallpaper.mockResolvedValue(null)
  h.selectImage.mockResolvedValue(null)
  h.selectAudio.mockResolvedValue(null)
  h.selectFolder.mockResolvedValue(null)
})

describe('VIBE preference compatibility', () => {
  it('starts offline with the bundled artwork and no music, including for legacy signed presets', () => {
    const expected = { music: null, musicFolder: null, audioMode: 'local', background: { type: 'builtin', value: 'forest' } }
    expect(initial).toMatchObject(expected)
    const old = {
      background: { type: 'url', value: 'https://download.xmzf.space/d/all.jpg?sign=expired' },
      music: { type: 'url', value: 'https://download.xmzf.space/d/well.mp3?sign=expired' },
    }
    expect(mergeVibePreferences(old, initial)).toMatchObject(expected)
    expect(mergeVibePreferences({ background: { type: 'builtin', value: 'twilight' }, glassTransparency: 75 }, initial))
      .toMatchObject({ ...expected, glassTransparency: 75 })
    expect(mergeVibePreferences({ ...old, musicFolder: 'D:/list', audioMode: 'system' }, initial))
      .toMatchObject({ music: null, musicFolder: 'D:/list', audioMode: 'system' })
  })
  it('preserves user sources including similar filenames and local uploads', () => {
    for (const prefs of [
      { background: { type: 'url', value: 'https://example.test/d/all.jpg?sign=ok' }, music: { type: 'url', value: 'https://download.xmzf.space/d/well.mp3.ogg' } },
      { background: { type: 'local', value: 'D:/all.jpg' }, music: { type: 'local', value: 'D:/well.mp3' } },
      { background: { type: 'url', value: 'data:image/webp;base64,eA==' }, music: { type: 'url', value: 'data:audio/wav;base64,eA==' } },
    ]) expect(mergeVibePreferences(prefs, initial)).toMatchObject(prefs)
  })
  it('defaults old preferences without restoring an explicitly disabled music source', () => {
    const restored = mergeVibePreferences({ music: null }, initial)
    expect(restored.music).toBeNull()
    expect(restored.musicFolder).toBeNull()
    expect(restored.readingOpacity).toBe(62)
    expect(mergeVibePreferences({ readingOpacity: 60 }, initial).readingOpacity).toBe(60)
    expect(restored.glassTransparency).toBe(38)
    expect(restored.volume).toBe(35)
    expect(mergeVibePreferences({}, initial).music).toEqual(initial.music)
  })
  it('keeps native Glisse defaults until changed, clamps transparency and persists zero', () => {
    expect(glassTint(initial.glassTransparency)).toBeUndefined()
    expect(glassTint(initial.glassTransparency, true)).toBeUndefined()
    expect(glassTint(80)).toEqual({ '--lg-glass': 'rgb(40 40 40 / 0.2)' })
    expect(glassTint(80, true)).toEqual({ '--lg-sidebar-glass': 'rgb(19 19 19 / 0.2)' })
    initial.setGlassTransparency(-3)
    const saved = h.write.mock.calls.at(-1)?.[1].state
    expect(saved.glassTransparency).toBe(0)
    expect(mergeVibePreferences(saved, initial).glassTransparency).toBe(0)
    expect(mergeVibePreferences({ glassTransparency: NaN }, initial).glassTransparency).toBe(38)
    expect(mergeVibePreferences({ glassTransparency: 999 }, initial).glassTransparency).toBe(100)
  })
  it('clamps migration and setters, retaining zero instead of treating it as missing', () => {
    const restored = mergeVibePreferences({ readingOpacity: 1000, volume: -10, glassLevel: NaN, slideshowIntervalSec: 2 }, initial)
    expect(restored).toMatchObject({ readingOpacity: 100, volume: 0, glassLevel: 35, slideshowIntervalSec: 5 })
    const store = useVibeStore.getState()
    store.setReadingOpacity(0); store.setVolume(0)
    expect(useVibeStore.getState()).toMatchObject({ readingOpacity: 0, volume: 0 })
    store.setReadingOpacity(Infinity); store.setVolume(40.7)
    expect(useVibeStore.getState()).toMatchObject({ readingOpacity: 62, volume: 41 })
  })
  it('makes single-track, folder, and off selections mutually exclusive', () => {
    const store = useVibeStore.getState()
    store.setMusicFolder('D:/music')
    expect(useVibeStore.getState()).toMatchObject({ musicFolder: 'D:/music', music: null })
    store.setMusic({ type: 'url', value: 'https://example.test/song.mp3' })
    expect(useVibeStore.getState().musicFolder).toBeNull()
    store.setMusic(null)
    expect(useVibeStore.getState()).toMatchObject({ musicFolder: null, music: null })
    const restored = mergeVibePreferences({ musicFolder: 'D:/music', music: initial.music }, initial)
    expect(restored.music).toBeNull()
  })
  it('persists user preferences while discarding runtime retries and status', () => {
    const store = useVibeStore.getState()
    store.setReadingOpacity(42); store.setVolume(18); store.setBackgroundState('error', 'single'); store.retryBackground()
    const saved = h.write.mock.calls.at(-1)?.[1].state
    expect(saved).toMatchObject({ readingOpacity: 42, volume: 18 })
    expect(saved).not.toHaveProperty('backgroundStatus')
    expect(saved).not.toHaveProperty('backgroundRetryToken')
    expect(mergeVibePreferences({ ...saved, backgroundStatus: 'error', isVibeMode: true }, initial)).toMatchObject({ backgroundStatus: 'loading', isVibeMode: false })
  })
})

describe('recoverable VIBE backgrounds', () => {
  it.each([false, true])('renders a bundled image without any host reads (WebUI=%s)', async (webUI) => {
    h.webUI = webUI
    const child = backgroundChild('SingleBackground')
    renderChild(child); h.effects[0].effect(); await settle()
    const image = renderChild(child).find((node) => node.type === 'img')!
    expect(image.props.src).toMatch(/vibe-forest\.jpg$/)
    expect(image.props.src).not.toMatch(/^(https?:|file:)/)
    image.props.onLoad()
    expect(useVibeStore.getState().backgroundStatus).toBe('ready')
    expect(h.fileExists).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
    expect(h.wallpaper).not.toHaveBeenCalled()
  })
  it('keeps a missing local background configuration and exposes an explicit retry', async () => {
    const source = { type: 'local' as const, value: 'D:/missing.png' }
    useVibeStore.getState().setBackground(source)
    h.fileExists.mockResolvedValue(false)
    const child = backgroundChild('SingleBackground')
    renderChild(child)
    h.effects[0].effect()
    await settle()
    expect(useVibeStore.getState()).toMatchObject({ background: source, backgroundStatus: 'error', backgroundIssue: 'single' })
    useVibeStore.getState().retryBackground()
    h.fileExists.mockResolvedValue(true)
    renderChild(child)
    h.effects[0].effect()
    await settle()
    const loaded = renderChild(child).find((node) => node.type === 'img')!
    loaded.props.onLoad()
    expect(useVibeStore.getState()).toMatchObject({ background: source, backgroundStatus: 'ready' })
  })
  it('reports broken image URLs without overwriting the selected URL', async () => {
    const source = { type: 'url' as const, value: 'https://example.test/missing.png' }
    useVibeStore.getState().setBackground(source)
    const child = backgroundChild('SingleBackground')
    renderChild(child); h.effects[0].effect(); await settle()
    const crossOrigin = renderChild(child).find((node) => node.type === 'img')!
    expect(crossOrigin.props.crossOrigin).toBe('anonymous')
    crossOrigin.props.onError()
    const fallback = renderChild(child).find((node) => node.type === 'img')!
    expect(fallback.props.crossOrigin).toBeUndefined()
    expect(fallback.props['data-glisse-backdrop']).toBeUndefined()
    fallback.props.onError()
    expect(useVibeStore.getState()).toMatchObject({ background: source, backgroundStatus: 'error' })
  })
  it.each(['empty', 'unreadable'])('reports an %s slideshow while retaining its folder', async (failure) => {
    useVibeStore.setState({ backgroundMode: 'slideshow', slideshowFolder: 'D:/images' })
    if (failure === 'unreadable') h.listDir.mockRejectedValue(new Error('Unavailable'))
    renderChild(backgroundChild('SlideshowBackground'))
    h.effects[0].effect(); await settle()
    expect(useVibeStore.getState()).toMatchObject({ slideshowFolder: 'D:/images', backgroundStatus: failure === 'empty' ? 'empty' : 'error', backgroundIssue: 'slideshow' })
  })
  it('never falls back to an inaccessible file URL after a WebUI image read fails', async () => {
    h.webUI = true
    useVibeStore.getState().setBackground({ type: 'local', value: 'D:/host.png' })
    h.readImage.mockRejectedValue(new Error('No host access'))
    const child = backgroundChild('SingleBackground')
    renderChild(child); h.effects[0].effect(); await settle()
    expect(renderChild(child).some((node) => node.type === 'img')).toBe(false)
    expect(renderChild(child).some((node) => typeof node.type === 'function' && node.type.name === 'BuiltinBackground')).toBe(true)
    expect(useVibeStore.getState().backgroundStatus).toBe('error')
  })
  it.each([true, false])('skips damaged slides and falls back only if no slide is usable (valid=%s)', async (valid) => {
    h.webUI = true
    vi.stubGlobal('Image', class {
      src = ''
      async decode() { if (!valid) throw new Error('Invalid image') }
    })
    useVibeStore.setState({ backgroundMode: 'slideshow', slideshowFolder: 'D:/images' })
    h.listDir.mockResolvedValue([{ name: 'a.jpg', isFile: true }, { name: 'b.jpg', isFile: true }])
    h.readImage.mockRejectedValueOnce(new Error('Missing'))
    const child = backgroundChild('SlideshowBackground')
    renderChild(child); h.effects[0].effect(); await settle()
    renderChild(child); h.effects[1].effect(); await settle()
    expect(h.readImage).toHaveBeenCalledTimes(2)
    expect(useVibeStore.getState().backgroundStatus).toBe(valid ? 'ready' : 'error')
    expect(renderChild(child).some((node) => node.type === 'img')).toBe(valid)
  })
  it('changes glass strength without clearing the native effect until unmount', async () => {
    useVibeStore.setState({ backgroundMode: 'glass' })
    const child = backgroundChild('GlassBackground')
    renderChild(child)
    const unmount = h.effects[0].effect()
    const replace = h.effects[1].effect()
    await settle()
    if (replace) replace()
    useVibeStore.getState().setGlassLevel(75)
    renderChild(child)
    h.effects[1].effect(); await settle()
    expect(h.glassSet).toHaveBeenLastCalledWith(75)
    expect(h.glassClear).not.toHaveBeenCalled()
    if (unmount) unmount()
    expect(h.glassClear).toHaveBeenCalledTimes(1)
  })
})

describe('accessible VIBE source settings', () => {
  it.each([false, true])('uses a native Glisse settings surface with accessible controls (mobile=%s)', (mobile) => {
    h.mobile = mobile
    const view = menu()
    const dialog = view.find((node) => node.type === (mobile ? Sheet : Modal))!
    expect(dialog.props).toMatchObject({ open: true, 'aria-modal': true, title: 'vibe.customizeTitle', 'data-theme': 'dark' })
    expect(dialog.props.action.props['aria-label']).toBe('common.close')
    dialog.props.onOpenChange(false)
    expect(close).toHaveBeenCalledOnce()
    const [tabs, modes] = view.filter((node) => node.type === SegmentedControl)
    expect(tabs.props.value).toBe('background')
    expect(modes.props.items.map((item: { value: string }) => item.value)).toEqual(['single', 'slideshow', 'glass'])
    const reading = view.find((node) => node.type === Slider && node.props['aria-label'] === 'vibe.readingOpacity')!
    expect(reading.props.value).toBe(62)
    const transparency = view.find((node) => node.type === Slider && node.props['aria-label'] === 'vibe.glassTransparency')!
    expect(transparency.props.value).toBe(38)
    transparency.props.onValueChange(75)
    expect(useVibeStore.getState().glassTransparency).toBe(75)
    button(menu(), 'vibe.resetGlass').props.onClick()
    expect(useVibeStore.getState().glassTransparency).toBe(38)
    reading.props.onValueChange(0)
    expect(useVibeStore.getState().readingOpacity).toBe(0)
    modes.props.onValueChange('slideshow')
    expect(useVibeStore.getState().backgroundMode).toBe('slideshow')
    tabs.props.onValueChange('audio')
    expect(menu().find((node) => node.type === Select)?.props['aria-label']).toBe('vibe.audioSource')
  })
  it('shows the built-in image by default and restores it without exposing an asset URL', () => {
    expect(menu().find((node) => node.type === 'img')!.props.src).toMatch(/vibe-forest\.jpg$/)
    expect(menu().find((node) => node.type === Select)!.props.value).toBe('builtin')
    expect(menu().some((node) => node.props.type === 'url')).toBe(false)
    menu().find((node) => node.type === Select)!.props.onValueChange('file')
    useVibeStore.getState().setBackground({ type: 'local', value: 'D:/x.png' })
    button(menu(), 'vibe.resetBackground').props.onClick()
    expect(useVibeStore.getState().background).toEqual(DEFAULT_VIBE_BACKGROUND)
    expect(menu().find((node) => node.type === Select)!.props.value).toBe('builtin')
  })
  it('leaves the source off until a file, folder, URL or system playback is chosen', () => {
    const view = menu('audio')
    expect(view.find((node) => node.type === Select)!.props.value).toBe('off')
    expect(view.some((node) => node.type === Slider)).toBe(false)
    expect(button(view, 'vibe.resetMusic')).toBeUndefined()
  })
  it('keeps the previous folder on picker cancellation or unfinished URL edits, replacing it on apply or off', async () => {
    useVibeStore.getState().setMusicFolder('D:/music')
    let view = menu('audio')
    view.find((node) => node.type === Select)!.props.onValueChange('file')
    button(menu('audio'), 'vibe.selectLocalAudio').props.onClick()
    await settle()
    expect(useVibeStore.getState().musicFolder).toBe('D:/music')
    view.find((node) => node.type === Select)!.props.onValueChange('url')
    expect(useVibeStore.getState().musicFolder).toBe('D:/music')
    const value = 'https://example.test/song.mp3'
    menu('audio').find((node) => node.props.type === 'url')!.props.onValueChange(value)
    menu('audio').find((node) => node.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    expect(useVibeStore.getState()).toMatchObject({ audioMode: 'local', musicFolder: null, music: { type: 'url', value } })
    view = menu('audio')
    view.find((node) => node.type === Select)!.props.onValueChange('off')
    expect(useVibeStore.getState().music).toBeNull()
  })
  it('validates URL forms before changing preferences and accepts Enter through form submit', () => {
    expect(isVibeMediaUrl('javascript:alert(1)')).toBe(false)
    expect(isVibeMediaUrl('file:///D:/song.mp3')).toBe(false)
    expect(isVibeMediaUrl(' https://example.test/image.png ')).toBe(true)
    const old = useVibeStore.getState().background
    menu().find((node) => node.type === Select)!.props.onValueChange('url')
    menu().find((node) => node.type === Input && node.props.type === 'url')!.props.onValueChange('not-a-url')
    menu().find((node) => node.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    expect(useVibeStore.getState().background).toBe(old)
    expect(menu().some((node) => node.props.role === 'alert' && text(node) === 'vibe.invalidImageUrl')).toBe(true)
  })
  it('shows file-picker failures and does not silently change the source', async () => {
    const original = useVibeStore.getState().background
    menu().find((node) => node.type === Select)!.props.onValueChange('file')
    h.selectImage.mockRejectedValue(new Error('Cancelled by host'))
    await button(menu(), 'vibe.selectLocalImage').props.onClick()
    await settle()
    expect(menu().some((node) => node.props.role === 'alert' && text(node) === 'vibe.sourceSelectionFailed')).toBe(true)
    expect(useVibeStore.getState().background).toBe(original)
  })
  it('opens the WebUI host picker above settings and returns to the selected folder on confirmation', () => {
    h.webUI = true
    useVibeStore.setState({ backgroundMode: 'slideshow' })
    button(menu(), 'vibe.sourceHostFolder').props.onClick()
    const child = menu().find((node) => node.type === HostFolderPicker)!
    expect(child.props).toMatchObject({ open: true, variant: 'vibe', initialPath: 'D:/host' })
    child.props.onClose()
    expect(close).not.toHaveBeenCalled()
    expect(menu().some((node) => node.type === HostFolderPicker)).toBe(false)
    button(menu(), 'vibe.sourceHostFolder').props.onClick()
    menu().find((node) => node.type === HostFolderPicker)!.props.onSelect('D:/images')
    expect(useVibeStore.getState().slideshowFolder).toBe('D:/images')
    expect(menu().some((node) => node.type === HostFolderPicker)).toBe(false)
  })
  it('keeps all VIBE copy symmetric in both languages', () => {
    expect(Object.keys(en.vibe).sort()).toEqual(Object.keys(zh.vibe).sort())
  })
})
