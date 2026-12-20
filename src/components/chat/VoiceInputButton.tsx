import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { Loader2, Mic, Square } from 'lucide-react'
import { Button } from 'glisse'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import { registerVoiceController } from '../../lib/voice-control'
import { VOICE_MAX_RECORDING_MS, formatVoiceDuration, readVoiceUsage, recordVoiceUsage, remainingVoiceSeconds } from '../../lib/voice-quota'

type VoicePhase = 'idle' | 'starting' | 'recording' | 'recognizing'
type VoiceLimitReason = 'single' | 'daily'

type VoiceInputButtonProps = {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  sessionId: string
  language: 'zh' | 'en'
  vibe?: boolean
  disabled?: boolean
  onInsert: (text: string, selection: { start: number; end: number }) => void
  onError: (message: string) => void
}

const MIN_RECORDING_MS = 350
const MAX_WAV_BYTES = 3 * 1024 * 1024
const TARGET_SAMPLE_RATE = 16_000

type Capture = {
  attempt: number
  sessionId: string
  stream: MediaStream
  context: AudioContext
  source: MediaStreamAudioSourceNode
  processor: ScriptProcessorNode
  sink: GainNode
  chunks: Float32Array[]
  startedAt: number
  limitMs: number
  limitReason: VoiceLimitReason
  selection: { start: number; end: number }
}

