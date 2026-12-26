import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WORKBENCH_WIDTH,
  MAX_WORKBENCH_WIDTH,
  MIN_WORKBENCH_WIDTH,
  clampWorkbenchWidth,
} from '../src/stores/workbench-store'

describe('workbench width dynamic clamping', () => {
  it('keeps default range on wide screens with normal left sidebar', () => {
    expect(clampWorkbenchWidth(460, 1920, 256)).toBe(460)
    expect(clampWorkbenchWidth(900, 1920, 256)).toBe(MAX_WORKBENCH_WIDTH)
    expect(clampWorkbenchWidth(100, 1920, 256)).toBe(MIN_WORKBENCH_WIDTH)
    expect(clampWorkbenchWidth(Number.NaN, 1920, 256)).toBe(DEFAULT_WORKBENCH_WIDTH)
  })

  it('yields to left sidebar expansion to protect center chat area', () => {
    // 1280 - left 420 - chatMin 400 = 460
    expect(clampWorkbenchWidth(700, 1280, 420)).toBe(460)
    expect(clampWorkbenchWidth(700, 1024, 256)).toBe(368)
  })

  it('never goes below min width even on very narrow viewports', () => {
    expect(clampWorkbenchWidth(700, 800, 320)).toBe(MIN_WORKBENCH_WIDTH)
  })
})
