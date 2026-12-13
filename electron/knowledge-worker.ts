import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { KnowledgeImportError, KnowledgeLibrary } from './knowledge-library'
import type { KnowledgeRequest, KnowledgeReply } from './knowledge-client'

const port = parentPort!
const directory = path.join(String(workerData), 'knowledge-library')
mkdirSync(directory, { recursive: true })
const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined
if (!sqlite) throw new Error('knowledge-sqlite-unavailable')
const library = new KnowledgeLibrary(new sqlite.DatabaseSync(path.join(directory, 'library.sqlite')))

port.on('message', async ({ id, method, args }: KnowledgeRequest) => {
  let reply: KnowledgeReply
  try {
    const call = library[method] as (...args: unknown[]) => unknown
    reply = { id, value: await call.apply(library, args) }
  } catch (error) {
    reply = {
      id,
      error: error instanceof Error ? error.message : String(error),
      reason: error instanceof KnowledgeImportError ? error.reason : undefined,
    }
  }
  port.postMessage(reply)
})
