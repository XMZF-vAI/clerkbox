import { useEffect, useState } from 'react'
import { Check, ChevronRight, CircleAlert, CircleHelp, Loader2, Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { SubAgentRun, SubAgentUsage } from '../../types/agent'
import { ClerkBoxIcon } from '../ui/ClerkBoxMascot'

type SubAgentRowData = Pick<SubAgentRun, 'id' | 'agentName' | 'prompt' | 'status' | 'background'>

export function selectSubAgentRow(run: SubAgentRun): SubAgentRowData {
  const { id, agentName, prompt, status, background } = run
  return { id, agentName, prompt, status, background }
}

const statuses = {
  running: { Icon: Loader2, key: 'common.running', color: 'text-md-primary', animation: 'animate-spin motion-reduce:animate-none' },
  completed: { Icon: Check, key: 'common.complete', color: 'text-md-success', animation: '' },
  failed: { Icon: CircleAlert, key: 'common.failed', color: 'text-md-error', animation: '' },
  aborted: { Icon: Square, key: 'chat.subAgentNoticeStatus.aborted', color: '', animation: '' },
  unknown: { Icon: CircleHelp, key: 'common.unknown', color: '', animation: '' },
} as const

function statusLabelKey(status: SubAgentRun['status'], background?: boolean) {
  return status === 'running' && background ? 'chat.subAgentBackgroundRunning' : (statuses[status] ?? statuses.unknown).key
}

export function useSubAgentElapsed(startedAt?: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (startedAt === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [startedAt])
  return startedAt === undefined ? undefined : Math.max(0, Math.floor((now - startedAt) / 1000))
}

export function SubAgentStatus({ status, background, elapsed, vibe }: {
  status: SubAgentRun['status']; background?: boolean; elapsed?: number; vibe?: boolean
}) {
  const { t } = useTranslation()
  const { Icon, color, animation } = statuses[status] ?? statuses.unknown
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 text-ui-xs font-medium ${color || (vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant')}`}>
      <Icon size={13} className={animation} aria-hidden="true" />
      {t(statusLabelKey(status, background))}
      {elapsed !== undefined && <span className="tabular-nums opacity-80">{t('chat.subAgentSeconds', { count: elapsed })}</span>}
    </span>
  )
}

export function SubAgentUsageSummary({ usage }: { usage: SubAgentUsage }) {
  const { t, i18n } = useTranslation()
  const tokens = new Intl.NumberFormat(i18n.resolvedLanguage, { notation: 'compact', maximumFractionDigits: 1 }).format(usage.totalTokens)
  return <>{t('chat.subAgentUsage', { tokens, calls: usage.toolCalls, seconds: Math.round(usage.durationMs / 1000) })}</>
}

export function SubAgentRow({ run, onClick, selected, vibe, directory }: {
  run: SubAgentRowData
  onClick: () => void
  selected?: boolean
  vibe?: boolean
  directory?: boolean
}) {
  const { t } = useTranslation()
  const status = statuses[run.status] ?? statuses.unknown
  const stateLabel = t(statusLabelKey(run.status, run.background))
  const muted = vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'
  return (
    <button
      type="button"
      aria-expanded={directory ? undefined : selected}
      aria-label={t('chat.subAgentAria', { name: run.agentName, status: stateLabel, action: selected ? t('chat.subAgentAriaClose') : t('chat.subAgentAriaOpen') })}
      title={run.prompt || run.agentName}
      onClick={onClick}
      className={`md-focus flex min-h-9 min-w-0 max-w-full items-center gap-2 rounded-md3-sm px-2 py-1 text-left text-ui-xs transition-colors max-md:min-h-11 ${directory ? 'w-full' : 'w-fit'} ${
        vibe
          ? selected ? 'bg-white/15 text-white' : 'text-white/90 hover:bg-white/10'
          : selected ? 'bg-md-primary/10 text-md-primary' : 'text-dark-onSurface hover:bg-dark-surfaceContainer'
      }`}
    >
      <ClerkBoxIcon className="h-5 w-5 shrink-0" />
      <span className={`min-w-0 truncate font-medium ${directory ? 'flex-1' : ''}`}>{run.agentName}</span>
      {!directory && run.prompt && (
        <span className={`hidden min-w-0 max-w-48 truncate sm:inline ${muted}`}>{run.prompt}</span>
      )}
      <span className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap ${muted}`}>
        <span className={`h-1.5 w-1.5 rounded-full bg-current ${status.color}`} aria-hidden="true" />
        {stateLabel}
      </span>
      <ChevronRight size={14} className={`shrink-0 ${muted}`} aria-hidden="true" />
    </button>
  )
}
