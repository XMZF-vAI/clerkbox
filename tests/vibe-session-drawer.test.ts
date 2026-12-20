import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { Sidebar as GlassSidebar } from 'glisse'

const panel = vi.hoisted(() => ({ querySelector: vi.fn(), querySelectorAll: vi.fn() }))
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useLayoutEffect: (effect: () => void) => effect(),
}))
vi.mock('react-dom', () => ({ createPortal: (content: ReactElement) => content }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../src/hooks/use-modal-accessibility', () => ({ useModalAccessibility: () => ({ current: panel }) }))
vi.mock('../src/components/layout/Sidebar', () => ({ default: () => null }))
vi.mock('../src/stores/vibe-store', () => ({ DEFAULT_GLASS_TRANSPARENCY: 38, useVibeStore: () => 38 }))

import VibeSessionDrawer from '../src/components/vibe/VibeSessionDrawer'

function drawer() {
  vi.stubGlobal('document', { body: {} })
  const row = (active = false, collapsed = false) => ({
    focus: vi.fn(), scrollIntoView: vi.fn(), hasAttribute: () => active, closest: () => collapsed,
  })
  const first = row()
  const current = row(true)
  const hidden = row(false, true)
  const last = row()
  panel.querySelector.mockReturnValue(current)
  panel.querySelectorAll.mockReturnValue([first, current, hidden, last])
  const view = VibeSessionDrawer() as ReactElement<{
    'data-theme': string
    children: ReactElement<{
      onKeyDown: (event: unknown) => void
      children: ReactElement<{ collapsible: string; children: ReactElement<{ vibe: boolean }> }>
    }>
  }>
  const press = (key: string, target: unknown = panel, options = {}) => {
    const preventDefault = vi.fn()
    view.props.children.props.onKeyDown({ key, currentTarget: panel, target, nativeEvent: {}, preventDefault, ...options })
    return preventDefault
  }
  return { first, current, hidden, last, press, view }
}

afterEach(() => vi.unstubAllGlobals())

describe('VIBE session drawer', () => {
  it('uses a dark glass sidebar while leaving drawer ownership with the existing dialog', () => {
    const { view } = drawer()
    expect(view.props['data-theme']).toBe('dark')
    const sidebar = view.props.children.props.children
    expect(sidebar.type).toBe(GlassSidebar)
    expect(sidebar.props.collapsible).toBe('none')
    expect(sidebar.props.children.props.vibe).toBe(true)
  })

  it('reveals the active conversation and moves only among expanded sessions', () => {
    const { first, current, hidden, last, press } = drawer()
    expect(current.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(current.focus).not.toHaveBeenCalled()
    expect(press('ArrowDown')).toHaveBeenCalled()
    expect(current.focus).toHaveBeenCalledOnce()
    press('ArrowDown', current)
    expect(last.focus).toHaveBeenCalledOnce()
    press('ArrowUp', last)
    expect(current.focus).toHaveBeenCalledTimes(2)
    press('Home', current)
    expect(first.focus).toHaveBeenCalledOnce()
    press('End', first)
    expect(last.focus).toHaveBeenCalledTimes(2)
    expect(hidden.focus).not.toHaveBeenCalled()
  })

  it('leaves other controls, modal shortcuts and IME navigation alone', () => {
    const { current, press } = drawer()
    expect(press('Home', { type: 'search' })).not.toHaveBeenCalled()
    expect(press('ArrowUp', current, { nativeEvent: { isComposing: true } })).not.toHaveBeenCalled()
    expect(press('ArrowUp', current, { altKey: true })).not.toHaveBeenCalled()
    expect(press('Tab', current)).not.toHaveBeenCalled()
    expect(press('Escape', current)).not.toHaveBeenCalled()
  })
})
