/**
 * 所有者的分享管理：列出本机创建的分享并撤销。
 *
 * 撤销同时关闭正文与附件访问（分享服务在每次读正文、每次读附件时重新判撤销状态），
 * 所以这里没有「只撤正文」的档位。
 */
import { useCallback, useEffect, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ShareSummary } from '../../types/share'
import { shareApi, ShareFailureError } from './share-ipc'

export default function ShareOwnerList() {
  const { t } = useTranslation()
  const [shares, setShares] = useState<ShareSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setShares(await shareApi.list())
    } catch (failure) {
      setError(failure instanceof ShareFailureError ? failure.failure.code : 'share-unknown')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const revoke = useCallback(async (shareId: string) => {
    setRevokingId(shareId)
    setError(null)
    try {
      await shareApi.revoke(shareId)
      await load()
    } catch (failure) {
      setError(failure instanceof ShareFailureError ? failure.failure.code : 'share-unknown')
    } finally {
      setRevokingId(null)
    }
  }, [load])

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h3 className="text-ui-sm font-medium">{t('share.mine.title')}</h3>
        <button
          type="button"
          onClick={() => void load()}
          className="md-focus ml-auto inline-flex min-h-8 items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-1 text-ui-xs hover:bg-dark-surfaceContainerHigh"
        >
          {loading ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <RefreshCw size={12} aria-hidden />}
          {t('share.mine.refresh')}
        </button>
      </div>

      {error && <p role="alert" className="text-ui-xs text-md-error">{t('share.errors.unknown')}</p>}

      {shares.length === 0 && !loading ? (
        <p className="text-ui-sm text-dark-onSurfaceVariant">{t('share.mine.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {shares.map((share) => {
            const revoked = share.revokedAt !== null
            const expired = !revoked && Date.now() >= share.expiresAt
            return (
              <li key={share.id} className="rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-ui-sm font-medium">{share.title}</p>
                    <p className="mt-0.5 text-ui-xs text-dark-onSurfaceVariant">
                      {t(share.mode === 'import' ? 'share.compose.modeImport' : 'share.compose.modeView')}
                      {' · '}
                      {t('share.mine.counts', { messages: share.messageCount, files: share.attachmentCount })}
                    </p>
                    <p className="mt-0.5 text-ui-xs text-dark-onSurfaceVariant">
                      {t('share.mine.created', { time: new Date(share.createdAt).toLocaleString() })}
                      {' · '}
                      {t('share.mine.expires', { time: new Date(share.expiresAt).toLocaleString() })}
                    </p>
                  </div>
                  <span className="shrink-0 text-ui-xs">
                    {t(revoked ? 'share.mine.revoked' : expired ? 'share.mine.expired' : 'share.mine.active')}
                  </span>
                  <button
                    type="button"
                    disabled={revoked || revokingId === share.id}
                    onClick={() => void revoke(share.id)}
                    className="md-focus shrink-0 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-1 text-ui-xs hover:bg-dark-surfaceContainerHigh disabled:opacity-50"
                  >
                    {t('share.mine.revoke')}
                  </button>
                </div>
                <p className="mt-1 text-ui-xs text-dark-onSurfaceVariant">{t('share.mine.revokeHint')}</p>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
