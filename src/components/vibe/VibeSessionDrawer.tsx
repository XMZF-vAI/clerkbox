import { useLayoutEffect, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Sidebar as GlassSidebar } from 'glisse'
import { useTranslation } from 'react-i18next'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { useUIStore } from '../../stores/ui-store'
import { useVibeStore } from '../../stores/vibe-store'
import { glassTint } from './VibeSurface'
import Sidebar from '../layout/Sidebar'

// Only the primary session button participates. Archive/delete and nested dialogs keep their own keys.
const sessionSelector = '.sidebar-session-row > button:first-child'

function handleSessionKey(event: KeyboardEvent<HTMLDivElement>) {
  const { key, nativeEvent, currentTarget: panel, target } = event
  if (event.defaultPrevented || nativeEvent.isComposing || nativeEvent.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return

  const sessions = Array.from(panel.querySelectorAll<HTMLButtonElement>(sessionSelector))
    .filter((button) => !button.closest('[inert]'))
  const index = sessions.findIndex((button) => button === target)
  if (!sessions.length || (index < 0 && target !== panel)) return

  event.preventDefault()
  const first = sessions[0]
  const last = sessions[sessions.length - 1]
  if (key === 'Home') first.focus()
  else if (key === 'End') last.focus()
  else if (index < 0) {
    const active = sessions.find((button) => button.hasAttribute('aria-current'))
    ;(active ?? (key === 'ArrowUp' ? last : first)).focus()
  } else {
    const step = key === 'ArrowUp' ? -1 : 1
    sessions[(index + step + sessions.length) % sessions.length].focus()
  }
}

export default function VibeSessionDrawer() {
  const { t } = useTranslation()
  const transparency = useVibeStore((s) => s.glassTransparency)
  const close = () => useUIStore.getState().setVibeSidebarOpen(false)
  const panelRef = useModalAccessibility(close)
  useLayoutEffect(() => {
    panelRef.current?.querySelector(`${sessionSelector}[aria-current="page"]`)?.scrollIntoView({ block: 'nearest' })
  }, [panelRef])

  return createPortal(
    <div data-theme="dark" className="fixed inset-0 z-40 bg-black/35 motion-safe:animate-fade-in" onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <div ref={panelRef} onKeyDown={handleSessionKey} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t('vibe.sessions')} className="vibe-session-drawer absolute inset-y-2 left-2 flex w-[85vw] max-w-xs outline-none [--lg-sidebar-width:100%] motion-safe:animate-slide-in-left">
        {/* Our dialog owns Escape, focus and the user's configured sidebar shortcut. */}
        <GlassSidebar collapsible="none" role="presentation" style={glassTint(transparency, true)}>
          <Sidebar vibe collapsed={false} onToggle={close} onNavigate={close} />
        </GlassSidebar>
      </div>
    </div>, document.body,
  )
}
