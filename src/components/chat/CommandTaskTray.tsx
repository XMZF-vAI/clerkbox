import { useEffect, useId, useRef, useState } from 'react'
import { ChevronRight, SquareTerminal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useCommandTasks } from '../../lib/command-tasks'
import { VibeMaterial } from '../vibe/VibeSurface'
import { CommandTaskOutput, CommandTaskStatus, CommandTaskStopButton } from './CommandTaskView'

export default function CommandTaskTray({ sessionId, vibe = false }: { sessionId: string; vibe?: boolean }) {
  const { t } = useTranslation()
  const tasks = useCommandTasks(sessionId)
    .filter((task) => task.wasBackground)
    .sort((first, second) => {
      const activeOrder = Number(second.status === 'background') - Number(first.status === 'background')
      return activeOrder || second.startedAt - first.startedAt
    })
  const activeCount = tasks.filter((task) => task.status === 'background').length
  const panelId = useId()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [expandedTaskId, setExpandedTaskId] = useState<string>()

  useEffect(() => {
    if (!open) return
    const handleOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', handleOutside)
    return () => document.removeEventListener('pointerdown', handleOutside)
  }, [open])

  if (!tasks.length) return null

  return (
    <div
      ref={root}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }}
      className="flex shrink-0"
    >
      <button
        ref={trigger}
        type="button"
        aria-label={t('toolRenderer.commandTask.tray')}
        aria-description={activeCount ? t('toolRenderer.commandTask.activeCount', { count: activeCount }) : undefined}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={t('toolRenderer.commandTask.tray')}
        onClick={() => setOpen((previous) => !previous)}
        className={`md-focus inline-flex h-8 items-center justify-center gap-1.5 rounded-md3-sm px-2 text-ui-xs transition-colors max-md:h-11 ${
          vibe ? 'text-white/85 hover:bg-white/10 aria-expanded:bg-white/15' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer aria-expanded:bg-md-primary/10 aria-expanded:text-md-primary'
        }`}
      >
        <SquareTerminal size={15} className={`shrink-0 ${vibe ? 'text-white/85' : 'text-md-primary'}`} aria-hidden="true" />
        <span className="chat-toolbar-label font-medium">{t('toolRenderer.commandTask.tray')}</span>
        {activeCount > 0 && (
          <span
            aria-hidden="true"
            className={`shrink-0 rounded-full px-1 text-center tabular-nums ${vibe ? 'bg-white/15 text-white' : 'bg-md-primary/10 text-md-primary'}`}
          >
            {activeCount}
          </span>
        )}
      </button>
      {open && (
        <section
          id={panelId}
          aria-label={t('toolRenderer.commandTask.tray')}
          className={`absolute bottom-full right-0 z-50 mb-1.5 w-full max-w-md overflow-hidden rounded-md3-md ${
            vibe ? 'isolate text-white/90' : 'border shadow-elevation-2 border-dark-onSurfaceVariant/15 bg-dark-surfaceContainerHigh text-dark-onSurface'
          }`}
        >
          {vibe && <VibeMaterial />}
          <ul className={`max-h-[min(45dvh,19rem)] divide-y overflow-y-auto overscroll-contain ${vibe ? 'divide-white/10' : 'divide-dark-onSurfaceVariant/10'}`}>
            {tasks.map((task) => {
              const expanded = expandedTaskId === task.id
              const outputId = `${panelId}-${task.id}`
              return (
                <li key={task.id} className="px-2 py-1">
                  <div className="flex items-start gap-1">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-controls={expanded ? outputId : undefined}
                      onClick={() => setExpandedTaskId(expanded ? undefined : task.id)}
                      className={`md-focus flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md3-sm px-2 text-left transition-colors max-md:min-h-11 ${
                        vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHighest'
                      }`}
                    >
                      <ChevronRight size={14} className={`shrink-0 opacity-70 transition-transform motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`} aria-hidden="true" />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-1 sm:flex-row sm:items-center sm:gap-2">
                        <code title={task.command} className={`min-w-0 flex-1 text-ui-xs ${expanded ? 'break-all' : 'truncate'}`}>{task.command}</code>
                        <CommandTaskStatus task={task} />
                      </span>
                    </button>
                    <CommandTaskStopButton task={task} vibe={vibe} />
                  </div>
                  {expanded && <div id={outputId} className="p-2 pt-0"><CommandTaskOutput task={task} vibe={vibe} /></div>}
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </div>
  )
}
