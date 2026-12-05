import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { useAgentRunsStore } from '../../stores/agent-runs-store'
import { subAgentTabId, useWorkbenchStore } from '../../stores/workbench-store'
import type { Message } from '../../types/agent'
import { ClerkBoxIcon } from '../ui/ClerkBoxMascot'
import { selectSubAgentRow, SubAgentRow } from './SubAgentRows'

interface SubAgentCardProps {
  message: Message
  sessionId: string
  vibe?: boolean
}

export function SubAgentCard({ message, sessionId, vibe }: SubAgentCardProps) {
  const { t } = useTranslation()
  const run = useAgentRunsStore(useShallow((state) => {
    const current = state.runsBySession[sessionId]?.find((item) => item.id === message.subAgentId)
    return current ? selectSubAgentRow(current) : null
  }))
  const isSelected = useWorkbenchStore((state) =>
    !!message.subAgentId && state.boundSessionId === sessionId && state.visible &&
    state.activeTabId === subAgentTabId(sessionId, message.subAgentId),
  )

  if (!run) {
    return (
      <div className={`flex items-center gap-2 text-ui-xs ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant'}`}>
        <ClerkBoxIcon className="h-4 w-4 shrink-0" />
        {t('chat.subAgentGone')}
      </div>
    )
  }

  return (
    <SubAgentRow
      run={run}
      selected={isSelected}
      vibe={vibe}
      onClick={() => useWorkbenchStore.getState().toggleSubAgent(sessionId, run.id, run.agentName)}
    />
  )
}
