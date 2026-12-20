import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Select, Slider } from 'glisse'
import { AlertCircle, Music, Pause, Play, RotateCcw, SkipBack, SkipForward, Volume2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useVibeStore, type VibeMusic } from '../../stores/vibe-store'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import {
  AudioPlaybackIntent, AudioSourceError, audioTrackName, audioTracksFromFolder,
  clampAudioPosition, formatAudioTime, resolveAudioSource, type AudioFailure, type AudioTrack,
} from '../../lib/vibe-audio'
import type { SystemMediaState, VibeMediaCommand } from '../../types/ipc'

const failureKeys: Record<AudioFailure, string> = {
  unavailable: 'vibe.audioUnavailable',
  'empty-folder': 'vibe.audioEmptyFolder',
  'web-local-unavailable': 'vibe.audioWebUILocalUnsupported',
  'too-large': 'vibe.audioFileTooLarge',
}
const statusKeys = {
  loading: 'vibe.audioLoading',
  ready: 'vibe.audioReady',
  playing: 'vibe.audioPlaying',
  paused: 'vibe.audioPaused',
  blocked: 'vibe.audioInteractionRequired',
  error: 'vibe.audioLoadFailed',
}

export default function VibeMusicPlayer({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const mode = useVibeStore((state) => state.audioMode)
  const music = useVibeStore((state) => state.music)
  const folder = useVibeStore((state) => state.musicFolder)
  if (mode === 'system') return active ? <SystemMusicPlayer /> : null
  if (!music && !folder) return active ? (
    <div role="status" className="space-y-1">
      <p className="text-ui-sm font-medium">{t('vibe.audioOff')}</p>
      <p className="text-ui-xs leading-relaxed text-white/70">{t('vibe.audioOffHint')}</p>
    </div>
  ) : null
  // Avoid serializing uploaded audio (potentially several MB) into a second string.
  const key = folder ? `folder:${folder}` : music?.value
  return <LocalMusicPlayer key={key} active={active} music={music} folder={folder} />
}

function Recovery({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="space-y-3 text-ui-xs text-white/80">
      <p className="flex items-start gap-2 leading-relaxed"><AlertCircle size={15} className="mt-0.5 shrink-0" aria-hidden /><span className="min-w-0 break-words">{message}</span></p>
      <Button size="lg" onClick={onRetry} className="w-full" icon={<RotateCcw aria-hidden />}>{t('vibe.audioRetry')}</Button>
    </div>
  )
}

function PlaybackControls({ playing, canPlay = true, busy = false, onToggle, onSkip }: {
  playing: boolean
  canPlay?: boolean
  busy?: boolean
  onToggle: () => void
  onSkip?: (step: -1 | 1) => void
}) {
  const { t } = useTranslation()
  const action = t(playing ? 'vibe.pause' : 'vibe.play')
  return (
    <div className="flex items-center justify-center gap-4">
      {onSkip && <Button size="lg" icon={<SkipBack aria-hidden />} onClick={() => onSkip(-1)} disabled={busy}
        aria-label={t('vibe.previousTrack')} title={t('vibe.previousTrack')} />}
      <Button size="lg" variant="filled" onClick={onToggle} disabled={busy || !canPlay}
        aria-label={action} title={action}
        loading={busy} icon={playing ? <Pause aria-hidden /> : <Play aria-hidden />} />
      {onSkip && <Button size="lg" icon={<SkipForward aria-hidden />} onClick={() => onSkip(1)} disabled={busy}
        aria-label={t('vibe.nextTrack')} title={t('vibe.nextTrack')} />}
    </div>
  )
}

function LocalMusicPlayer({ active, music, folder }: { active: boolean; music: VibeMusic | null; folder: string | null }) {
  const { t } = useTranslation()
  const volume = useVibeStore((state) => state.volume)
  const setVolume = useVibeStore((state) => state.setVolume)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const intent = useRef(new AudioPlaybackIntent())
  const hasPlayed = useRef(false)
  const [tracks, setTracks] = useState<AudioTrack[]>([])
  const [index, setIndex] = useState(0)
  const [resolved, setResolved] = useState<{ track: AudioTrack; src: string; retry: number } | null>(null)
  const [opened, setOpened] = useState(active)
  const [folderRetry, setFolderRetry] = useState(0)
  const [trackRetry, setTrackRetry] = useState(0)
  const [status, setStatus] = useState<keyof typeof statusKeys>('loading')
  const [failure, setFailure] = useState<AudioFailure | null>(null)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(0)
  const [scrub, setScrub] = useState<number | null>(null)
  const scrubRef = useRef<number | null>(null)
  const track = tracks[index]
  const source = resolved && resolved.track === track && resolved.retry === trackRetry ? resolved.src : ''
  const song = music?.value
  const local = music?.type === 'local'
  const trackOptions = useMemo(() => tracks.map((item, i) => ({ value: String(i), label: item.name })), [tracks])

  // Load only on first open. Closing the panel keeps local playback and position intact.
  useEffect(() => { if (active) setOpened(true) }, [active])

  useEffect(() => {
    if (!opened) return
    let cancelled = false
    intent.current.resetSource()
    hasPlayed.current = false
    audioRef.current?.pause()
    setResolved(null)
    setFailure(null)
    setTracks([])
    setIndex(0)
    setStatus('loading')
    void (async () => {
      try {
        let next: AudioTrack[]
        if (folder) {
          let entries
          try { entries = await ipc.listDir(folder) }
          catch { throw new AudioSourceError(isWebUIMode ? 'web-local-unavailable' : 'unavailable') }
          next = audioTracksFromFolder(folder, entries)
          if (!next.length) throw new AudioSourceError('empty-folder')
        } else {
          next = song ? [{ name: audioTrackName(song), value: song, local }] : []
        }
        if (!cancelled) setTracks(next)
      } catch (error) {
        if (!cancelled) {
          setFailure(error instanceof AudioSourceError ? error.reason : 'unavailable')
          setStatus('error')
        }
      }
    })()
    return () => { cancelled = true; intent.current.resetSource() }
  }, [song, local, folder, opened, folderRetry])

  useEffect(() => {
    let cancelled = false
    intent.current.changeTrack()
    audioRef.current?.pause()
    setResolved(null)
    setPosition(0)
    setDuration(0)
    scrubRef.current = null
    setScrub(null)
    if (!track) return
    setFailure(null)
    setStatus('loading')
    void resolveAudioSource(track, {
      webUI: isWebUIMode,
      fileExists: (path) => ipc.fileExists(path),
      readFileBase64: (path) => ipc.readFileBase64(path),
    }).then((src) => {
      if (!cancelled) setResolved({ track, src, retry: trackRetry })
    }).catch((error) => {
      if (!cancelled) {
        intent.current.pause()
        setFailure(error instanceof AudioSourceError ? error.reason : 'unavailable')
        setStatus('error')
      }
    })
    return () => { cancelled = true; intent.current.changeTrack() }
  }, [track, trackRetry])

  const attemptPlayback = useCallback(async () => {
    const audio = audioRef.current
    if (!audio) return
    const outcome = await intent.current.play(audio)
    if (outcome === 'stale' || outcome === 'idle') return
    setStatus(outcome)
    if (outcome === 'error') setFailure('unavailable')
  }, [])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !source) return
    audio.volume = volume / 100
    if (intent.current.wantsPlayback) void attemptPlayback()
    return () => {
      // React may have already pointed audioRef at the next track.
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
  }, [source, attemptPlayback])

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume / 100
  }, [volume])

  const togglePlayback = () => {
    const audio = audioRef.current
    if (!audio || !source) return
    if (intent.current.wantsPlayback) {
      intent.current.pause()
      audio.pause()
      setStatus('paused')
    } else {
      hasPlayed.current = true
      intent.current.request()
      setFailure(null)
      setStatus('loading')
      void attemptPlayback()
    }
  }

  const selectTrack = (next: number) => {
    if (next === index || !tracks[next]) return
    intent.current.changeTrack()
    audioRef.current?.pause()
    setIndex(next)
  }
  const changeTrack = (step: number) => selectTrack((index + step + tracks.length) % tracks.length)
  const retry = () => track ? setTrackRetry((value) => value + 1) : setFolderRetry((value) => value + 1)

  const readPosition = useCallback(() => {
    const audio = audioRef.current
    if (!audio) return
    const total = Number.isFinite(audio.duration) ? audio.duration : 0
    setDuration(total)
    if (scrubRef.current === null) setPosition(clampAudioPosition(audio.currentTime, total))
  }, [])
  useEffect(() => { if (active) readPosition() }, [active, readPosition])

  const commitSeek = () => {
    const value = scrubRef.current
    if (value === null) return
    scrubRef.current = null
    setScrub(null)
    const audio = audioRef.current
    if (!audio || duration <= 0) return
    try {
      audio.currentTime = clampAudioPosition(value, duration)
      setPosition(audio.currentTime)
    } catch { /* Metadata may have changed between a drag and its commit. */ }
  }

  if (!opened) return null
  if (!track) return failure
    ? <Recovery message={t(failureKeys[failure])} onRetry={retry} />
    : <p role="status" className="text-ui-xs text-white/70">{t('vibe.audioLoading')}</p>

  const displayPosition = clampAudioPosition(scrub ?? position, duration)
  const playingIntent = intent.current.wantsPlayback
  const name = track.name || t(song?.startsWith('data:') ? 'vibe.sourceFile' : 'vibe.unknownAudio')
  const markReady = () => {
    if (intent.current.wantsPlayback) return
    setStatus((current) => current === 'blocked' || current === 'error' ? current : hasPlayed.current ? 'paused' : 'ready')
  }

  return (
    <section className="min-w-0 w-full max-w-full space-y-3 text-white/90" aria-label={t('vibe.tabAudio')}>
      <audio key={`${index}:${trackRetry}`} ref={audioRef} src={source || undefined} preload="metadata" loop={tracks.length === 1}
        onLoadedMetadata={() => { readPosition(); markReady() }}
        onCanPlay={markReady}
        onTimeUpdate={active ? readPosition : undefined}
        onPlay={() => { if (intent.current.wantsPlayback) setStatus('playing'); else audioRef.current?.pause() }}
        onPlaying={() => { if (intent.current.wantsPlayback) setStatus('playing') }}
        onPause={({ currentTarget }) => {
          if (!hasPlayed.current || currentTarget.ended || !currentTarget.paused) return
          intent.current.pause()
          setStatus((current) => current === 'blocked' || current === 'error' ? current : 'paused')
        }}
        onWaiting={() => { if (intent.current.wantsPlayback) setStatus('loading') }}
        onEnded={() => { if (intent.current.wantsPlayback) changeTrack(1) }}
        onError={() => { if (source) { intent.current.pause(); setStatus('error'); setFailure('unavailable') } }} />
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/10"><Music size={18} aria-hidden /></span>
        <div className="min-w-0 flex-1">
          {tracks.length > 1 ? (
            <Select size="lg" aria-label={t('vibe.selectTrack')} title={name} value={String(index)} items={trackOptions}
              onValueChange={(value) => selectTrack(Number(value))}
              className="w-full [color-scheme:dark] [&_select]:w-full [&_select]:min-w-0 [&_select]:truncate" />
          ) : <p className="truncate text-ui-sm font-medium" title={name}>{name}</p>}
          {!failure && <p role="status" className="mt-1 text-ui-xs leading-relaxed text-white/70">{t(statusKeys[status])}{tracks.length > 1 && <span className="ml-2 font-mono tabular-nums">{index + 1}/{tracks.length}</span>}</p>}
        </div>
      </div>
      {failure ? <Recovery message={t(failureKeys[failure])} onRetry={retry} /> : <>
        <PlaybackControls playing={playingIntent}
          canPlay={!!source && status !== 'error'} onToggle={togglePlayback} onSkip={tracks.length > 1 ? changeTrack : undefined} />
        <div className="min-w-0">
          <Slider min={0} max={duration || 1} step={0.1} value={displayPosition} disabled={!source || duration <= 0}
            onValueChange={(value) => { scrubRef.current = value; setScrub(value) }}
            onPointerUp={commitSeek} onKeyUp={commitSeek} onBlur={commitSeek} onPointerCancel={commitSeek}
            aria-label={t('vibe.seek')} aria-valuetext={`${formatAudioTime(displayPosition * 1000)} / ${formatAudioTime(duration * 1000)}`} />
          <div className="flex justify-between gap-2 font-mono text-ui-xs tabular-nums text-white/75"><span>{formatAudioTime(displayPosition * 1000)}</span><span>{formatAudioTime(duration * 1000)}</span></div>
        </div>
        <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 text-white/75">
          <Volume2 size={16} aria-hidden />
          <Slider min={0} max={100} value={volume} onValueChange={setVolume} aria-label={t('vibe.localVolume')} aria-valuetext={`${volume}%`} />
          <span className="w-10 text-right font-mono text-ui-xs tabular-nums">{volume}%</span>
        </div>
      </>}
    </section>
  )
}

