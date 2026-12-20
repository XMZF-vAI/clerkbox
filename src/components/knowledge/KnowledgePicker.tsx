import { useState, type ReactNode } from 'react'
import { Library, Loader2 } from 'lucide-react'
import { Button, Checkbox, Spinner } from 'glisse'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import { useUIStore } from '../../stores/ui-store'
import { MAX_SELECTED_KNOWLEDGE_BASES, type KnowledgeBase } from '../../types/knowledge'
import Modal from '../ui/Modal'

interface Props {
  sessionId: string
  selected?: string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
  vibe?: boolean
  onOpen?: () => void
  renderTrigger?: (show: () => void) => ReactNode
}

export default function KnowledgePicker({ sessionId, selected = [], onChange, disabled, vibe, onOpen, renderTrigger }: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [bases, setBases] = useState<KnowledgeBase[] | null>(null)
  const [error, setError] = useState('')

  const show = async () => {
    if (!ipc.knowledge) return
    setBases(null)
    setError('')
    setOpen(true)
    try {
      if (!await ipc.workspaceIsLocalSession(sessionId)) {
        setError('knowledge.localWorkspaceRequired')
        return
      }
      setBases(await ipc.knowledge.listBases())
    } catch {
      setError('knowledge.loadFailed')
    }
  }

  const openPicker = () => {
    if (disabled) return
    onOpen?.()
    void show()
  }
  const createBase = () => {
    setOpen(false)
    useUIStore.getState().setShowKnowledge(true)
  }
  return (
    <>
      {renderTrigger ? renderTrigger(openPicker) : (
      <button type="button" onClick={openPicker} disabled={disabled} aria-haspopup="dialog"
        aria-label={t('knowledge.choose')} title={t('knowledge.choose')}
        className={'md-focus relative flex h-8 shrink-0 items-center justify-center rounded-md3-sm px-2 disabled:opacity-40 max-md:h-11 ' +
          (selected.length ? 'bg-md-primary/15 text-md-primary' : vibe ? 'text-white/70 hover:bg-white/15' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer')}
      >
        <Library size={16} />
        {selected.length > 0 && <span className="ml-1 tabular-nums text-ui-xs">{selected.length}</span>}
      </button>
      )}
      {open && (
        <Modal title={t('knowledge.choose')} onClose={() => setOpen(false)} widthClass="w-[400px]"
          description={bases?.length ? t('knowledge.selectedLimit', { count: selected.length, max: MAX_SELECTED_KNOWLEDGE_BASES }) : undefined}
          footer={vibe
            ? <Button variant="filled" onClick={() => setOpen(false)}>{t('common.ok')}</Button>
            : <button type="button" onClick={() => setOpen(false)} className="md-focus rounded-md3-sm bg-md-primary px-4 py-2 text-ui-sm text-md-onPrimary">{t('common.ok')}</button>}
        >
          {error ? <p role="alert" className="text-ui-sm text-md-error">{t(error)}</p> : !bases ? (
            vibe ? <Spinner aria-label={t('knowledge.loading')} /> : <Loader2 className="animate-spin" size={18} aria-label={t('knowledge.loading')} />
          ) : bases.length === 0 ? (
            vibe ? <Button onClick={createBase}>{t('knowledge.newBase')}</Button>
              : <button type="button" className="md-focus rounded-md3-sm px-2 py-1 text-md-primary" onClick={createBase}>{t('knowledge.newBase')}</button>
          ) : (
            <ul className="divide-y divide-dark-onSurfaceVariant/10">
              {bases.map((base) => {
                const checked = selected.includes(base.id)
                const atLimit = !checked && selected.length >= MAX_SELECTED_KNOWLEDGE_BASES
                const toggle = () => onChange(checked ? selected.filter((id) => id !== base.id) : [...selected, base.id])
                return (
                  <li key={base.id}>
                    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-ui-sm">
                      {vibe
                        ? <Checkbox checked={checked} disabled={atLimit} onCheckedChange={toggle} />
                        : <input type="checkbox" checked={checked} disabled={atLimit} onChange={toggle} />}
                      <span className="min-w-0 flex-1 break-words">{base.name}</span>
                      <span className={`shrink-0 text-ui-xs ${vibe ? 'text-white/75' : 'text-dark-onSurfaceVariant'}`}>{t('knowledge.count', { count: base.documentCount })}</span>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
        </Modal>
      )}
    </>
  )
}
