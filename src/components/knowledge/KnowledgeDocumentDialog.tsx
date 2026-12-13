import { useEffect, useState } from 'react'
import { FileViewer } from '@open-file-viewer/react'
import { pdfPlugin, textPlugin } from '@open-file-viewer/core'
import '@open-file-viewer/core/style.css'
import pdfWorkerSrc from 'pdfjs-dist/build/pdf.worker.mjs?url'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import Modal from '../ui/Modal'

const plugins = [pdfPlugin({ workerSrc: pdfWorkerSrc }), textPlugin()]

export default function KnowledgeDocumentDialog({ id, name, page, excerpt, onClose }: {
  id: string
  name: string
  page?: number
  excerpt?: string
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const [openOriginal, setOpenOriginal] = useState(!excerpt)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState('')

  useEffect(() => {
    if (!openOriginal || !ipc.knowledge) return
    let active = true
    setLoading(true)
    void ipc.knowledge.preview(id).then((preview) => {
      if (!active) return
      if (preview) {
        const binary = atob(preview.data)
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
        setFile(new File([bytes], preview.name, { type: preview.mimeType }))
      } else {
        setStatus('knowledge.originalMissing')
      }
    }).catch(() => {
      if (active) setStatus('knowledge.previewFailed')
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [id, openOriginal])

  return (
    <Modal title={name} description={page ? t('knowledge.page', { page }) : undefined} onClose={onClose} widthClass="w-[800px]">
      {excerpt && <p className="whitespace-pre-wrap break-words border-l-2 border-md-primary/40 pl-3 text-ui-sm leading-relaxed">{excerpt}</p>}
      {!openOriginal && ipc.knowledge && (
        <button type="button" className="md-focus rounded-md3-sm px-2 py-1.5 text-ui-sm text-md-primary" onClick={() => setOpenOriginal(true)}>
          {t('knowledge.original')}
        </button>
      )}
      {loading && <Loader2 size={18} className="animate-spin" aria-label={t('knowledge.loading')} />}
      {status && <p role="status" className="text-ui-sm text-dark-onSurfaceVariant">{t(status)}</p>}
      {file && !status && (
        <div className="h-[50vh] min-h-40 overflow-hidden">
          <FileViewer file={file} fileName={file.name} initialPage={page} width="100%" height="100%" theme="auto" plugins={plugins} fallback="inline"
            onError={() => setStatus('knowledge.previewFailed')} onUnsupported={() => setStatus('knowledge.previewFailed')} />
        </div>
      )}
    </Modal>
  )
}
