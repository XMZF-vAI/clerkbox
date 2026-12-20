import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Glass } from 'glisse'
import { useVibeStore, type VibeGlassTrack } from '../../stores/vibe-store'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import { toFileUrl } from '../../lib/file-url'
import forest from '../../assets/vibe-forest.jpg'

const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif']
// WebUI 走 base64（每张驻留内存），上限收紧；Electron 走 file:// 零拷贝
const SLIDESHOW_MAX_IMAGES = isWebUIMode ? 24 : 60
// 已解析 src 的 LRU 缓存上限：WebUI 的 base64 每张驻留内存，只保留当前与前后相邻几张
const SRC_CACHE_LIMIT = isWebUIMode ? 4 : 16
// 内置图片解码前的底色
const GRADIENT_FALLBACK = 'bg-gradient-to-br from-[#1b1b2f] via-[#16243d] to-[#0f3460]'

function ext(name: string): string {
  return name.split('.').pop()?.toLowerCase() || ''
}

/** 本地图片路径 → 可渲染 src：Electron 走 file://，WebUI 走 base64 data URL */
async function resolveImageSrc(path: string): Promise<string> {
  if (isWebUIMode) {
    return await ipc.readImageFileBase64(path)
  }
  return toFileUrl(path)
}

export default function VibeBackground() {
  const backgroundMode = useVibeStore((s) => s.backgroundMode)
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
      {backgroundMode === 'glass' ? <GlassBackground /> : backgroundMode === 'slideshow' ? <SlideshowBackground /> : <SingleBackground />}
    </div>
  )
}

function BuiltinBackground() {
  return (
    <div className={`absolute inset-0 ${GRADIENT_FALLBACK}`}>
      <img data-glisse-backdrop="" src={forest} alt="" className="h-full w-full object-cover" />
    </div>
  )
}

/** Keep the user's selection for retry, even while displaying the built-in fallback. */
function SingleBackground() {
  const { type, value } = useVibeStore((s) => s.background)
  const retryToken = useVibeStore((s) => s.backgroundRetryToken)
  const setBackgroundState = useVibeStore((s) => s.setBackgroundState)
  const [src, setSrc] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [displayOnly, setDisplayOnly] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoaded(false)
    setDisplayOnly(false)
    setBackgroundState('loading')
    if (type !== 'local') {
      setSrc(type === 'builtin' ? forest : value)
      return
    }

    setSrc('')
    void (async () => {
      try {
        if (!await ipc.fileExists(value)) throw new Error('Missing image')
        if (cancelled) return
        const next = await resolveImageSrc(value)
        if (!next) throw new Error('Empty image')
        if (!cancelled) setSrc(next)
      } catch {
        if (!cancelled) setBackgroundState('error', 'single')
      }
    })()
    return () => { cancelled = true }
  }, [type, value, retryToken, setBackgroundState])

  return (
    <div className={`absolute inset-0 ${GRADIENT_FALLBACK}`}>
      {!loaded && type !== 'builtin' && <BuiltinBackground />}
      {src && <img
        key={`${retryToken}:${displayOnly}`}
        crossOrigin={type === 'url' && !displayOnly ? 'anonymous' : undefined}
        data-glisse-backdrop={loaded && !displayOnly ? '' : undefined}
        src={src}
        alt=""
        className={`absolute inset-0 h-full w-full object-cover motion-safe:transition-opacity motion-safe:duration-300 ${loaded ? 'opacity-100' : 'opacity-0'}`}
        onLoad={() => { setLoaded(true); setBackgroundState('ready') }}
        onError={() => {
          // Some hosts allow display but not pixel reads. Keep such images out of Glisse's sampled backdrops.
          if (type === 'url' && !displayOnly) { setDisplayOnly(true); return }
          setSrc('')
          setLoaded(false)
          setBackgroundState('error', 'single')
        }}
      />}
    </div>
  )
}

interface Slide {
  path: string
  src: string
}

