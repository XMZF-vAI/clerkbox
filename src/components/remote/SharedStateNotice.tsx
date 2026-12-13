import { useEffect, useState } from 'react'
import { AlertCircle, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { flushSharedStorage, refreshSharedState, reloadSharedState } from '../../lib/shared-storage'

/** Persist failures must be visible; an optimistic switch is not proof it reached the host. */
export default function SharedStateNotice() {
  const { t } = useTranslation()
  const [notice, setNotice] = useState<{ conflict: boolean; name?: string } | null>(null)
  const [recovering, setRecovering] = useState(false)
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<NonNullable<typeof notice>>).detail
      setNotice({ conflict: detail?.conflict === true, name: detail?.name })
    }
    window.addEventListener('clerkbox-shared-state-error', listener)
    return () => window.removeEventListener('clerkbox-shared-state-error', listener)
  }, [])
  if (!notice) return null
  const reload = notice.conflict && !!notice.name
  async function recover() {
    if (!notice) return
    setRecovering(true)
    try {
      if (notice.conflict && notice.name) await reloadSharedState(notice.name)
      else {
        await flushSharedStorage()
        await refreshSharedState()
      }
      setNotice((current) => current === notice ? null : current)
    } catch {
      // Save failures emit an updated notice. Keep it visible while offline.
    } finally {
      setRecovering(false)
    }
  }
  return <div role="alert" className="fixed bottom-16 left-1/2 z-[120] flex w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 items-start gap-3 rounded-md3-md border border-md-error/35 bg-dark-surfaceContainerHigh px-4 py-3 text-ui-sm text-dark-onSurface shadow-elevation-3">
    <AlertCircle size={18} className="mt-0.5 shrink-0 text-md-error" aria-hidden />
    <div className="min-w-0 flex-1">
      <p className="leading-relaxed">{t(notice.conflict ? 'remoteAccess.cloudStateConflict' : 'remoteAccess.cloudStateSaveError')}</p>
      <button type="button" onClick={() => void recover()} disabled={recovering} className="md-focus mt-1 min-h-9 rounded-md3-sm px-2 text-md-primary disabled:opacity-50">
        {t(reload ? 'remoteAccess.cloudStateReload' : 'common.retry')}
      </button>
    </div>
    <button type="button" onClick={() => setNotice(null)} className="flex min-h-9 min-w-9 items-center justify-center rounded-md3-sm hover:bg-dark-onSurface/10" aria-label={t('common.close')}><X size={16} /></button>
  </div>
}
