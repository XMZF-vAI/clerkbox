import { app, ipcMain, type IpcMainInvokeEvent, type OpenDialogOptions, type OpenDialogReturnValue } from 'electron'
import path from 'node:path'
import { callKnowledge } from './knowledge-client'
import { KnowledgeImportError } from './knowledge-library'
import { isKnowledgeId, parseKnowledgeBaseIds, type KnowledgeImportResult } from '../src/types/knowledge'

function requireId(value: unknown): string {
  if (!isKnowledgeId(value)) throw new Error('knowledge-invalid-id')
  return value
}

export function registerKnowledgeIpc(
  isTrustedDesktop: (event: IpcMainInvokeEvent | null) => boolean,
  pickFiles: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>,
): void {
  const handle = (name: string, action: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    ipcMain.handle('knowledge:' + name, async (event, ...args) => {
      if (!isTrustedDesktop(event)) throw new Error('knowledge-desktop-only')
      return action(event, ...args)
    })
  }

  let importing = false
  const userData = () => app.getPath('userData')
  handle('list-bases', () => callKnowledge(userData(), 'listBases'))
  handle('create-base', (_event, name) => callKnowledge(userData(), 'createBase', name))
  handle('list-documents', (_event, baseId) => callKnowledge(userData(), 'listDocuments', requireId(baseId)))
  handle('remove-document', (_event, baseId, documentId) => callKnowledge(userData(), 'removeDocument', requireId(baseId), requireId(documentId)))
  handle('preview', (_event, documentId) => callKnowledge(userData(), 'preview', requireId(documentId)))
  handle('search', (_event, baseIds, query) => callKnowledge(userData(), 'search', parseKnowledgeBaseIds(baseIds), typeof query === 'string' ? query : ''))
  handle('import-documents', async (event, rawBaseId): Promise<KnowledgeImportResult> => {
    const baseId = requireId(rawBaseId)
    if (importing) throw new Error('knowledge-import-busy')
    importing = true
    try {
      const files = await pickFiles({
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'TXT / Markdown / PDF', extensions: ['txt', 'md', 'markdown', 'pdf'] }],
      })
      const result: KnowledgeImportResult = { imported: [], failures: [] }
      if (files.canceled) return result
      for (const [index, filePath] of files.filePaths.entries()) {
        const name = path.basename(filePath)
        if (!event.sender.isDestroyed()) {
          event.sender.send('knowledge:import-progress', { name, current: index + 1, total: files.filePaths.length })
        }
        try {
          result.imported.push(await callKnowledge(userData(), 'importDocument', baseId, filePath))
        } catch (error) {
          result.failures.push({ name, reason: error instanceof KnowledgeImportError ? error.reason : 'failed' })
        }
      }
      return result
    } finally {
      importing = false
    }
  })
}
