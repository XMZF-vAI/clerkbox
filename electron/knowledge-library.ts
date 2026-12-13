import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type * as PdfJs from 'pdfjs-dist'
import { parseKnowledgeBaseIds, type KnowledgeBase, type KnowledgeDocument, type KnowledgeImportFailure, type KnowledgePreview, type KnowledgeSource } from '../src/types/knowledge'

const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_TEXT_LENGTH = 1_000_000
const MAX_PAGES = 300
const CHUNK_LENGTH = 700
const CHUNK_OVERLAP = 100
const INDEX_VERSION = 1
const MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.pdf': 'application/pdf',
}

export class KnowledgeImportError extends Error {
  constructor(readonly reason: KnowledgeImportFailure['reason']) { super(reason) }
}

function tokenize(text: string, forIndex = false): string[] {
  const runs = text.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}])+/gu) ?? []
  return runs.flatMap((run) => {
    const chars = Array.from(run)
    if (!/\p{Script=Han}/u.test(chars[0] ?? '')) return [run]
    if (chars.length < 2) return chars
    const pairs = chars.slice(0, -1).map((char, i) => char + chars[i + 1])
    return forIndex ? [...pairs, ...chars] : pairs
  })
}

async function readDocument(filePath: string): Promise<{ bytes: Buffer; mimeType: string; chunks: { text: string; page: number | null }[] }> {
  const mimeType = MIME_TYPES[path.extname(filePath).toLowerCase()]
  if (!mimeType) throw new KnowledgeImportError('invalidFile')
  const file = await open(filePath, 'r')
  let bytes: Buffer
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new KnowledgeImportError('invalidFile')
    if (stat.size > MAX_FILE_BYTES) throw new KnowledgeImportError('tooLarge')
    bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== stat.size) throw new KnowledgeImportError('invalidFile')
    bytes = bytes.subarray(0, bytesRead)
  } finally {
    await file.close()
  }

  let totalLength = 0
  const chunks: { text: string; page: number | null }[] = []
  const addText = (text: string, page: number | null) => {
    totalLength += text.length
    if (totalLength > MAX_TEXT_LENGTH) throw new KnowledgeImportError('tooMuchText')
    const body = text.replace(/\s+/g, ' ').trim()
    for (let start = 0; start < body.length; start += CHUNK_LENGTH - CHUNK_OVERLAP) {
      chunks.push({ text: body.slice(start, start + CHUNK_LENGTH), page })
      if (start + CHUNK_LENGTH >= body.length) break
    }
  }

  if (mimeType === 'application/pdf') {
    const pdf = require('pdfjs-dist/legacy/build/pdf.mjs') as typeof PdfJs
    const task = pdf.getDocument({ data: Uint8Array.from(bytes), useSystemFonts: true, stopAtErrors: true })
    try {
      const doc = await task.promise
      if (doc.numPages > MAX_PAGES) throw new KnowledgeImportError('tooMuchText')
      for (let page = 1; page <= doc.numPages; page++) {
        const current = await doc.getPage(page)
        const content = await current.getTextContent()
        addText(content.items.map((item) => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join(''), page)
        current.cleanup()
      }
    } catch (error) {
      if (error instanceof KnowledgeImportError) throw error
      throw new KnowledgeImportError('invalidFile')
    } finally {
      await task.destroy()
    }
  } else {
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (text.includes('\0')) throw new Error('Binary content')
    } catch {
      throw new KnowledgeImportError('invalidFile')
    }
    addText(text, null)
  }
  if (!chunks.length) throw new KnowledgeImportError('noText')
  return { bytes, mimeType, chunks }
}

