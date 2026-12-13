import { lazy, Suspense, useState } from 'react'
import { FileText } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { KnowledgeSource } from '../../types/knowledge'

const DocumentDialog = lazy(() => import('./KnowledgeDocumentDialog'))

export default function KnowledgeSources({ sources }: { sources: KnowledgeSource[] }) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<KnowledgeSource | null>(null)
  return (
    <div className="space-y-1.5">
      <p className="text-ui-xs font-medium text-dark-onSurfaceVariant">{t('knowledge.sources')}</p>
      <ul className="flex flex-wrap gap-1.5">
        {sources.map((source) => (
          <li key={source.chunkId} className="min-w-0 max-w-full">
            <button type="button" onClick={() => setSelected(source)} title={source.name}
              className="md-focus flex max-w-full items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/15 px-2 py-1.5 text-left text-ui-xs text-dark-onSurface hover:bg-dark-surfaceContainer"
            >
              <FileText size={13} className="shrink-0 text-md-primary" />
              <span className="truncate">{source.name}</span>
              {source.page && <span className="shrink-0 text-dark-onSurfaceVariant">{t('knowledge.page', { page: source.page })}</span>}
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <Suspense fallback={null}>
          <DocumentDialog id={selected.documentId} name={selected.name} page={selected.page} excerpt={selected.excerpt} onClose={() => setSelected(null)} />
        </Suspense>
      )}
    </div>
  )
}