/** 队首始终是待预加载的图片。解码成功后才换图，并把当前图片放回队尾。 */
function SlideshowBackground() {
  const slideshowFolder = useVibeStore((s) => s.slideshowFolder)
  const slideshowIntervalSec = useVibeStore((s) => s.slideshowIntervalSec)
  const retryToken = useVibeStore((s) => s.backgroundRetryToken)
  const setBackgroundState = useVibeStore((s) => s.setBackgroundState)
  const [queue, setQueue] = useState<string[]>([])
  const [layers, setLayers] = useState<Slide[]>([])
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden)
  const current = layers.at(-1)
  const srcCacheRef = useRef(new Map<string, string>())

  // 解析并缓存 src；命中即 LRU 提鲜，超限时淘汰最早条目
  const resolveSrc = useCallback(async (path: string): Promise<string> => {
    const cache = srcCacheRef.current
    const hit = cache.get(path)
    if (hit !== undefined) {
      cache.delete(path)
      cache.set(path, hit)
      return hit
    }
    const src = await resolveImageSrc(path)
    cache.set(path, src)
    while (cache.size > SRC_CACHE_LIMIT) {
      const oldest = cache.keys().next().value as string | undefined
      if (oldest === undefined) break
      cache.delete(oldest)
    }
    return src
  }, [])

  useEffect(() => {
    let cancelled = false
    // 隔离上一轮仍在进行的 WebUI 读取，重试时不会重新命中旧数据。
    srcCacheRef.current = new Map()
    setQueue([])
    setLayers([])
    if (!slideshowFolder) {
      setBackgroundState('empty', 'slideshow')
      return
    }
    setBackgroundState('loading')
    void ipc.listDir(slideshowFolder).then((entries) => {
      if (cancelled) return
      const paths = entries
        .filter((entry) => entry.isFile && IMAGE_EXTENSIONS.includes(ext(entry.name)))
        .map((entry) => `${slideshowFolder.replace(/[\\/]$/, '')}/${entry.name}`)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .slice(0, SLIDESHOW_MAX_IMAGES)
      setQueue(paths)
      if (!paths.length) setBackgroundState('empty', 'slideshow')
    }).catch(() => {
      if (!cancelled) setBackgroundState('error', 'slideshow')
    })
    return () => { cancelled = true }
  }, [slideshowFolder, retryToken, setBackgroundState])

  useEffect(() => {
    if (!visible || !queue.length || queue[0] === current?.path) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const due = Date.now() + slideshowIntervalSec * 1000

    const prepare = async () => {
      const remaining = [...queue]
      while (remaining.length && remaining[0] !== current?.path) {
        const path = remaining.shift()!
        let image: HTMLImageElement
        try {
          const src = await resolveSrc(path)
          if (cancelled) return
          if (!src) throw new Error('Empty image')
          image = new Image()
          image.src = src
          await image.decode()
        } catch {
          if (cancelled) return
          srcCacheRef.current.delete(path)
          continue
        }
        if (cancelled) return

        const reveal = () => {
          const slide = { path, src: image.src }
          setLayers(current ? [current, slide] : [slide])
          setQueue([...remaining, path])
          if (!current) setBackgroundState('ready')
        }
        if (current) timer = setTimeout(reveal, Math.max(0, due - Date.now()))
        else reveal()
        return
      }

      // 仅余当前图片时停止计时，不因下一张失效而打断正常显示。
      setQueue(remaining)
      if (!current) setBackgroundState('error', 'slideshow')
    }
    void prepare()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [queue, current, visible, slideshowIntervalSec, resolveSrc, setBackgroundState])

  useEffect(() => {
    const onVisibilityChange = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])

  if (!current) return <BuiltinBackground />

  return (
    <div className="absolute inset-0 overflow-hidden">
      {layers.map((slide) => (
        <img
          key={slide.path}
          data-glisse-backdrop={slide === current ? '' : undefined}
          src={slide.src}
          alt=""
          className={`absolute inset-0 h-full w-full object-cover ${slide !== current ? 'motion-reduce:hidden' : layers.length > 1 ? 'motion-safe:animate-vibe-cross' : ''}`}
          onAnimationEnd={() => { if (slide === current) setLayers([slide]) }}
        />
      ))}
    </div>
  )
}

/**
 * 模式三：透明玻璃 —— 双轨渲染。
 * - Electron Windows：vibeGlassSet 直接对窗口应用系统级亚克力（实时透出桌面），
 *   页面不再绘制背景；level 0 为纯透明。
 * - 其他环境使用壁纸快照或内置图片作为 Glisse 背景。
 */
function GlassBackground() {
  const glassLevel = useVibeStore((s) => s.glassLevel)
  const setGlassTrack = useVibeStore((s) => s.setGlassTrack)
  const retryToken = useVibeStore((s) => s.backgroundRetryToken)
  const setBackgroundState = useVibeStore((s) => s.setBackgroundState)
  const [track, setTrack] = useState<VibeGlassTrack | 'pending'>('pending')
  const [wallpaper, setWallpaper] = useState<string | null>(null)
  const snapshot = useRef<{ token: number; request: Promise<string | null> } | null>(null)

  useEffect(() => () => { void ipc.vibeGlassClear().catch(() => {}) }, [])

  useEffect(() => {
    let cancelled = false
    setBackgroundState('loading')

    const loadWallpaper = async () => {
      try {
        // Changing the glass strength reuses the current wallpaper.
        if (snapshot.current?.token !== retryToken) {
          snapshot.current = { token: retryToken, request: ipc.vibeGetWallpaper() }
        }
        const wp = await snapshot.current.request
        if (!cancelled) {
          setWallpaper(wp)
          setBackgroundState(wp ? 'ready' : 'error', wp ? null : 'glass')
        }
      } catch {
        if (!cancelled) { setWallpaper(null); setBackgroundState('error', 'glass') }
      }
    }

    const apply = async () => {
      try {
        const res = await ipc.vibeGlassSet(glassLevel)
        if (cancelled) return
        setTrack(res.track)
        setGlassTrack(res.track)
        if (res.track === 'fallback') void loadWallpaper()
        else setBackgroundState('ready')
      } catch {
        if (cancelled) return
        setTrack('fallback')
        setGlassTrack('fallback')
        void loadWallpaper()
      }
    }
    void apply()

    return () => {
      cancelled = true
    }
  }, [glassLevel, retryToken, setGlassTrack, setBackgroundState])

  // 原生轨道：页面不绘制任何背景，系统亚克力/纯透明直接透出桌面
  if (track === 'acrylic' || track === 'transparent') return null

  return (
    <div className="absolute inset-0">
      {wallpaper
        ? <img data-glisse-backdrop="" src={wallpaper} className="h-full w-full object-cover" alt="" onError={() => { setWallpaper(null); setBackgroundState('error', 'glass') }} />
        : <BuiltinBackground />}
      {glassLevel > 0 && (
        <Glass data-glisse-refraction="off" style={{
          position: 'absolute', inset: 0, '--lg-glass': 'transparent', '--lg-blur': `${glassLevel * 0.4}px`,
        } as CSSProperties} />
      )}
    </div>
  )
}
