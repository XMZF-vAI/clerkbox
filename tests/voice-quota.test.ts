import { describe, expect, it } from 'vitest'
import {
  VOICE_DAILY_LIMIT_SECONDS,
  addVoiceUsage,
  formatVoiceDuration,
  normalizeVoiceUsage,
  remainingVoiceSeconds,
} from '../src/lib/voice-quota'

const TODAY = '2026-11-24'

describe('voice input quota', () => {
  it('starts a new local day from zero', () => {
    expect(normalizeVoiceUsage({ date: '2026-11-23', seconds: 420 }, TODAY)).toEqual({ date: TODAY, seconds: 0 })
  })

  it('keeps today usage and ignores invalid stored values', () => {
    expect(normalizeVoiceUsage({ date: TODAY, seconds: 90 }, TODAY)).toEqual({ date: TODAY, seconds: 90 })
    expect(normalizeVoiceUsage({ date: TODAY, seconds: -5 }, TODAY)).toEqual({ date: TODAY, seconds: 0 })
    expect(normalizeVoiceUsage({ date: TODAY, seconds: 9999 }, TODAY)).toEqual({
      date: TODAY,
      seconds: VOICE_DAILY_LIMIT_SECONDS,
    })
    expect(normalizeVoiceUsage(null, TODAY)).toEqual({ date: TODAY, seconds: 0 })
  })

  it('rounds each submitted recording up and stops at ten minutes', () => {
    expect(addVoiceUsage({ date: TODAY, seconds: 0 }, 59_400)).toEqual({ date: TODAY, seconds: 60 })
    expect(addVoiceUsage({ date: TODAY, seconds: 590 }, 60_000)).toEqual({
      date: TODAY,
      seconds: VOICE_DAILY_LIMIT_SECONDS,
    })
  })

  it('reports the remaining allowance', () => {
    expect(remainingVoiceSeconds({ date: TODAY, seconds: 90 })).toBe(VOICE_DAILY_LIMIT_SECONDS - 90)
    expect(remainingVoiceSeconds({ date: TODAY, seconds: VOICE_DAILY_LIMIT_SECONDS })).toBe(0)
    expect(remainingVoiceSeconds({ date: TODAY, seconds: VOICE_DAILY_LIMIT_SECONDS + 30 })).toBe(0)
  })

  it('formats the remaining time as m:ss', () => {
    expect(formatVoiceDuration(0)).toBe('0:00')
    expect(formatVoiceDuration(9 * 60 + 5)).toBe('9:05')
    expect(formatVoiceDuration(VOICE_DAILY_LIMIT_SECONDS)).toBe('10:00')
  })
})
