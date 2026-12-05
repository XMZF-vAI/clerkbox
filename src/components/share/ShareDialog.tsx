/**
 * 分享对话框：三页签——新建（选择 + 确认预览）、我的分享（撤销）、收到的分享（只读查看 / 导入）。
 * 全局只挂一个实例（App.tsx），开关与草稿都在 `share-selection-store`。
 */
import { useTranslation } from 'react-i18next'
import { Share2 } from 'lucide-react'
import Modal from '../ui/Modal'
import { useShareSelection, type ShareDialogTab } from './share-selection-store'
import ShareComposePanel from './ShareComposePanel'
import ShareOwnerList from './ShareOwnerList'
import ShareRecipientPanel from './ShareRecipientPanel'

const TABS: readonly { id: ShareDialogTab; key: string }[] = [
  { id: 'compose', key: 'share.tabs.compose' },
  { id: 'mine', key: 'share.tabs.mine' },
  { id: 'received', key: 'share.tabs.received' },
]

export default function ShareDialog() {
  const { t } = useTranslation()
  const open = useShareSelection((state) => state.open)
  const tab = useShareSelection((state) => state.tab)
  const sessionId = useShareSelection((state) => state.sessionId)
  const setTab = useShareSelection((state) => state.setTab)
  const closeDialog = useShareSelection((state) => state.closeDialog)

  if (!open) return null

  return (
    <Modal
      title={t('share.title')}
      description={t('share.description')}
      onClose={closeDialog}
      titleIcon={<Share2 size={16} aria-hidden />}
      widthClass="w-[920px]"
      bodyClassName="px-6 py-5 max-md:px-4 space-y-4"
    >
      <div role="tablist" aria-label={t('share.title')} className="flex flex-wrap gap-2">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={`md-focus min-h-8 rounded-md3-sm px-3 py-1.5 text-ui-sm transition-colors ${
              tab === item.id
                ? 'bg-md-primary text-md-onPrimary'
                : 'border border-dark-onSurfaceVariant/20 hover:bg-dark-surfaceContainerHigh'
            }`}
          >
            {t(item.key)}
          </button>
        ))}
      </div>

      {tab === 'compose' && <ShareComposePanel sessionId={sessionId} />}
      {tab === 'mine' && <ShareOwnerList />}
      {tab === 'received' && <ShareRecipientPanel onDone={closeDialog} />}
    </Modal>
  )
}
