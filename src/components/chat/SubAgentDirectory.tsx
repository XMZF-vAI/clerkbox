import { useId } from 'react'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { useAgentRunsStore } from '../../stores/agent-runs-store'
import { SUBAGENT_DIRECTORY_TAB_ID, useWorkbenchStore } from '../../stores/workbench-store'
import { ClerkBoxIcon } from '../ui/ClerkBoxMascot'
import { selectSubAgentRow, SubAgentRow } from './SubAgentRows'

type DirectoryProps = { sessionId: string; vibe?: boolean }

export function SubAgentDirectoryButton({ sessionId, vibe }: DirectoryProps) {
  const { t } = useTranslation()
  const counts = useAgentRunsStore(useShallow((state) => {
    const runs = state.runsBySession[sessionId] ?? []
    return { total: runs.length, active: runs.filter((run) => run.status === 'running').length }
  }))
  const selected = useWorkbenchStore((state) =>
    state.boundSessionId === sessionId && state.visible && state.activeTabId === SUBAGENT_DIRECTORY_TAB_ID,
  )
  if (!counts.total) return null
  return (
    <div className="mx-auto flex w-full max-w-5xl shrink-0 justify-end px-4">
      <button
        type="button"
        onClick={() => useWorkbenchStore.getState().openSubAgentDirectory(sessionId)}
        aria-expanded={selected}
        className={`md-focus inline-flex min-h-8 items-center gap-2 rounded-md3-sm px-2 text-ui-xs transition-colors max-md:min-h-11 ${
          vibe
            ? selected ? 'bg-white/15 text-white' : 'text-white/75 hover:bg-white/10 hover:text-white'
            : selected ? 'bg-md-primary/10 text-md-primary' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer'
        }`}
      >
        <ClerkBoxIcon className="h-5 w-5 shrink-0" />
        <span className="font-medium">{t('chat.subAgentDirectoryTitle')}</span>
        <span className="tabular-nums">{t(counts.active ? 'chat.subAgentRunningCount' : 'chat.subAgentEndedCount', { count: counts.active || counts.total })}</span>
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

function DirectoryRow({ sessionId, runId, vibe }: DirectoryProps & { runId: string }) {
  const run = useAgentRunsStore(useShallow((state) => {
    const current = state.runsBySession[sessionId]?.find((item) => item.id === runId)
    return current ? selectSubAgentRow(current) : null
  }))
  if (!run) return null
  return <SubAgentRow run={run} directory onClick={() => useWorkbenchStore.getState().openSubAgent(sessionId, run.id, run.agentName)} vibe={vibe} />
}

function DirectoryGroup({ sessionId, runIds, label, vibe }: DirectoryProps & { runIds: string[]; label: string }) {
  const id = useId()
  if (runIds.length === 0) return null
  return (
    <section aria-labelledby={id}>
      <h4 id={id} className={`px-2.5 pb-1.5 text-ui-xs font-medium ${vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant'}`}>{label}</h4>
      <ul className={`divide-y ${vibe ? 'divide-white/10' : 'divide-dark-onSurfaceVariant/10'}`}>
        {runIds.map((runId) => <li key={runId}><DirectoryRow sessionId={sessionId} runId={runId} vibe={vibe} /></li>)}
      </ul>
    </section>
  )
}

export default function SubAgentDirectory({ sessionId, vibe }: DirectoryProps) {
  const { t } = useTranslation()
  const running = useAgentRunsStore(useShallow((state) => (state.runsBySession[sessionId] ?? [])
    .filter((run) => run.status === 'running')
    .sort((first, second) => second.startedAt - first.startedAt)
    .map((run) => run.id)))
  const ended = useAgentRunsStore(useShallow((state) => (state.runsBySession[sessionId] ?? [])
    .filter((run) => run.status !== 'running')
    .sort((first, second) => (second.finishedAt ?? second.startedAt) - (first.finishedAt ?? first.startedAt))
    .map((run) => run.id)))
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className={`flex shrink-0 items-center gap-2.5 border-b px-4 py-3 ${vibe ? 'border-white/10 text-white' : 'border-dark-onSurfaceVariant/10 text-dark-onSurface'}`}>
        <ClerkBoxIcon className="h-7 w-7 shrink-0" />
        <h3 className="text-ui-sm font-semibold">{t('chat.subAgentDirectoryTitle')}</h3>
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-2.5 py-4">
        <DirectoryGroup sessionId={sessionId} runIds={running} label={t('chat.subAgentRunningCount', { count: running.length })} vibe={vibe} />
        <DirectoryGroup sessionId={sessionId} runIds={ended} label={t('chat.subAgentEndedCount', { count: ended.length })} vibe={vibe} />
        {running.length + ended.length === 0 && <p className={`px-3 text-ui-sm ${vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant'}`}>{t('chat.subAgentDirectoryEmpty')}</p>}
      </div>
    </div>
  )
}
