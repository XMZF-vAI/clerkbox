import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { KnowledgeLibrary } from '../electron/knowledge-library'
import { mapMessageRows, messageToRow } from '../src/lib/chat-row'

const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')

function makePdf(): string {
  const nl = String.fromCharCode(10)
  const text = 'BT /F1 16 Tf 30 100 Td (Quartz delivery terms) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 180] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    ['<< /Length ' + text.length + ' >>', 'stream', text, 'endstream'].join(nl),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4' + nl
  const xref = ['0000000000 65535 f ']
  for (const [index, object] of objects.entries()) {
    xref.push(String(pdf.length).padStart(10, '0') + ' 00000 n ')
    pdf += [String(index + 1) + ' 0 obj', object, 'endobj', ''].join(nl)
  }
  return pdf + ['xref', '0 6', ...xref, 'trailer', '<< /Size 6 /Root 1 0 R >>', 'startxref', String(pdf.length), '%%EOF', ''].join(nl)
}

it('indexes scoped Chinese and English documents, keeps originals, and removes indexed results', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'clerkbox-knowledge-'))
  const dbPath = join(folder, 'library.sqlite')
  let db = new sqlite.DatabaseSync(dbPath)
  try {
    const library = new KnowledgeLibrary(db)
    const selected = library.createBase('Selected')
    const other = library.createBase('Other')
    const source = join(folder, 'policy.md')
    const contents = '交付周期七天。 Supplier terms apply. API接口规范'
    await writeFile(source, contents)
    const document = await library.importDocument(selected.id, source)
    await writeFile(source, '交付周期三十天。 Other supplier terms.')
    await library.importDocument(other.id, source)

    // Simulate a populated database with the previous index layout.
    db.exec("PRAGMA user_version = 0; UPDATE keyword_index SET tokens = 'api接口规范' WHERE tokens MATCH 'api'")
    db.close()
    db = new sqlite.DatabaseSync(dbPath)
    const reopened = new KnowledgeLibrary(db)
    expect(reopened.listDocuments(selected.id)).toEqual([document])
    expect(reopened.search([selected.id], '交付周期')).toMatchObject([{ documentId: document.id, excerpt: contents }])
    expect(reopened.search([selected.id], 'supplier')).toHaveLength(1)
    for (const query of ['API', '接口', '规范', '规']) {
      expect(reopened.search([selected.id], query)).toMatchObject([{ documentId: document.id }])
    }
    expect(reopened.search([selected.id], '三十')).toEqual([])
    expect(reopened.preview(document.id)?.data).toBe(Buffer.from(contents).toString('base64'))
    reopened.removeDocument(other.id, document.id)
    expect(reopened.search([selected.id], 'supplier')).toHaveLength(1)
    reopened.removeDocument(selected.id, document.id)
    expect(reopened.search([selected.id], 'supplier')).toEqual([])
    expect(reopened.preview(document.id)).toBeNull()
  } finally {
    db.close()
    await rm(folder, { recursive: true, force: true })
  }
})

it('rejects textless files and persists an excerpt and PDF page in the chat row', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'clerkbox-knowledge-'))
  const db = new sqlite.DatabaseSync(':memory:')
  try {
    const library = new KnowledgeLibrary(db)
    const base = library.createBase('Policies')
    const empty = join(folder, 'empty.txt')
    await writeFile(empty, ' ')
    await expect(library.importDocument(base.id, empty)).rejects.toMatchObject({ reason: 'noText' })
    const path = join(folder, 'policy.pdf')
    await writeFile(path, makePdf())
    const document = await library.importDocument(base.id, path)
    const sources = library.search([base.id], 'quartz')
    expect(sources).toMatchObject([{ documentId: document.id, page: 1, excerpt: 'Quartz delivery terms' }])
    const row = messageToRow({
      id: 'assistant-1', role: 'assistant', content: '', timestamp: 1,
      toolResults: [{ toolCallId: 'search-1', content: 'result', knowledgeSources: sources }],
    }, 'chat-1')
    library.removeDocument(base.id, document.id)
    expect(mapMessageRows([row])[0]?.toolResults?.[0]?.knowledgeSources).toEqual(sources)
  } finally {
    db.close()
    await rm(folder, { recursive: true, force: true })
  }
})
