import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

interface SessionDetailsCardProps {
  id: string
  anchor: HTMLButtonElement
  title: string
  directory?: string
  updatedAt: number
  status?: string
  onPointerEnter: () => void
  onPointerLeave: () => void
}

export default function SessionDetailsCard({ id, anchor, title, directory, updatedAt, status, onPointerEnter, onPointerLeave }: SessionDetailsCardProps) {
  const { t, i18n } = useTranslation()
  const cardRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const card = cardRef.current
    if (!card) return
    const edge = 12
    const row = anchor.getBoundingClientRect()
    const sidebar = anchor.closest('aside')?.getBoundingClientRect() ?? row
    const maxLeft = window.innerWidth - card.offsetWidth - edge
    const maxTop = window.innerHeight - card.offsetHeight - edge
    card.style.left = `${Math.max(edge, Math.min(sidebar.right + 6, maxLeft))}px`
    card.style.top = `${Math.max(edge, Math.min(row.top, maxTop))}px`
  }, [anchor, title, directory, status, i18n.resolvedLanguage])

  const activityDate = new Date(updatedAt)
  const activityTime = Number.isFinite(activityDate.getTime()) ? new Intl.DateTimeFormat(i18n.resolvedLanguage, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(activityDate) : null

  return createPortal(
    <div
      ref={cardRef}
      id={id}
      role="tooltip"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className="fixed z-50 w-72 max-w-[calc(100vw-1.5rem)] select-text rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainerHighest p-3 text-dark-onSurface shadow-elevation-3"
    >
      <p className="line-clamp-2 break-words text-ui-sm font-medium" title={title}>{title}</p>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui-xs leading-relaxed">
        <dt className="text-dark-onSurfaceVariant">{t('shell.workDirectory')}</dt>
        <dd className="line-clamp-4 [overflow-wrap:anywhere]" title={directory}>{directory || t('shell.autoDirectory')}</dd>
        {activityTime && (
          <>
            <dt className="text-dark-onSurfaceVariant">{t('sidebar.sessionDetailLastActivity')}</dt>
            <dd><time dateTime={activityDate.toISOString()}>{activityTime}</time></dd>
          </>
        )}
        <dt className="text-dark-onSurfaceVariant">{t('sidebar.sessionDetailStatus')}</dt>
        <dd>{status || t('sidebar.statusIdle')}</dd>
      </dl>
    </div>,
    document.body,
  )
}
