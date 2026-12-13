export interface KnowledgeBase {
  id: string
  name: string
  documentCount: number
}

export interface KnowledgeDocument {
  id: string
  name: string
  size: number
  importedAt: number
}

export interface KnowledgeSource {
  baseId: string
  documentId: string
  chunkId: number
  name: string
  excerpt: string
  page?: number
}

export interface KnowledgeImportFailure {
  name: string
  reason: 'tooLarge' | 'noText' | 'invalidFile' | 'tooMuchText' | 'failed'
}

export interface KnowledgePreview {
  name: string
  data: string
  mimeType: string
}

export interface KnowledgeImportResult {
  imported: KnowledgeDocument[]
  failures: KnowledgeImportFailure[]
}

export interface KnowledgeImportProgress {
  name: string
  current: number
  total: number
}

export interface KnowledgeAPI {
  listBases(): Promise<KnowledgeBase[]>
  createBase(name: string): Promise<KnowledgeBase>
  listDocuments(baseId: string): Promise<KnowledgeDocument[]>
  importDocuments(baseId: string): Promise<KnowledgeImportResult>
  onImportProgress(callback: (progress: KnowledgeImportProgress) => void): () => void
  removeDocument(baseId: string, documentId: string): Promise<void>
  preview(documentId: string): Promise<KnowledgePreview | null>
  search(baseIds: string[], query: string): Promise<KnowledgeSource[]>
}

export const MAX_SELECTED_KNOWLEDGE_BASES = 8

export function isKnowledgeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
}

export function parseKnowledgeBaseIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.slice(0, MAX_SELECTED_KNOWLEDGE_BASES).filter(isKnowledgeId))]
}