function encodeWav(samples: Float32Array[], sourceSampleRate: number, maxSourceSamples?: number): Uint8Array {
  const totalLength = samples.reduce((length, chunk) => length + chunk.length, 0)
  const sourceLength = maxSourceSamples === undefined
    ? totalLength
    : Math.min(totalLength, Math.max(0, Math.floor(maxSourceSamples)))
  const source = new Float32Array(sourceLength)
  let offset = 0
  for (const chunk of samples) {
    if (offset >= sourceLength) break
    const take = Math.min(chunk.length, sourceLength - offset)
    source.set(take === chunk.length ? chunk : chunk.subarray(0, take), offset)
    offset += take
  }

  const ratio = sourceSampleRate / TARGET_SAMPLE_RATE
  const outputLength = Math.floor(source.length / ratio)
  const bytes = new Uint8Array(44 + outputLength * 2)
  const view = new DataView(bytes.buffer)
  const writeString = (position: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(position + index, value.charCodeAt(index))
  }

  writeString(0, 'RIFF')
  view.setUint32(4, 36 + outputLength * 2, true)
  writeString(8, 'WAVE')
  writeString(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, TARGET_SAMPLE_RATE, true)
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeString(36, 'data')
  view.setUint32(40, outputLength * 2, true)

  for (let index = 0; index < outputLength; index += 1) {
    const start = Math.floor(index * ratio)
    const end = Math.min(source.length, Math.floor((index + 1) * ratio))
    let total = 0
    for (let sampleIndex = start; sampleIndex < Math.max(start + 1, end); sampleIndex += 1) {
      total += source[Math.min(sampleIndex, source.length - 1)] || 0
    }
    const value = total / Math.max(1, end - start)
    const clamped = Math.max(-1, Math.min(1, value))
    view.setInt16(44 + index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
  }
  return bytes
}

export default function VoiceInputButton({
  textareaRef,
  sessionId,
  language,
  vibe = false,
  disabled = false,
  onInsert,
  onError,
}: VoiceInputButtonProps) {
  const { t } = useTranslation()
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null)
  const captureRef = useRef<Capture | null>(null)
  const phaseRef = useRef<VoicePhase>('idle')
  const attemptRef = useRef(0)
  const sessionRef = useRef(sessionId)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const waveBarsRef = useRef<Array<HTMLSpanElement | null>>([])
  const waveFrameRef = useRef<number | null>(null)
  const waveLevelRef = useRef(0)
  const waveReducedRef = useRef(false)

  const setCurrentPhase = (next: VoicePhase) => {
    phaseRef.current = next
    setPhase(next)
  }

  // Drive the recording meter from real microphone RMS, with a soft idle
  // motion so the control still reads as "listening" between syllables.
  const renderWave = useCallback((now: number) => {
    const bars = waveBarsRef.current
    const level = waveLevelRef.current
    for (let index = 0; index < bars.length; index += 1) {
      const bar = bars[index]
      if (!bar) continue
      if (waveReducedRef.current) {
        const shape = 0.55 + 0.45 * Math.sin(((index + 1) / (bars.length + 1)) * Math.PI)
        bar.style.height = `${(4 + level * 12 * shape).toFixed(1)}px`
        bar.style.opacity = String(0.45 + level * 0.55)
      } else {
        const idle = 0.22 + 0.16 * Math.sin(now / 210 + index * 1.15)
        const amplitude = Math.min(1, Math.max(0, idle + level * 1.15))
        bar.style.height = `${(4 + amplitude * 12).toFixed(1)}px`
        bar.style.opacity = String(0.4 + amplitude * 0.6)
      }
    }
    if (!waveReducedRef.current) waveFrameRef.current = requestAnimationFrame(renderWave)
  }, [])

  const stopWave = useCallback(() => {
    if (waveFrameRef.current !== null) {
      cancelAnimationFrame(waveFrameRef.current)
      waveFrameRef.current = null
    }
    waveLevelRef.current = 0
  }, [])

  const closeCapture = useCallback((capture: Capture | null) => {
    stopWave()
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current)
      timeoutRef.current = null
    }
    if (!capture) return
    capture.processor.onaudioprocess = null
    capture.processor.disconnect()
    capture.sink.disconnect()
    capture.source.disconnect()
    capture.stream.getTracks().forEach((track) => track.stop())
    void capture.context.close().catch(() => {})
  }, [stopWave])

  const cancel = useCallback(() => {
    attemptRef.current += 1
    const capture = captureRef.current
    captureRef.current = null
    closeCapture(capture)
    setCurrentPhase('idle')
  }, [closeCapture])

  const finish = useCallback(async (limitReason?: VoiceLimitReason) => {
    const capture = captureRef.current
    if (!capture || phaseRef.current !== 'recording') return
    captureRef.current = null
    const duration = Date.now() - capture.startedAt
    const attempt = capture.attempt
    const sampleRate = capture.context.sampleRate
    const limitMs = capture.limitMs
    const hitDailyLimit = limitReason === 'daily'
    closeCapture(capture)
    setCurrentPhase('idle')

    if (duration < MIN_RECORDING_MS) {
      onError(t('chat.voiceTooShort'))
      return
    }

    const effectiveDuration = Math.min(duration, limitMs)
    const maxSourceSamples = Math.floor((limitMs / 1000) * sampleRate)
    const wav = encodeWav(capture.chunks, sampleRate, maxSourceSamples)
    if (wav.byteLength > MAX_WAV_BYTES) {
      onError(t('chat.voiceTooLong'))
      return
    }
    if (attemptRef.current !== attempt || sessionRef.current !== capture.sessionId) return

    setCurrentPhase('recognizing')
    try {
      try {
        const usage = await recordVoiceUsage(effectiveDuration)
        setRemainingSeconds(remainingVoiceSeconds(usage))
      } catch {
        // Quota bookkeeping must not block the recognition request.
      }
      const result = await ipc.recognizeVoice(wav, language)
      if (attemptRef.current !== attempt || sessionRef.current !== capture.sessionId) return
      const text = result.text.trim()
      if (!text) {
        onError(t('chat.voiceFailed'))
        return
      }
      onInsert(text, capture.selection)
      if (hitDailyLimit) onError(t('chat.voiceDailyLimit'))
    } catch {
      if (attemptRef.current === attempt && sessionRef.current === capture.sessionId) onError(t('chat.voiceFailed'))
    } finally {
      if (attemptRef.current === attempt && sessionRef.current === capture.sessionId) setCurrentPhase('idle')
    }
  }, [closeCapture, language, onError, onInsert, t])

  const finishRef = useRef(finish)
  finishRef.current = finish

  const start = useCallback(async () => {
    if (phaseRef.current !== 'idle') return
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') {
      onError(t('chat.voiceUnsupported'))
      return
    }

    const attempt = ++attemptRef.current
    setCurrentPhase('starting')
    const input = textareaRef.current
    const selection = {
      start: input?.selectionStart ?? 0,
      end: input?.selectionEnd ?? 0,
    }
    let pendingStream: MediaStream | null = null
    let pendingContext: AudioContext | null = null

    try {
      const configured = await ipc.voiceRecognitionStatus()
      if (attemptRef.current !== attempt || sessionRef.current !== sessionId) return
      if (!configured) {
        setCurrentPhase('idle')
        onError(t('chat.voiceNotConfigured'))
        return
      }

      const usage = await readVoiceUsage()
      if (attemptRef.current !== attempt || sessionRef.current !== sessionId) return
      const remaining = remainingVoiceSeconds(usage)
      setRemainingSeconds(remaining)
      if (remaining <= 0) {
        setCurrentPhase('idle')
        onError(t('chat.voiceDailyLimit'))
        return
      }
      const limitMs = Math.min(VOICE_MAX_RECORDING_MS, remaining * 1000)
      const limitReason: VoiceLimitReason = remaining * 1000 < VOICE_MAX_RECORDING_MS ? 'daily' : 'single'

      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
      pendingStream = stream
      if (attemptRef.current !== attempt || sessionRef.current !== sessionId) {
        stream.getTracks().forEach((track) => track.stop())
        pendingStream = null
        return
      }
      const context = new AudioContext()
      pendingContext = context
      await context.resume()
      if (attemptRef.current !== attempt || sessionRef.current !== sessionId) {
        stream.getTracks().forEach((track) => track.stop())
        pendingStream = null
        await context.close().catch(() => {})
        pendingContext = null
        return
      }
      const source = context.createMediaStreamSource(stream)
      const processor = context.createScriptProcessor(4096, 1, 1)
      const sink = context.createGain()
      sink.gain.value = 0
      const capture: Capture = {
        attempt,
        sessionId,
        stream,
        context,
        source,
        processor,
        sink,
        chunks: [],
        startedAt: Date.now(),
        limitMs,
        limitReason,
        selection,
      }
      processor.onaudioprocess = (event) => {
        if (captureRef.current !== capture) return
        const channel = event.inputBuffer.getChannelData(0)
        capture.chunks.push(new Float32Array(channel))
        let sum = 0
        for (let index = 0; index < channel.length; index += 1) {
          const value = channel[index]
          sum += value * value
        }
        const rms = Math.sqrt(sum / Math.max(1, channel.length))
        const level = Math.min(1, Math.max(0, (rms - 0.004) * 16))
        waveLevelRef.current = Math.max(level, waveLevelRef.current * 0.82)
        if (waveReducedRef.current) renderWave(performance.now())
      }
      source.connect(processor)
      processor.connect(sink)
      sink.connect(context.destination)
      captureRef.current = capture
      pendingStream = null
      pendingContext = null
      setCurrentPhase('recording')
      timeoutRef.current = setTimeout(() => void finishRef.current(limitReason), limitMs)
    } catch (error) {
      pendingStream?.getTracks().forEach((track) => track.stop())
      if (pendingContext && pendingContext.state !== 'closed') void pendingContext.close().catch(() => {})
      if (attemptRef.current !== attempt || sessionRef.current !== sessionId) return
      setCurrentPhase('idle')
      const name = error instanceof DOMException ? error.name : ''
      onError(name === 'NotAllowedError' || name === 'PermissionDeniedError'
        ? t('chat.voicePermissionDenied')
        : name === 'NotFoundError' || name === 'DevicesNotFoundError'
          ? t('chat.voiceUnsupported')
          : t('chat.voiceFailed'))
    }
  }, [onError, renderWave, sessionId, t, textareaRef])

  useEffect(() => {
    if (phase !== 'recording') {
      stopWave()
      return
    }
    waveReducedRef.current = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
    waveLevelRef.current = 0
    renderWave(performance.now())
    return stopWave
  }, [phase, renderWave, stopWave])

  useEffect(() => {
    let active = true
    void readVoiceUsage()
      .then((usage) => { if (active) setRemainingSeconds(remainingVoiceSeconds(usage)) })
      .catch(() => {})
    return () => { active = false }
  }, [])

  useEffect(() => {
    sessionRef.current = sessionId
    cancel()
  }, [cancel, sessionId])

  // 快捷键控制面：命令表通过这份注册表触发开始/结束录音。
  // 撤销函数保证按钮卸载（没有输入框）后快捷键不会再凭空启动录音。
  useEffect(() => {
    return registerVoiceController({
      start: () => { if (!disabled) void start() },
      stop: () => { void finish() },
      isRecording: () => phaseRef.current === 'recording' || phaseRef.current === 'starting',
    })
  }, [disabled, finish, start])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (phaseRef.current === 'starting' || phaseRef.current === 'recording')) {
        event.preventDefault()
        cancel()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [cancel])

  useEffect(() => () => {
    attemptRef.current += 1
    closeCapture(captureRef.current)
    captureRef.current = null
  }, [closeCapture])

  const recording = phase === 'recording'
  const exhausted = remainingSeconds !== null && remainingSeconds <= 0
  const label = recording
    ? t('chat.voiceRecording')
    : phase === 'starting' || phase === 'recognizing'
      ? t('chat.voiceRecognizing')
      : exhausted ? t('chat.voiceDailyLimitShort') : t('chat.voiceStart')
  const title = phase === 'idle' && remainingSeconds !== null && remainingSeconds > 0
    ? `${label} · ${t('chat.voiceRemaining', { time: formatVoiceDuration(remainingSeconds) })}`
    : label
  const busy = phase === 'starting' || phase === 'recognizing'
  const toggle = () => recording ? void finish() : phase === 'idle' ? void start() : undefined
  const meter = recording && (
    <span className="flex h-4 items-center gap-[2px]" aria-hidden="true">
      {Array.from({ length: 5 }, (_, index) => (
        <span
          key={index}
          ref={(element) => { waveBarsRef.current[index] = element }}
          className="w-0.5 rounded-full bg-current motion-reduce:transition-[height] motion-reduce:duration-150"
          style={{ height: '4px', opacity: 0.5 }}
        />
      ))}
    </span>
  )
  if (vibe) return (
    <>
      <Button
        icon={recording ? <Square fill="currentColor" /> : <Mic />}
        onClick={toggle}
        loading={busy}
        disabled={disabled && phase === 'idle'}
        destructive={recording}
        aria-label={title}
        aria-pressed={recording}
        title={title}
        className="shrink-0"
      >{recording ? meter : null}</Button>
      <span className="sr-only" aria-live="polite">{label}</span>
    </>
  )
  return (
    <button
      type="button"
      onClick={toggle}
      disabled={busy || (disabled && phase === 'idle')}
      aria-label={title}
      aria-pressed={recording}
      title={title}
      className={`md-focus relative flex h-8 flex-shrink-0 items-center justify-center gap-1 rounded-md3-sm transition-[width,background-color,color] duration-200 ease-out motion-reduce:transition-none max-md:h-11 ${
        recording ? 'w-[62px] px-1.5 max-md:w-[78px]' : 'w-8 max-md:w-11'
      } disabled:cursor-wait disabled:opacity-40 ${
        recording
          ? 'bg-md-error/15 text-md-error'
          : phase === 'recognizing'
            ? 'bg-md-tertiary/15 text-md-tertiary'
            : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer'
      }`}
    >
      {recording ? (
        <>
          {meter}
          <Square size={13} fill="currentColor" aria-hidden="true" />
        </>
      ) : busy
        ? <Loader2 size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : <Mic size={16} aria-hidden="true" />}
      <span className="sr-only" aria-live="polite">{label}</span>
    </button>
  )
}