export class KnowledgeLibrary {
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      'PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;' +
      'CREATE TABLE IF NOT EXISTS bases (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS documents (' +
      '  id TEXT PRIMARY KEY, base_id TEXT NOT NULL REFERENCES bases(id), name TEXT NOT NULL,' +
      '  size INTEGER NOT NULL, imported_at INTEGER NOT NULL, mime_type TEXT NOT NULL, original BLOB NOT NULL' +
      '); CREATE INDEX IF NOT EXISTS documents_by_base ON documents(base_id);' +
      'CREATE TABLE IF NOT EXISTS chunks (' +
      '  id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL REFERENCES documents(id), body TEXT NOT NULL, page INTEGER' +
      '); CREATE INDEX IF NOT EXISTS chunks_by_document ON chunks(document_id);' +
      'CREATE VIRTUAL TABLE IF NOT EXISTS keyword_index USING fts5(title, tokens);',
    )
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < INDEX_VERSION) {
      this.transaction(() => {
        db.exec('DELETE FROM keyword_index')
        const insert = db.prepare('INSERT INTO keyword_index (rowid, title, tokens) VALUES (?, ?, ?)')
        const chunks = db.prepare('SELECT c.id, c.body, d.name FROM chunks c JOIN documents d ON d.id = c.document_id')
        for (const row of chunks.iterate()) {
          insert.run(row.id!, tokenize(String(row.name), true).join(' '), tokenize(String(row.body), true).join(' '))
        }
        db.exec('PRAGMA user_version = ' + INDEX_VERSION)
      })
    }
  }

  listBases(): KnowledgeBase[] {
    return this.db.prepare(
      'SELECT b.id, b.name, COUNT(d.id) AS documentCount FROM bases b LEFT JOIN documents d ON d.base_id = b.id' +
      ' GROUP BY b.id ORDER BY b.created_at DESC, b.name',
    ).all() as unknown as KnowledgeBase[]
  }

  createBase(value: unknown): KnowledgeBase {
    const name = typeof value === 'string' ? value.trim() : ''
    if (!name || name.length > 80) throw new Error('knowledge-invalid-name')
    const id = randomUUID()
    this.db.prepare('INSERT INTO bases VALUES (?, ?, ?)').run(id, name, Date.now())
    return { id, name, documentCount: 0 }
  }

  listDocuments(baseId: string): KnowledgeDocument[] {
    return this.db.prepare(
      'SELECT id, name, size, imported_at AS importedAt FROM documents WHERE base_id = ? ORDER BY imported_at DESC, name',
    ).all(baseId) as unknown as KnowledgeDocument[]
  }

  private transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async importDocument(baseId: string, filePath: string): Promise<KnowledgeDocument> {
    const { bytes, mimeType, chunks } = await readDocument(filePath)
    const document = { id: randomUUID(), name: path.basename(filePath), size: bytes.length, importedAt: Date.now() }
    return this.transaction(() => {
      this.db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        document.id, baseId, document.name, document.size, document.importedAt, mimeType, bytes,
      )
      const insertChunk = this.db.prepare('INSERT INTO chunks (document_id, body, page) VALUES (?, ?, ?)')
      const insertIndex = this.db.prepare('INSERT INTO keyword_index (rowid, title, tokens) VALUES (?, ?, ?)')
      const title = tokenize(document.name, true).join(' ')
      for (const chunk of chunks) {
        const { lastInsertRowid } = insertChunk.run(document.id, chunk.text, chunk.page)
        insertIndex.run(lastInsertRowid, title, tokenize(chunk.text, true).join(' '))
      }
      return document
    })
  }

  removeDocument(baseId: string, documentId: string): void {
    this.transaction(() => {
      if (!this.db.prepare('SELECT id FROM documents WHERE id = ? AND base_id = ?').get(documentId, baseId)) return
      this.db.prepare('DELETE FROM keyword_index WHERE rowid IN (SELECT id FROM chunks WHERE document_id = ?)').run(documentId)
      this.db.prepare('DELETE FROM chunks WHERE document_id = ?').run(documentId)
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(documentId)
    })
  }

  preview(documentId: string): KnowledgePreview | null {
    const result = this.db.prepare('SELECT name, mime_type, original FROM documents WHERE id = ?').get(documentId)
    if (!result) return null
    return { name: String(result.name), data: Buffer.from(result.original as Uint8Array).toString('base64'), mimeType: String(result.mime_type) }
  }

  search(baseIds: string[], query: string): KnowledgeSource[] {
    const ids = parseKnowledgeBaseIds(baseIds)
    const terms = [...new Set(tokenize(query.slice(0, 300)))].slice(0, 48)
    if (!ids.length || !terms.length) return []
    const rows = this.db.prepare(
      'SELECT d.base_id AS baseId, d.id AS documentId, c.id AS chunkId, d.name, c.body AS excerpt, c.page' +
      ' FROM keyword_index JOIN chunks c ON c.id = keyword_index.rowid JOIN documents d ON d.id = c.document_id' +
      ' WHERE keyword_index MATCH ? AND d.base_id IN (' + ids.map(() => '?').join(', ') + ')' +
      ' ORDER BY bm25(keyword_index, 0.5, 1.0), c.id LIMIT 6',
    ).all(terms.map((term) => '"' + term + '"').join(' OR '), ...ids)
    return rows.map((row) => ({
      baseId: String(row.baseId), documentId: String(row.documentId), chunkId: Number(row.chunkId),
      name: String(row.name), excerpt: String(row.excerpt),
      ...(typeof row.page === 'number' ? { page: row.page } : {}),
    }))
  }
}
