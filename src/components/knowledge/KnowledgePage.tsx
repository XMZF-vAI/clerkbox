import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react'
import { FileText, Library, Loader2, Plus, Trash2, Upload } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import type { KnowledgeBase, KnowledgeDocument, KnowledgeImportProgress, KnowledgeImportResult } from '../../types/knowledge'
import Modal from '../ui/Modal'

const DocumentDialog = lazy(() => import('./KnowledgeDocumentDialog'))
const primary = 'md-focus inline-flex min-h-9 shrink-0 items-center gap-2 rounded-md3-sm bg-md-primary px-3 py-2 text-ui-sm font-medium text-md-onPrimary disabled:opacity-40'

export default function KnowledgePage() {
  const { t, i18n } = useTranslation()
  const [bases, setBases] = useState<KnowledgeBase[] | null>(null)
  const [baseId, setBaseId] = useState('')
  const [documents, setDocuments] = useState<KnowledgeDocument[] | null>(null)
  const [preview, setPreview] = useState<KnowledgeDocument | null>(null)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState<'create' | 'import' | 'remove'>()
  const [error, setError] = useState('')
  const [createError, setCreateError] = useState('')
  const [basesFailed, setBasesFailed] = useState(false)
  const [documentsFailed, setDocumentsFailed] = useState(false)
  const [basesAttempt, setBasesAttempt] = useState(0)
  const [documentsAttempt, setDocumentsAttempt] = useState(0)
  const [progress, setProgress] = useState<KnowledgeImportProgress | null>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const [outcome, setOutcome] = useState<KnowledgeImportResult | null>(null)
  const selectedBase = bases?.find((base) => base.id === baseId)

  useEffect(() => {
    let active = true
    void ipc.knowledge?.listBases().then((items) => {
      if (!active) return
      setBases(items)
      setBaseId(items[0]?.id ?? '')
    }).catch(() => { if (active) setBasesFailed(true) })
    return () => { active = false }
  }, [basesAttempt])

  useEffect(() => {
    if (!baseId) return
    let active = true
    void ipc.knowledge?.listDocuments(baseId).then((items) => {
      if (active) setDocuments(items)
    }).catch(() => { if (active) setDocumentsFailed(true) })
    return () => { active = false }
  }, [baseId, documentsAttempt])

  const selectBase = (id: string) => {
    if (id === baseId) return
    setError('')
    setOutcome(null)
    setDocuments(null)
    setDocumentsFailed(false)
    setBaseId(id)
  }

  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (!ipc.knowledge || !name.trim() || busy) return
    setBusy('create')
    setCreateError('')
    try {
      const created = await ipc.knowledge.createBase(name.trim())
      setBases((items) => [created, ...(items ?? [])])
      selectBase(created.id)
      setCreating(false)
    } catch {
      setCreateError('knowledge.createFailed')
    } finally { setBusy(undefined) }
  }

  const refresh = async () => {
    if (!ipc.knowledge) return
    const [items, docs] = await Promise.all([ipc.knowledge.listBases(), ipc.knowledge.listDocuments(baseId)])
    setBases(items)
    setDocuments(docs)
    setDocumentsFailed(false)
  }

  const importFiles = async () => {
    if (!ipc.knowledge || !baseId || busy) return
    setBusy('import')
    setError('')
    setOutcome(null)
    const unsubscribe = ipc.knowledge.onImportProgress(setProgress)
    try {
      const result = await ipc.knowledge.importDocuments(baseId)
      if (result.imported.length || result.failures.length) setOutcome(result)
      if (result.imported.length) await refresh()
    } catch {
      setError('knowledge.importFailed')
    } finally {
      unsubscribe()
      setProgress(null)
      setBusy(undefined)
    }
  }

  const remove = async (document: KnowledgeDocument) => {
    if (!ipc.knowledge || busy) return
    setBusy('remove')
    setError('')
    try {
      if (!await ipc.confirmDialog(t('knowledge.remove'), t('knowledge.confirmRemove', { name: document.name }))) return
      await ipc.knowledge.removeDocument(baseId, document.id)
      await refresh()
    } catch {
      setError('knowledge.removeFailed')
    } finally { setBusy(undefined) }
  }

  return (
    <div className="h-full overflow-auto px-5 py-6 text-dark-onSurface md:px-8">
      <div className="mx-auto max-w-5xl">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-dark-onSurfaceVariant/15 pb-4">
          <h1 className="flex items-center gap-2 text-lg font-semibold"><Library size={20} className="text-md-primary" />{t('knowledge.title')}</h1>
          <button type="button" className={primary} disabled={!bases || Boolean(busy)} onClick={() => {
            setName('')
            setCreateError('')
            setCreating(true)
          }}><Plus size={16} />{t('knowledge.newBase')}</button>
        </header>
        {error && <p role="alert" className="py-3 text-ui-sm text-md-error">{t(error)}</p>}
        {basesFailed && (
          <div className="flex flex-wrap items-center gap-3 py-3">
            <p role="alert" className="text-ui-sm text-md-error">{t('knowledge.loadFailed')}</p>
            <button type="button" className={primary} onClick={() => {
              setBasesFailed(false)
              setBasesAttempt((attempt) => attempt + 1)
            }}>{t('common.retry')}</button>
          </div>
        )}
        {!bases && !basesFailed && <Loader2 size={18} className="mt-5 animate-spin" aria-label={t('knowledge.loading')} />}
        {bases?.length === 0 && <p className="py-14 text-center text-ui-sm text-dark-onSurfaceVariant">{t('knowledge.emptyBases')}</p>}
        {selectedBase && (
          <div className="grid gap-5 pt-4 md:grid-cols-[200px_minmax(0,1fr)]">
            <nav aria-label={t('knowledge.title')} className="min-w-0 md:border-r md:border-dark-onSurfaceVariant/15 md:pr-4">
              <ul className="space-y-1">{bases?.map((base) => (
                <li key={base.id}>
                  <button type="button" disabled={Boolean(busy)} aria-pressed={base.id === baseId} onClick={() => selectBase(base.id)} title={base.name}
                    className={'md-focus flex min-h-10 w-full items-center gap-2 rounded-md3-sm px-3 text-left text-ui-sm ' +
                      (base.id === baseId ? 'bg-md-primary/10 font-medium text-md-primary' : 'hover:bg-dark-surfaceContainerHigh')}
                  >
                    <span className="min-w-0 flex-1 truncate">{base.name}</span>
                    <span className="shrink-0 tabular-nums text-ui-xs text-dark-onSurfaceVariant">{base.documentCount}</span>
                  </button>
                </li>
              ))}</ul>
            </nav>
            <section className="min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                <h2 className="min-w-0 break-words text-ui-sm font-semibold">{selectedBase.name}</h2>
                <button type="button" className={primary} disabled={Boolean(busy)} onClick={() => void importFiles()} aria-busy={busy === 'import'}>
                  {busy === 'import' ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />}
                  {t(busy === 'import' ? 'knowledge.importing' : 'knowledge.import')}
                </button>
              </div>
              {progress && (
                <p role="status" className="break-words pb-3 text-ui-sm text-dark-onSurfaceVariant">
                  {t('knowledge.importProgress', { ...progress })}
                </p>
              )}
              {outcome && (
                <div role="status" className="space-y-1 border-b border-dark-onSurfaceVariant/15 pb-3 text-ui-xs">
                  {outcome.imported.length > 0 && <p className="text-dark-onSurfaceVariant">{t('knowledge.imported', { count: outcome.imported.length })}</p>}
                  {outcome.failures.map(({ name: fileName, reason }, index) => (
                    <p className="break-words text-md-error" key={index}>{t('knowledge.fileError', { name: fileName, reason: t('knowledge.errors.' + reason) })}</p>
                  ))}
                </div>
              )}
              {documentsFailed && (
                <div className="flex flex-wrap items-center gap-3 pb-3">
                  <p role="alert" className="text-ui-sm text-md-error">{t('knowledge.loadFailed')}</p>
                  <button type="button" className={primary} disabled={Boolean(busy)} onClick={() => {
                    setDocumentsFailed(false)
                    setDocumentsAttempt((attempt) => attempt + 1)
                  }}>{t('common.retry')}</button>
                </div>
              )}
              {!documents && !documentsFailed && <Loader2 size={18} className="mt-4 animate-spin" aria-label={t('knowledge.loading')} />}
              {documents?.length === 0 && <p className="py-10 text-center text-ui-sm text-dark-onSurfaceVariant">{t('knowledge.emptyDocuments')}</p>}
              <ul className="divide-y divide-dark-onSurfaceVariant/10 border-t border-dark-onSurfaceVariant/15">
                {documents?.map((document) => (
                  <li key={document.id} className="flex min-h-12 items-center gap-3">
                    <button type="button" className="md-focus flex min-w-0 flex-1 items-center gap-2 rounded-md3-sm px-2 py-2 text-left text-ui-sm hover:bg-dark-surfaceContainerHigh"
                      onClick={() => setPreview(document)} title={document.name}
                    ><FileText size={16} className="shrink-0 text-md-primary" /><span className="truncate">{document.name}</span></button>
                    <time dateTime={new Date(document.importedAt).toISOString()} className="hidden shrink-0 text-ui-xs text-dark-onSurfaceVariant sm:block">
                      {new Date(document.importedAt).toLocaleDateString(i18n.language)}
                    </time>
                    <button type="button" onClick={() => void remove(document)} disabled={Boolean(busy)} title={t('knowledge.remove')}
                      aria-label={t('knowledge.removeNamed', { name: document.name })}
                      className="md-focus grid size-9 shrink-0 place-items-center rounded-md3-sm text-dark-onSurfaceVariant hover:bg-md-error/10 hover:text-md-error disabled:opacity-40"
                    ><Trash2 size={15} /></button>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        )}
      </div>
      {creating && (
        <Modal title={t('knowledge.newBase')} initialFocus={nameInput} onClose={() => { if (!busy) setCreating(false) }} widthClass="w-[400px]">
          <form onSubmit={(event) => void create(event)} className="space-y-3">
            <label className="block text-ui-sm">
              {t('knowledge.name')}
              <input ref={nameInput} value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required disabled={Boolean(busy)}
                className="md-focus mt-1 block w-full rounded-md3-sm border border-dark-onSurfaceVariant/25 bg-dark-surfaceContainer px-3 py-2" />
            </label>
            {createError && <p role="alert" className="text-ui-sm text-md-error">{t(createError)}</p>}
            <div className="flex justify-end"><button type="submit" className={primary} disabled={!name.trim() || Boolean(busy)}>{t('knowledge.create')}</button></div>
          </form>
        </Modal>
      )}
      {preview && <Suspense fallback={null}><DocumentDialog id={preview.id} name={preview.name} onClose={() => setPreview(null)} /></Suspense>}
    </div>
  )
}
