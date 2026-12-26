import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CalendarClock, Library, Puzzle, SquarePen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { formatShortcut } from '../../lib/commands'
import { ipc } from '../../lib/ipc-client'
import { useChatStore } from '../../stores/chat-store'
import { useProjectStore } from '../../stores/project-store'
import { useScheduledTasksStore } from '../../stores/scheduled-tasks-store'
import { useUIStore } from '../../stores/ui-store'

interface SidebarNavigationProps {
  collapsed: boolean
  newChatActive: boolean
  onNavigate?: () => void
  onOpenMore: () => void
}

export default function SidebarNavigation({ collapsed, newChatActive, onNavigate, onOpenMore }: SidebarNavigationProps) {
  const { t } = useTranslation()
  const { showKnowledge, showScheduledTasks, showSkillStore, setShowKnowledge, setShowScheduledTasks, setShowSkillStore, closeAuxiliaryPages } = useUIStore()
  const pending = useScheduledTasksStore((s) => s.proposals.length)
  const [open, setOpen] = useState(false)
  const menuId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const firstItem = useRef<HTMLButtonElement>(null)
  const menu = useModalAccessibility(() => setOpen(false), firstItem, { active: open })

  // 浮层挂到 body，避开侧栏滚动裁剪。窄屏时把它留在视口内。
  useLayoutEffect(() => {
    const button = trigger.current
    const panel = menu.current
    if (!open || !button || !panel) return
    const sidebar = button.closest('aside')
    const place = () => {
      const row = button.getBoundingClientRect()
      const right = sidebar?.getBoundingClientRect().right ?? row.right
      const left = Math.min(right + 6, window.innerWidth - panel.offsetWidth - 8)
      const top = left < row.left + row.width / 2 ? row.bottom + 4 : row.top
      panel.style.left = `${Math.max(8, left)}px`
      panel.style.top = `${Math.max(8, Math.min(top, window.innerHeight - panel.offsetHeight - 8))}px`
    }
    const dismissOutside = (event: Event) => {
      if (!button.contains(event.target as Node) && !panel.contains(event.target as Node)) setOpen(false)
    }
    place()
    window.addEventListener('resize', place)
    sidebar?.addEventListener('scroll', place)
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('focusin', dismissOutside, true)
    return () => {
      window.removeEventListener('resize', place)
      sidebar?.removeEventListener('scroll', place)
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('focusin', dismissOutside, true)
    }
  }, [open, menu])

  const rowClass = (active: boolean, iconOnly = false) =>
    `md-focus relative flex items-center rounded-md3-sm text-ui-sm transition-colors ${
      iconOnly ? 'h-9 w-9 justify-center' : 'min-h-9 w-full gap-2.5 px-2.5 py-1.5 text-left max-md:min-h-11'
    } ${active
      ? 'bg-dark-onSurface/[0.09] font-medium text-dark-onSurface'
      : 'text-dark-onSurfaceVariant hover:bg-dark-onSurface/[0.06] hover:text-dark-onSurface'
    }`
  const badge = (compact = false) => pending > 0 && (
    <span aria-hidden="true" className={`rounded-full bg-md-primary px-1 text-center font-medium text-md-onPrimary ${
      compact ? 'absolute -right-1.5 -top-1 h-4 min-w-4 text-[10px] leading-4' : 'ml-auto h-5 min-w-5 text-ui-xs leading-5'
    }`}>
      {pending > 9 ? '9+' : pending}
    </span>
  )
  const pendingLabel = pending > 0 ? `${t('scheduledTasks.proposal.sectionTitle')} (${pending})` : undefined

  return (
    <nav aria-label={t('shell.workspace')} className={`flex shrink-0 flex-col gap-0.5 ${collapsed ? 'items-center' : 'px-2 pb-4'}`}>
      <button
        type="button"
        className={rowClass(newChatActive && !open, collapsed)}
        aria-label={t('sidebar.startChat')}
        title={`${t('sidebar.newChatAria')} (${formatShortcut({ key: 'n' })})`}
        onClick={() => {
          closeAuxiliaryPages()
          const state = useChatStore.getState()
          const current = state.sessions.find((s) => s.id === state.activeSessionId)
          const projectId = current?.projectId
          if (projectId && useProjectStore.getState().projects.some((p) => p.id === projectId && !p.deleted)) {
            useProjectStore.getState().createSessionInProject(projectId)
          } else {
            state.createSession()
          }
          onNavigate?.()
        }}
      >
        <SquarePen size={17} aria-hidden />
        {!collapsed && <span>{t('sidebar.startChat')}</span>}
      </button>
      <button
        type="button"
        className={rowClass(showSkillStore && !open, collapsed)}
        aria-label={t('sidebar.plugins')}
        aria-pressed={showSkillStore}
        title={t('sidebar.skillStoreAria')}
        onClick={() => { setShowSkillStore(!showSkillStore); onNavigate?.() }}
      >
        <Puzzle size={17} aria-hidden />
        {!collapsed && <span>{t('sidebar.plugins')}</span>}
      </button>
      <button
        ref={trigger}
        type="button"
        className={rowClass(open || showKnowledge || showScheduledTasks, collapsed)}
        aria-label={t('sidebar.more')}
        aria-description={pendingLabel}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-haspopup="menu"
        title={collapsed ? t('sidebar.more') : undefined}
        onClick={() => { if (!open) onOpenMore(); setOpen(!open) }}
      >
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
          <circle cx="6.5" cy="6.5" r="3.5" /><circle cx="17.5" cy="6.5" r="3.5" />
          <circle cx="6.5" cy="17.5" r="3.5" /><circle cx="17.5" cy="17.5" r="3.5" />
        </svg>
        {!collapsed && <span>{t('sidebar.more')}</span>}
        {badge(collapsed)}
      </button>
      {open && createPortal(
        <div
          ref={menu}
          id={menuId}
          role="menu"
          aria-label={t('sidebar.more')}
          className="fixed z-50 w-max min-w-40 max-w-[calc(100vw-16px)] max-h-[calc(100dvh-16px)] overflow-y-auto rounded-md3-md border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainerHigh p-1 shadow-elevation-2 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-150"
          onKeyDown={(event) => {
            if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const items = Array.from(event.currentTarget.querySelectorAll('button'))
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
            items[next]?.focus()
          }}
        >
          {ipc.knowledge && (
            <button
              ref={firstItem}
              type="button" role="menuitem"
              className={rowClass(showKnowledge)}
              aria-current={showKnowledge ? 'page' : undefined}
              onClick={() => { setOpen(false); setShowKnowledge(!showKnowledge); onNavigate?.() }}
            >
              <Library size={16} aria-hidden />
              <span>{t('knowledge.title')}</span>
            </button>
          )}
          <button
            ref={ipc.knowledge ? undefined : firstItem}
            type="button" role="menuitem"
            className={rowClass(showScheduledTasks)}
            aria-current={showScheduledTasks ? 'page' : undefined}
            aria-description={pendingLabel}
            onClick={() => { setOpen(false); setShowScheduledTasks(!showScheduledTasks); onNavigate?.() }}
          >
            <CalendarClock size={16} aria-hidden />
            <span>{t('scheduledTasks.title')}</span>
            {badge()}
          </button>
        </div>,
        document.body,
      )}
    </nav>
  )
}
