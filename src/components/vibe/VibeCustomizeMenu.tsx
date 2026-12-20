import { useId, useState } from 'react'
import { Button, Input, Modal, SegmentedControl, Select, Sheet, Slider } from 'glisse'
import { X, FolderOpen, File, RefreshCw, Check, RotateCcw, AudioLines } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useVibeStore, DEFAULT_GLASS_TRANSPARENCY, DEFAULT_VIBE_BACKGROUND, VIBE_SLIDESHOW_MIN_INTERVAL_SEC, VIBE_SLIDESHOW_MAX_INTERVAL_SEC } from '../../stores/vibe-store'
import { VibeMaterial } from './VibeSurface'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import { useIsMobile } from '../../hooks/use-mobile'
import { useVibeDialog } from '../../hooks/use-vibe-dialog'
import forest from '../../assets/vibe-forest.jpg'
import HostFolderPicker from '../ui/HostFolderPicker'

type MenuTab = 'background' | 'audio'
type ImageSource = 'builtin' | 'file' | 'url'
type AudioSource = 'off' | 'url' | 'file' | 'folder' | 'system'
const selectClass = 'w-full [&_select]:w-full [&_select]:min-w-0 [&_select]:truncate'
const IMAGE_SOURCES = { builtin: 'vibe.builtinImage', file: 'vibe.sourceFile', url: 'vibe.sourceUrl' }
const BG_MODES = [
  { mode: 'single', label: 'vibe.bgModeSingle' },
  { mode: 'slideshow', label: 'vibe.bgModeSlideshow' },
  { mode: 'glass', label: 'vibe.bgModeGlass' },
] as const
const AUDIO_SOURCES = {
  off: 'vibe.sourceOff', file: 'vibe.sourceFile', folder: 'vibe.sourceFolder',
  url: 'vibe.sourceUrl', system: 'vibe.audioModeSystem',
}
const GLASS_COPY: Record<string, string> = { pending: 'vibe.glassTrackPending', acrylic: 'vibe.glassTrackAcrylic', transparent: 'vibe.glassTrackTransparent', fallback: 'vibe.glassTrackFallback' }

export function isVibeMediaUrl(value: string): boolean {
  try { return ['http:', 'https:'].includes(new URL(value.trim()).protocol) } catch { return false }
}

