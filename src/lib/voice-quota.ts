import { ipc } from './ipc-client'

export const VOICE_DAILY_LIMIT_SECONDS = 10 * 60
export const VOICE_MAX_RECORDING_MS = 60_000

const VOICE_USAGE_KEY = 'clerkbox-voice-usage'

export interface VoiceUsage {
  date: string
  seconds: number
}

/** Local calendar day, so the quota resets at the user's midnight. */
export function voiceDateKey(date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function normalizeVoiceUsage(raw: unknown, date = voiceDateKey()): VoiceUsage {
  if (!raw || typeof raw !== 'object') return { date, seconds: 0 }
  const record = raw as { date?: unknown; seconds?: unknown }
  if (record.date !== date) return { date, seconds: 0 }
  const seconds = typeof record.seconds === 'number' && Number.isFinite(record.seconds)
    ? Math.min(VOICE_DAILY_LIMIT_SECONDS, Math.max(0, Math.floor(record.seconds)))
    : 0
  return { date, seconds }
}

export function addVoiceUsage(usage: VoiceUsage, durationMs: number): VoiceUsage {
  const seconds = Math.max(1, Math.ceil(Math.max(0, durationMs) / 1000))
  return {
    date: usage.date,
    seconds: Math.min(VOICE_DAILY_LIMIT_SECONDS, usage.seconds + seconds),
  }
}

export function remainingVoiceSeconds(usage: VoiceUsage): number {
  return Math.max(0, VOICE_DAILY_LIMIT_SECONDS - usage.seconds)
}

export function formatVoiceDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

export async function readVoiceUsage(): Promise<VoiceUsage> {
  try {
    const raw = await ipc.kvGet(VOICE_USAGE_KEY)
    return normalizeVoiceUsage(raw ? JSON.parse(raw) : null)
  } catch {
    return { date: voiceDateKey(), seconds: 0 }
  }
}

export async function recordVoiceUsage(durationMs: number): Promise<VoiceUsage> {
  const usage = await readVoiceUsage()
  const next = addVoiceUsage(usage, durationMs)
  try {
    await ipc.kvSet(VOICE_USAGE_KEY, JSON.stringify(next))
  } catch {
    // Quota bookkeeping must never block recognition; keep the in-memory limit.
  }
  return next
}
