import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { Button, Menu, Toolbar, ToolbarTitle } from 'glisse'
import { useIsMobile } from '../../hooks/use-mobile'
import { VibeMaterial } from './VibeSurface'
import { createPortal } from 'react-dom'
import { LogOut, Settings2, Maximize, Minimize, PanelRight, PanelLeft, Plus, Search, Music2, Settings, Minus, Square, Copy, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useVibeStore } from '../../stores/vibe-store'
import { useWorkbench } from '../../stores/workbench-store'
import { useChatStore } from '../../stores/chat-store'
import { useSettingsStore } from '../../stores/settings-store'
import { useUIStore } from '../../stores/ui-store'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { isWebUIMode } from '../../lib/ipc-client'
import { COMMANDS } from '../../lib/commands'
import VibeMusicPlayer from './VibeMusicPlayer'
import VibeCustomizeMenu from './VibeCustomizeMenu'
import { VibeResourceBoundary } from './VibeErrorBoundary'

/** An in-flow toolbar leaves the reading area and composer unobstructed. */
export default function VibeControls() {
  const { t } = useTranslation()
  const compact = useIsMobile()
  const { visible, toggleVisible } = useWorkbench()
  const sessionTitle = useChatStore((s) => s.sessions.find((session) => session.id === s.activeSessionId)?.title)
  const showSkillStore = useUIStore((s) => s.showSkillStore)
  const showScheduledTasks = useUIStore((s) => s.showScheduledTasks)
  const showKnowledge = useUIStore((s) => s.showKnowledge)
  const drawerOpen = useUIStore((s) => s.vibeSidebarOpen)
  const showSettings = useSettingsStore((s) => s.showSettings)
  const commandPaletteOpen = useUIStore((s) => s.commandPaletteOpen)
  const title = showKnowledge ? t('knowledge.title') : showScheduledTasks ? t('scheduledTasks.title') : showSkillStore ? t('sidebar.skills') : sessionTitle || t('sidebar.newChat')
  const hasAudio = useVibeStore((s) => s.audioMode === 'system' || !!(s.music || s.musicFolder))
  const [panel, setPanel] = useState<'music' | 'background' | 'audio' | null>(null)
  const musicButton = useRef<HTMLButtonElement>(null)
  const showMusic = panel === 'music'
  const close = () => setPanel(null)
  const switchMusicPanel = (next: 'audio' | 'music') => {
    // Keep focus restoration anchored to a persistent trigger when swapping dialogs.
    musicButton.current?.focus()
    setPanel(next)
  }
  const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement)
  const [isMaximized, setIsMaximized] = useState(() => window.clerkbox?.isWindowMaximized ?? false)
  const isMac = window.clerkbox?.platform === 'darwin'
  const musicId = useId()
  const musicRef = useModalAccessibility(close, undefined, { active: showMusic })

  useEffect(() => {
    if (showSettings || commandPaletteOpen || drawerOpen) setPanel(null)
  }, [showSettings, commandPaletteOpen, drawerOpen])

  useEffect(() => {
    const sync = () => setIsFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', sync)
    const off = window.clerkbox?.onWindowStateChange(setIsMaximized)
    return () => { document.removeEventListener('fullscreenchange', sync); off?.() }
  }, [])

  const exit = async () => {
    if (document.fullscreenElement) {
      try { await document.exitFullscreen() } catch { /* Mode exit remains available. */ }
    }
    useUIStore.getState().setVibeSidebarOpen(false)
    useVibeStore.getState().toggleVibeMode(false)
  }
  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.documentElement.requestFullscreen()
    } catch { /* Browsers can deny fullscreen; keep the current mode usable. */ }
  }
  const openSettings = () => {
    close()
    useSettingsStore.getState().updateSettings({ showSettings: true })
  }
  const toggleWorkbench = () => {
    close()
    if (showKnowledge || showScheduledTasks || showSkillStore) {
      useUIStore.getState().closeAuxiliaryPages()
      if (!visible) toggleVisible()
    } else toggleVisible()
  }
  const search = () => { close(); useUIStore.getState().setCommandPaletteOpen(true) }
  const newChat = () => COMMANDS.find((command) => command.id === 'session.new')?.run()

  const find = { label: t('shell.search'), icon: <Search />, onSelect: search }
  const workbench = { label: t('titlebar.toggleWorkbench'), icon: <PanelRight />, onSelect: toggleWorkbench, pressed: visible }
  const leave = { label: t('vibe.exit'), icon: <LogOut />, onSelect: () => void exit() }
  const windowButtons = [
    { label: t('titlebar.windowMinimize'), icon: <Minus />, onSelect: () => window.clerkbox?.windowAction('minimize') },
    { label: t(isMaximized ? 'titlebar.windowRestore' : 'titlebar.windowMaximize'), icon: isMaximized ? <Copy /> : <Square />, onSelect: () => window.clerkbox?.windowAction('maximize') },
    { label: t('titlebar.windowClose'), icon: <X />, onSelect: () => window.clerkbox?.windowAction('close') },
  ]

  return (
    <>
      <header className={`vibe-toolbar ${isMac && !isWebUIMode && !isFullscreen ? 'vibe-toolbar-mac' : ''}`} style={{ WebkitAppRegion: 'drag' } as CSSProperties}>
        <Toolbar aria-label="VIBE" className="vibe-toolbar-main" items={[
          [
            { label: t('vibe.sessions'), icon: <PanelLeft />, onSelect: () => useUIStore.getState().toggleVibeSidebar(), pressed: drawerOpen },
            { label: t('sidebar.newChatAria'), icon: <Plus />, onSelect: newChat },
            ...compact ? [] : [find],
          ],
          <ToolbarTitle title={<span title={title}>{title}</span>} subtitle="VIBE" className="vibe-title" />,
          'spacer',
          <Button type="button" ref={musicButton} onClick={() => setPanel(hasAudio ? 'music' : 'audio')} icon={<Music2 />}
            aria-label={t('vibe.music')} title={t(hasAudio ? 'vibe.music' : 'vibe.chooseAudioSource')} aria-haspopup="dialog"
            aria-expanded={showMusic || panel === 'audio'} aria-controls={showMusic ? musicId : undefined} />,
          [
            ...compact ? [] : [workbench],
            { label: t('vibe.customize'), icon: <Settings2 />, onSelect: () => setPanel('background'), pressed: panel === 'background' },
          ],
          <Menu aria-label={t('vibe.moreActions')} align="end" items={[
            ...compact ? [find, workbench] : [],
            { label: t('commands.openSettings'), icon: <Settings />, onSelect: openSettings },
            { label: t(isFullscreen ? 'vibe.exitFullscreen' : 'vibe.fullscreen'), icon: isFullscreen ? <Minimize /> : <Maximize />, onSelect: () => void toggleFullscreen() },
            ...compact ? [leave] : [],
          ]} />,
          ...compact ? [] : [<Button type="button" className="vibe-exit" onClick={leave.onSelect} icon={leave.icon}>{leave.label}</Button>],
          ...!isWebUIMode && !isMac ? [windowButtons] : [],
        ]} />
      </header>
      {/* The player must remain mounted when hidden so that local audio keeps playing. */}
      {createPortal(
        <div data-theme="dark" hidden={!showMusic} inert={!showMusic} className="vibe-popover-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
          <div id={musicId} ref={musicRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t('vibe.music')} className="vibe-popover">
            {showMusic && <VibeMaterial />}
            <div className="max-h-[inherit] overflow-y-auto overscroll-contain p-5">
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2 className="text-ui-base font-medium">{t('vibe.music')}</h2>
                <Button size="sm" icon={<X />} onClick={close} aria-label={t('common.close')} />
              </div>
              <VibeResourceBoundary fallback="music"><VibeMusicPlayer active={showMusic} /></VibeResourceBoundary>
              <Button className="mt-4 w-full" size="lg" onClick={() => switchMusicPanel('audio')}>{t('vibe.chooseAudioSource')}</Button>
            </div>
          </div>
        </div>, document.body,
      )}
      {(panel === 'audio' || panel === 'background') && <VibeCustomizeMenu initialTab={panel} onClose={close} onOpenPlayer={() => switchMusicPanel('music')} />}
    </>
  )
}
