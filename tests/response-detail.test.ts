import { describe, expect, it } from 'vitest'
import { DEFAULT_RESPONSE_DETAIL, normalizeResponseDetail, resolveResponseDetail, responseDetailInstruction } from '../src/lib/response-detail'

describe('response detail preferences', () => {
  it('defaults general mode to concise and coding mode to balanced', () => {
    expect(DEFAULT_RESPONSE_DETAIL).toEqual({ general: 'concise', coding: 'balanced' })
    expect(resolveResponseDetail('general', undefined, undefined)).toBe('concise')
    expect(resolveResponseDetail('coding', undefined, undefined)).toBe('balanced')
  })

  it('selects the preference belonging to the active interface mode', () => {
    expect(resolveResponseDetail('general', 'detailed', 'concise')).toBe('detailed')
    expect(resolveResponseDetail('coding', 'detailed', 'concise')).toBe('concise')
  })

  it('normalizes invalid stored values to the mode default', () => {
    expect(normalizeResponseDetail('unknown', 'balanced')).toBe('balanced')
    expect(resolveResponseDetail('general', 'unknown' as never, 'detailed')).toBe('concise')
  })

  it('provides distinct instructions for concise, balanced, and detailed replies', () => {
    expect(responseDetailInstruction('concise')).toContain('Keep the visible response concise.')
    expect(responseDetailInstruction('balanced')).toContain('Use a moderately concise level of detail.')
    expect(responseDetailInstruction('detailed')).toContain('Give a thorough, well-structured response.')
  })
})
