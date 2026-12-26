import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampSidebarWidth,
  getSidebarMaxWidth,
} from '../src/lib/sidebar-width'

describe('sidebar width clamping', () => {
  it('keeps normal widths inside min/max bounds', () => {
    expect(clampSidebarWidth(300, 1440)).toBe(300)
    expect(clampSidebarWidth(120, 1440)).toBe(MIN_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(900, 1920)).toBe(MAX_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, 1440)).toBe(256)
  })

  it('shrinks the upper bound dynamically on narrow viewports to protect main workspace', () => {
    expect(getSidebarMaxWidth(800)).toBe(320)
    expect(getSidebarMaxWidth(1280)).toBe(MAX_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(480, 800)).toBe(320)
    expect(clampSidebarWidth(300, 640)).toBe(MIN_SIDEBAR_WIDTH)
  })

  it('falls back safely for non-finite input', () => {
    expect(clampSidebarWidth(Number.NaN, 1440)).toBe(DEFAULT_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(Infinity, 1440)).toBe(DEFAULT_SIDEBAR_WIDTH)
    expect(getSidebarMaxWidth(0)).toBe(MAX_SIDEBAR_WIDTH)
  })
})
