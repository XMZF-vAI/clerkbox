/**
 * 分享入口按钮：打开分享对话框（当前会话的选集草稿）。
 * 远控视图（WebUI / 云端远控）不提供分享入口：分享是本机能力，不是远控能力。
 */
import { Share2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { isWebUIMode } from '../../lib/ipc-client'
import { isCloudRemoteMode } from '../../remote/browser'
import { useShareSelection, type ShareDialogTab } from './share-selection-store'

export default function ShareEntryButton({
  sessionId,
  tab = 'compose',
  className = '',
}: {
  sessionId: string
  tab?: ShareDialogTab
  className?: string
}) {
  const { t } = useTranslation()
  const openDialog = useShareSelection((state) => state.openDialog)
  if (isWebUIMode || isCloudRemoteMode()) return null
  return (
    <button
      type="button"
      onClick={() => openDialog(sessionId, tab)}
      className={`md-focus inline-flex min-h-8 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2.5 py-1 text-ui-xs hover:bg-dark-surfaceContainerHigh ${className}`}
    >
      <Share2 size={13} aria-hidden />
      {t('share.entry')}
    </button>
  )
}