export default function VibeCustomizeMenu({ onClose, onOpenPlayer, initialTab = 'background' }: {
  onClose: () => void
  onOpenPlayer?: () => void
  initialTab?: MenuTab
}) {
  const { t } = useTranslation()
  const id = useId()
  const background = useVibeStore((s) => s.background)
  const backgroundMode = useVibeStore((s) => s.backgroundMode)
  const slideshowFolder = useVibeStore((s) => s.slideshowFolder)
  const slideshowIntervalSec = useVibeStore((s) => s.slideshowIntervalSec)
  const glassLevel = useVibeStore((s) => s.glassLevel)
  const glassTransparency = useVibeStore((s) => s.glassTransparency)
  const glassTrack = useVibeStore((s) => s.glassTrack)
  const readingOpacity = useVibeStore((s) => s.readingOpacity)
  const volume = useVibeStore((s) => s.volume)
  const music = useVibeStore((s) => s.music)
  const musicFolder = useVibeStore((s) => s.musicFolder)
  const audioMode = useVibeStore((s) => s.audioMode)
  const backgroundStatus = useVibeStore((s) => s.backgroundStatus)
  const backgroundIssue = useVibeStore((s) => s.backgroundIssue)
  const [tab, setTab] = useState<MenuTab>(initialTab)
  const localSource = musicFolder ? 'folder' : !music ? 'off'
    : music.type === 'local' || music.value.startsWith('data:') ? 'file' : 'url'
  const currentAudio = audioMode === 'system' ? 'system' : localSource
  const currentImage = background.type === 'builtin' ? 'builtin'
    : background.type === 'local' || background.value.startsWith('data:') ? 'file' : 'url'
  const [bgSource, setBgSource] = useState<ImageSource>(currentImage)
  const [audioSource, setAudioSource] = useState<AudioSource>(currentAudio)
  const [bgUrl, setBgUrl] = useState(background.type === 'url' && !background.value.startsWith('data:') ? background.value : '')
  const [musicUrl, setMusicUrl] = useState(music?.type === 'url' && !music.value.startsWith('data:') ? music.value : '')
  const [urlError, setUrlError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [picker, setPicker] = useState<'slideshow' | 'music' | null>(null)
  const mobile = useIsMobile()
  const dialogRef = useVibeDialog(true, undefined, mobile)
  const settings = () => useVibeStore.getState()

  const selectFile = async (target: 'background' | 'music') => {
    setBusy(true)
    setNotice(null)
    try {
      const path = await (target === 'background' ? ipc.selectImageFile() : ipc.selectAudioFile())
      if (!path) return
      const source = { type: isWebUIMode ? 'url' as const : 'local' as const, value: path }
      if (target === 'background') settings().setBackground(source)
      else { settings().setMusic(source); setAudioSource('file') }
    } catch { setNotice('vibe.sourceSelectionFailed') } finally { setBusy(false) }
  }
  const selectFolder = async (target: 'slideshow' | 'music') => {
    setNotice(null)
    if (isWebUIMode) { setPicker(target); return }
    setBusy(true)
    try {
      const path = await (target === 'slideshow' ? ipc.selectFolder() : ipc.selectMusicFolder())
      if (path) applyFolder(target, path)
    } catch { setNotice('vibe.sourceSelectionFailed') } finally { setBusy(false) }
  }
  const applyFolder = (target: 'slideshow' | 'music', path: string) => {
    if (target === 'slideshow') settings().setSlideshowFolder(path)
    else { settings().setMusicFolder(path); setAudioSource('folder') }
  }
  const applyUrl = (target: 'background' | 'music') => {
    const value = (target === 'background' ? bgUrl : musicUrl).trim()
    if (!isVibeMediaUrl(value)) { setUrlError(target === 'background' ? 'vibe.invalidImageUrl' : 'vibe.invalidAudioUrl'); return }
    setUrlError(null)
    if (target === 'music') settings().setMusic({ type: 'url', value })
    else if (background.type === 'url' && background.value === value) settings().retryBackground()
    else settings().setBackground({ type: 'url', value })
  }
  const clearFeedback = () => { setUrlError(null); setNotice(null) }
  const changeImageSource = (source: ImageSource) => {
    clearFeedback()
    setBgSource(source)
    if (source === 'builtin') {
      settings().setBackground(DEFAULT_VIBE_BACKGROUND)
      setBgUrl('')
    }
  }
  const changeAudioSource = (source: AudioSource) => {
    clearFeedback()
    setAudioSource(source)
    // Don't stop a working track while browsing files or editing a URL.
    if (source === 'system') settings().setAudioMode('system')
    else if (source === 'off') { settings().setMusic(null); setMusicUrl('') }
    else if (source === localSource) settings().setAudioMode('local')
  }
  const switchTab = (next: MenuTab) => { clearFeedback(); setTab(next) }
  const currentSource = (value: string) => {
    let label = value.startsWith('data:') ? t('vibe.sourceFile') : value
    if (isVibeMediaUrl(label)) {
      const url = new URL(label)
      label = url.host + url.pathname
    }
    return <p className="truncate text-ui-xs text-white/70" title={label}>
      {t('vibe.currentPrefix')}{label || t('vibe.sourceNone')}
    </p>
  }
  const needsFolder = backgroundMode === 'slideshow' && !slideshowFolder
  const statusKey = backgroundStatus === 'loading' ? 'vibe.backgroundLoading'
    : needsFolder ? 'vibe.slideshowEmptyHint' : backgroundStatus === 'empty' ? 'vibe.slideshowEmpty' : backgroundIssue === 'slideshow' ? 'vibe.slideshowLoadFailed' : backgroundIssue === 'glass' ? 'vibe.glassUnavailable' : 'vibe.backgroundLoadFailed'
  const range = (label: string, value: number, change: (value: number) => void, min = 0, max = 100, step = 1, suffix = '%') => (
    <div className="text-ui-sm text-white/90">
      <div className="flex items-center justify-between gap-3">
        <span>{t(label)}</span>
        <output className="text-ui-xs tabular-nums text-white/75">{value}{suffix}</output>
      </div>
      <Slider min={min} max={max} step={step} value={value} onValueChange={change}
        aria-label={t(label)} aria-valuetext={`${value}${suffix}`} />
    </div>
  )
  const urlForm = (target: 'background' | 'music') => {
    const value = target === 'background' ? bgUrl : musicUrl
    return (
      <form noValidate className="space-y-2" onSubmit={(event) => { event.preventDefault(); applyUrl(target) }}>
        <label htmlFor={`${id}-${target}-url`} className="block text-ui-xs font-medium text-white/80">
          {t(target === 'background' ? 'vibe.bgUrlPlaceholder' : 'vibe.musicUrlPlaceholder')}
        </label>
        <div className="flex gap-2">
          <Input size="lg" id={`${id}-${target}-url`} type="url" value={value} placeholder="https://" className="min-w-0 flex-1"
            autoComplete="off" spellCheck={false} aria-invalid={!!urlError} aria-describedby={urlError ? `${id}-url-error` : undefined}
            onValueChange={(next) => { target === 'background' ? setBgUrl(next) : setMusicUrl(next); setUrlError(null) }} />
          <Button size="lg" type="submit" variant="filled" className="shrink-0" disabled={!value.trim()}>{t('common.apply')}</Button>
        </div>
        {urlError && <p id={`${id}-url-error`} role="alert" className="text-ui-xs text-white/80">{t(urlError)}</p>}
      </form>
    )
  }

  const content = (
    <div className="space-y-5">
      <div className="flex flex-col items-center gap-3">
        <p id={`${id}-description`} className="text-center text-ui-xs leading-relaxed text-white/75">{t('vibe.settingsDescription')}</p>
        <SegmentedControl size="lg" data-vibe-section="" data-lg-no-drag=""
          aria-label={t('vibe.customizeTitle')} aria-controls={`${id}-section`} value={tab}
          onValueChange={(next) => switchTab(next as MenuTab)}
          items={[
            { value: 'background', label: t('vibe.tabBackground') },
            { value: 'audio', label: t('vibe.tabAudio') },
          ]} />
      </div>
      {notice && <p role="alert" className="text-ui-xs text-white/80">{t(notice)}</p>}
      {tab === 'background' ? (
        <section key={tab} id={`${id}-section`} aria-label={t('vibe.tabBackground')} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-ui-sm font-medium">{t('vibe.backgroundSource')}</p>
            <SegmentedControl size="lg" data-vibe-mode="" data-lg-no-drag=""
              aria-label={t('vibe.backgroundSource')} value={backgroundMode}
              onValueChange={(mode) => { clearFeedback(); settings().setBackgroundMode(mode as typeof backgroundMode) }}
              items={BG_MODES.map(({ mode, label }) => ({ value: mode, label: t(label) }))} />
          </div>
          {backgroundMode === 'single' && (
            <div className="space-y-3">
              <label className="block space-y-2 text-ui-sm font-medium">
                <span>{t('vibe.background')}</span>
                <Select size="lg" aria-label={t('vibe.background')} value={bgSource} disabled={busy} className={selectClass}
                  onValueChange={(source) => changeImageSource(source as ImageSource)}
                  items={Object.entries(IMAGE_SOURCES).map(([value, label]) => ({ value, label: t(label) }))} />
              </label>
              {bgSource === 'builtin' && (
                <figure className="relative overflow-hidden rounded-2xl">
                  <img className="h-32 w-full object-cover max-md:h-28" alt="" src={forest} />
                  <figcaption className="absolute bottom-3 left-3 isolate flex items-center gap-2 rounded-full px-3 py-2 text-ui-sm">
                    <VibeMaterial />
                    <Check size={16} aria-hidden />{t('vibe.forest')}
                  </figcaption>
                </figure>
              )}
              {bgSource === 'url' && urlForm('background')}
              {bgSource === 'file' && (
                <Button size="lg" onClick={() => void selectFile('background')} disabled={busy} className="w-full" icon={<File aria-hidden />}>
                  {t('vibe.selectLocalImage')}
                </Button>
              )}
              {currentImage !== 'builtin' && currentSource(background.value)}
              {bgSource !== 'builtin' && (
                <Button size="lg" onClick={() => changeImageSource('builtin')} icon={<RotateCcw aria-hidden />}>
                  {t('vibe.resetBackground')}
                </Button>
              )}
            </div>
          )}
          {backgroundMode === 'slideshow' && (
            <div className="space-y-3">
              <div className="flex gap-2">
                <Button size="lg" disabled={busy} onClick={() => void selectFolder('slideshow')} className="flex-1" icon={<FolderOpen aria-hidden />}>
                  {t(isWebUIMode ? 'vibe.sourceHostFolder' : 'vibe.selectFolder')}
                </Button>
                {slideshowFolder && <Button size="lg" onClick={() => settings().setSlideshowFolder(null)}>{t('vibe.clear')}</Button>}
              </div>
              {slideshowFolder && currentSource(slideshowFolder)}
              {range('vibe.slideshowInterval', slideshowIntervalSec, settings().setSlideshowIntervalSec, VIBE_SLIDESHOW_MIN_INTERVAL_SEC, VIBE_SLIDESHOW_MAX_INTERVAL_SEC, 5, 's')}
            </div>
          )}
          {backgroundMode === 'glass' && (
            <div className="space-y-3">
              <p className="text-ui-xs leading-relaxed text-white/75">{t('vibe.glassHint')}</p>
              {range('vibe.glassLevel', glassLevel, settings().setGlassLevel, 0, 100, 5)}
              {backgroundStatus === 'ready' && <p className="text-ui-xs leading-relaxed text-white/75">{t(GLASS_COPY[glassTrack])}</p>}
            </div>
          )}
          {backgroundStatus !== 'ready' && (
            <div role={backgroundStatus === 'error' ? 'alert' : 'status'} className="space-y-2 text-ui-xs leading-relaxed text-white/75">
              <p>{t(statusKey)}</p>
              {!needsFolder && backgroundStatus !== 'loading' && (
                <Button size="lg" onClick={() => settings().retryBackground()} icon={<RefreshCw aria-hidden />}>{t('vibe.backgroundRetry')}</Button>
              )}
            </div>
          )}
          <div className="space-y-2 border-t border-white/10 pt-4">
            {range('vibe.glassTransparency', glassTransparency, settings().setGlassTransparency)}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-40 flex-1 text-ui-xs leading-relaxed text-white/75">{t('vibe.glassTransparencyHint')}</p>
              <Button icon={<RotateCcw />} disabled={glassTransparency === DEFAULT_GLASS_TRANSPARENCY}
                onClick={() => settings().setGlassTransparency(DEFAULT_GLASS_TRANSPARENCY)}>
                {t('vibe.resetGlass')}
              </Button>
            </div>
          </div>
          <div>
            {range('vibe.readingOpacity', readingOpacity, settings().setReadingOpacity)}
            <p className="text-ui-xs leading-relaxed text-white/75">{t('vibe.readingOpacityHint')}</p>
          </div>
        </section>
      ) : (
        <section key={tab} id={`${id}-section`} aria-label={t('vibe.tabAudio')} className="space-y-4">
          <label className="block space-y-2 text-ui-sm font-medium">
            <span>{t('vibe.audioSource')}</span>
            <Select size="lg" aria-label={t('vibe.audioSource')} value={audioSource} disabled={busy} className={selectClass}
              onValueChange={(source) => changeAudioSource(source as AudioSource)}
              items={Object.entries(AUDIO_SOURCES).map(([value, label]) => ({ value, label: t(label) }))} />
          </label>
          {audioSource === 'url' && urlForm('music')}
          {audioSource === 'system' && <p className="text-ui-xs leading-relaxed text-white/75">{t('vibe.systemAudioHint')}</p>}
          {audioSource === 'off' && <p className="text-ui-sm leading-relaxed text-white/75">{t('vibe.audioSilentHint')}</p>}
          <div className="flex flex-wrap gap-2 empty:hidden">
            {(audioSource === 'file' || audioSource === 'off') && (
              <Button size="lg" disabled={busy} onClick={() => void selectFile('music')} className="flex-auto whitespace-nowrap" icon={<File aria-hidden />}>
                {t('vibe.selectLocalAudio')}
              </Button>
            )}
            {(audioSource === 'folder' || audioSource === 'off') && (
              <Button size="lg" disabled={busy} onClick={() => void selectFolder('music')} className="flex-auto whitespace-nowrap" icon={<FolderOpen aria-hidden />}>
                {t(isWebUIMode ? 'vibe.sourceHostFolder' : 'vibe.selectFolder')}
              </Button>
            )}
          </div>
          {isWebUIMode && (audioSource === 'folder' || audioSource === 'file') && <p className="text-ui-xs leading-relaxed text-white/75">{t('vibe.audioWebUILocalHint')}</p>}
          {currentAudio !== 'off' && currentSource(currentAudio === 'system' ? t('vibe.audioModeSystem') : musicFolder || music?.value || '')}
          {audioSource !== 'system' && audioSource !== 'off' && (
            <div className="border-t border-white/10 pt-4">
              {range('vibe.localVolume', volume, settings().setVolume)}
              <p className="text-ui-xs leading-relaxed text-white/75">{t('vibe.musicVolumeHint')}</p>
            </div>
          )}
          {currentAudio !== 'off' && onOpenPlayer && (
            <Button size="lg" variant="filled" className="w-full" onClick={onOpenPlayer} icon={<AudioLines aria-hidden />}>{t('vibe.openPlayer')}</Button>
          )}
        </section>
      )}
    </div>
  )

  // Both Glisse surfaces use a native modal dialog with a scrollable body.
  const dialog = {
    ref: dialogRef,
    open: true,
    onOpenChange: (open: boolean) => { if (!open) onClose() },
    title: t('vibe.customizeTitle'),
    closeButton: false,
    action: <Button size="lg" onClick={onClose} aria-label={t('common.close')} icon={<X aria-hidden />} />,
    'aria-modal': true,
    'aria-describedby': `${id}-description`,
    'data-theme': 'dark',
    className: 'vibe-customize [color-scheme:dark]',
  } as const
  return (
    <>
      {mobile ? <Sheet {...dialog}>{content}</Sheet> : <Modal {...dialog} size="lg">{content}</Modal>}
      {picker && (
        <HostFolderPicker variant="vibe" open onClose={() => setPicker(null)}
          onSelect={(path) => { applyFolder(picker, path); setPicker(null) }}
          initialPath={(picker === 'slideshow' ? slideshowFolder : musicFolder) || ipc.homeDir()} />
      )}
    </>
  )
}
