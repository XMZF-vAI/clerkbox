/**
 * 收件人视图：凭令牌只读查看；import 模式下经本人确认后导入为新会话。
 *
 * 导入内容只作为历史数据落库——权限、远端设备身份与原本机路径都不随分享迁移
 * （由 `planShareImport` 保证，这里不提供任何「迁移后再执行」的入口）。
 */
import { useCallback, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chat-store'
import type { ShareSnapshot } from '../../types/share'
import { canImportFromShare } from '../../lib/share-projection'
import { extractShareToken, shareApi, ShareFailureError } from './share-ipc'
import ShareProjectionPreview from './ShareProjectionPreview'

const FAILURE_KEY: Record<string, string> = {
  'share-not-found': 'share.errors.notFound',
  'share-expired': 'share.errors.expired',
  'share-revoked': 'share.errors.revoked',
  'share-mode-view-only': 'share.errors.viewOnly',
  'share-import-failed': 'share.errors.importFailed',
  'share-local-only': 'share.errors.localOnly',
  'share-attachment-missing': 'share.errors.attachmentMissing',
  'share-corrupt': 'share.errors.corrupt',
}

export default function ShareRecipientPanel({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation()
  const [input, setInput] = useState('')
  const [token, setToken] = useState('')
  const [snapshot, setSnapshot] = useState<ShareSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [attachmentData, setAttachmentData] = useState<Record<string, string>>({})
  const [loadingAttachmentId, setLoadingAttachmentId] = useState<string | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [importing, setImporting] = useState(false)

  const open = useCallback(async () => {
    const nextToken = extractShareToken(input)
    if (!nextToken) return
    setLoading(true)
    setFailure(null)
    setSnapshot(null)
    setAttachmentData({})
    setConfirmed(false)
    try {
      setToken(nextToken)
      setSnapshot(await shareApi.read(nextToken))
    } catch (error) {
      setFailure(error instanceof ShareFailureError ? error.failure.code : 'share-unknown')
    } finally {
      setLoading(false)
    }
  }, [input])

  const loadAttachment = useCallback(async (attachmentId: string) => {
    setLoadingAttachmentId(attachmentId)
    try {
      // 每次取字节都重新过有效期与撤销判定：撤销后附件同样取不到。
      const result = await shareApi.readAttachment(token, attachmentId)
      setAttachmentData((current) => ({ ...current, [attachmentId]: result.data }))
    } catch (error) {
      setFailure(error instanceof ShareFailureError ? error.failure.code : 'share-unknown')
    } finally {
      setLoadingAttachmentId(null)
    }
  }, [token])

  const runImport = useCallback(async () => {
    if (!snapshot || !confirmed || importing) return
    setImporting(true)
    setFailure(null)
    try {
      const result = await shareApi.importShare(token)
      await useChatStore.getState().loadFromDb()
      useChatStore.getState().setActiveSession(result.sessionId)
      onDone()
    } catch (error) {
      setFailure(error instanceof ShareFailureError ? error.failure.code : 'share-unknown')
    } finally {
      setImporting(false)
    }
  }, [snapshot, confirmed, importing, token, onDone])

  return (
    <div className="space-y-3">
      <div className="space-y-2 rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
        <label className="block text-ui-xs text-dark-onSurfaceVariant" htmlFor="share-token">{t('share.received.tokenLabel')}</label>
        <div className="flex items-center gap-2">
          <input
            id="share-token"
            value={input}
            placeholder={t('share.received.tokenPlaceholder')}
            onChange={(event) => setInput(event.target.value)}
            className="min-w-0 flex-1 rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer px-2 py-1.5 text-ui-sm"
          />
          <button
            type="button"
            onClick={() => void open()}
            disabled={loading || !input.trim()}
            className="md-focus inline-flex min-h-9 items-center gap-1 rounded-md3-sm bg-md-primary px-3 py-1.5 text-ui-sm font-medium text-md-onPrimary disabled:opacity-50"
          >
            {loading && <Loader2 size={13} className="animate-spin" aria-hidden />}
            {t('share.received.open')}
          </button>
        </div>
      </div>

      {failure && (
        <p role="alert" className="text-ui-xs text-md-error">{t(FAILURE_KEY[failure] ?? 'share.errors.unknown')}</p>
      )}

      {snapshot && (
        <>
          <div className="rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
            <p className="text-ui-sm font-medium">{snapshot.title}</p>
            <p className="mt-0.5 text-ui-xs text-dark-onSurfaceVariant">
              {t(canImportFromShare(snapshot.mode) ? 'share.received.modeImport' : 'share.received.modeView')}
              {' · '}
              {t('share.received.createdAt', { time: new Date(snapshot.createdAt).toLocaleString() })}
            </p>
          </div>

          <div className="max-h-[45vh] overflow-y-auto rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
            <ShareProjectionPreview
              messages={snapshot.messages}
              attachments={snapshot.attachments}
              attachmentData={attachmentData}
              onLoadAttachment={(attachmentId) => void loadAttachment(attachmentId)}
              loadingAttachmentId={loadingAttachmentId}
            />
          </div>

          {canImportFromShare(snapshot.mode) ? (
            <div className="space-y-2 rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
              <h3 className="text-ui-sm font-medium">{t('share.received.importTitle')}</h3>
              <p className="text-ui-xs text-dark-onSurfaceVariant">{t('share.received.importHint')}</p>
              <label className="flex items-start gap-2 text-ui-sm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                  className="mt-1"
                />
                <span>{t('share.received.importConfirm')}</span>
              </label>
              <button
                type="button"
                onClick={() => void runImport()}
                disabled={!confirmed || importing}
                className="md-focus inline-flex min-h-9 items-center gap-1 rounded-md3-sm bg-md-primary px-3 py-1.5 text-ui-sm font-medium text-md-onPrimary disabled:opacity-50"
              >
                {importing && <Loader2 size={13} className="animate-spin" aria-hidden />}
                {t(importing ? 'share.received.importing' : 'share.received.importButton')}
              </button>
            </div>
          ) : (
            <p className="text-ui-xs text-dark-onSurfaceVariant">{t('share.received.viewOnlyNote')}</p>
          )}
        </>
      )}
    </div>
  )
}