function SystemMusicPlayer() {
  const { t } = useTranslation()
  const [state, setState] = useState<SystemMediaState | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [position, setPosition] = useState(0)
  const [scrub, setScrub] = useState<number | null>(null)
  const [volume, setVolume] = useState<number | null>(null)
  const scrubRef = useRef<number | null>(null)
  const volumeDraft = useRef<number | null>(null)
  const mounted = useRef(true)
  const revision = useRef(0)

  const pull = useCallback(async () => {
    const request = ++revision.current
    try {
      const snapshot = await ipc.vibeMediaGetState()
      if (revision.current === request) { setState(snapshot); setFailed(!snapshot) }
    } catch { if (revision.current === request) setFailed(true) }
    finally { if (revision.current === request) setLoading(false) }
  }, [])

  useEffect(() => {
    mounted.current = true
    let disposed = false
    let poll: number | undefined
    const refresh = async () => {
      await pull()
      if (!disposed && isWebUIMode) poll = window.setTimeout(refresh, 2000)
    }
    const off = ipc.onVibeMediaState((snapshot) => {
      revision.current++
      setState(snapshot)
      setLoading(false)
      setFailed(false)
    })
    void refresh()
    return () => {
      disposed = true
      mounted.current = false
      revision.current++
      off()
      if (poll !== undefined) window.clearTimeout(poll)
      // Stops observation, not playback in the user's external media application.
      void ipc.vibeMediaStop().catch(() => {})
    }
  }, [pull])

  useEffect(() => {
    if (!state) return
    if (scrubRef.current === null) setPosition(state.positionMs ?? 0)
    if (volumeDraft.current === null) setVolume(state.volume ?? null)
  }, [state])

  useEffect(() => {
    scrubRef.current = null
    setScrub(null)
    setPosition(state?.positionMs ?? 0)
  }, [state?.title, state?.artist, state?.durationMs])

  useEffect(() => {
    if (state?.status !== 'Playing') return
    const timer = window.setInterval(() => {
      if (scrubRef.current === null) setPosition((current) => clampAudioPosition(current + 500, state.durationMs ?? 0))
    }, 500)
    return () => window.clearInterval(timer)
  }, [state?.status, state?.durationMs])

  const send = async (command: VibeMediaCommand) => {
    setBusy(true)
    setFailed(false)
    try {
      if (!(await ipc.vibeMediaCommand(command))) throw new Error('media command unavailable')
      if (mounted.current) await pull()
    } catch { if (mounted.current) setFailed(true) }
    finally { if (mounted.current) setBusy(false) }
  }

  const duration = state?.durationMs ?? 0
  const displayPosition = clampAudioPosition(scrub ?? position, duration)
  const playing = state?.status === 'Playing'
  const available = !!state?.available
  const commitSeek = () => {
    const value = scrubRef.current
    if (value === null) return
    scrubRef.current = null
    setScrub(null)
    setPosition(clampAudioPosition(value, duration))
    void send({ type: 'seek', positionMs: clampAudioPosition(value, duration) })
  }
  const commitVolume = () => {
    const value = volumeDraft.current
    if (value === null) return
    volumeDraft.current = null
    void send({ type: 'volume', volume: value })
  }
  const retry = () => { setLoading(true); setFailed(false); void pull() }

  if (!state && failed) return <Recovery message={t('vibe.audioSystemUnavailable')} onRetry={retry} />
  if (!state) return <p role="status" className="text-ui-xs text-white/70">{t('vibe.audioLoading')}</p>

  return (
    <section className="min-w-0 w-full max-w-full space-y-3 text-white/90" aria-label={t('vibe.audioModeSystem')}>
      <div className="flex min-w-0 items-center gap-3">
        {state?.cover ? <img src={state.cover} alt="" className="h-10 w-10 shrink-0 rounded-md3-sm object-cover" /> : <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/10"><Music size={18} aria-hidden /></span>}
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui-sm font-medium" title={state?.title}>{state?.title || t('vibe.audioModeSystem')}</p>
          <p role="status" aria-live="polite" className="mt-0.5 text-ui-xs leading-relaxed text-white/75">{loading ? t('vibe.audioLoading') : !available ? t('vibe.audioNoSystemSession') : t(playing ? 'vibe.audioPlaying' : 'vibe.audioPaused')}</p>
          {state?.artist && <p className="mt-0.5 truncate text-ui-xs text-white/75" title={state.artist}>{state.artist}</p>}
        </div>
      </div>
      {available && <>
        <PlaybackControls playing={playing} busy={busy}
          onToggle={() => void send({ type: playing ? 'pause' : 'play' })}
          onSkip={(step) => void send({ type: step < 0 ? 'prev' : 'next' })} />
        <div className="min-w-0">
          <Slider min={0} max={duration || 1} step={1000} value={displayPosition} disabled={duration <= 0 || busy}
            onValueChange={(value) => { scrubRef.current = value; setScrub(value) }}
            onPointerUp={commitSeek} onKeyUp={commitSeek} onBlur={commitSeek} onPointerCancel={commitSeek}
            aria-label={t('vibe.seek')} aria-valuetext={`${formatAudioTime(displayPosition)} / ${formatAudioTime(duration)}`} />
          <div className="flex justify-between gap-2 font-mono text-ui-xs tabular-nums text-white/75"><span>{formatAudioTime(displayPosition)}</span><span>{formatAudioTime(duration)}</span></div>
        </div>
      </>}
      <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 text-white/75">
        <Volume2 size={16} aria-hidden />
        <Slider min={0} max={100} value={volume ?? 0} disabled={volume === null || busy}
          onValueChange={(value) => { volumeDraft.current = value; setVolume(value) }}
          onPointerUp={commitVolume} onKeyUp={commitVolume} onBlur={commitVolume} onPointerCancel={commitVolume}
          aria-label={t('vibe.volume')} aria-valuetext={volume === null ? t('vibe.audioSystemUnavailable') : `${volume}%`} />
        <span className="w-10 text-right font-mono text-ui-xs tabular-nums">{volume === null ? '—' : `${volume}%`}</span>
      </div>
      {failed && <Recovery message={t('vibe.audioSystemUnavailable')} onRetry={retry} />}
      {!loading && !available && !failed && <Button size="lg" className="w-full" onClick={retry} icon={<RotateCcw aria-hidden />}>{t('vibe.audioRetry')}</Button>}
    </section>
  )
}
