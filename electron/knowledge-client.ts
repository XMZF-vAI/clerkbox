import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { KnowledgeImportFailure } from '../src/types/knowledge'
import { KnowledgeImportError, type KnowledgeLibrary } from './knowledge-library'

type Method = keyof KnowledgeLibrary
export type KnowledgeRequest = { id: number; method: Method; args: unknown[] }
export type KnowledgeReply = { id: number } & (
  { value: unknown } | { error: string; reason?: KnowledgeImportFailure['reason'] }
)

interface KnowledgeWorker {
  worker: Worker
  requests: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>
}

const clients = new Map<string, KnowledgeWorker>()
let nextId = 0

function getWorker(userData: string): KnowledgeWorker {
  const existing = clients.get(userData)
  if (existing) return existing

  const worker = new Worker(path.join(__dirname, 'knowledge-worker.js'), { workerData: userData })
  const requests: KnowledgeWorker['requests'] = new Map()
  const client = { worker, requests }
  clients.set(userData, client)

  const fail = (error: Error) => {
    if (clients.get(userData) === client) clients.delete(userData)
    for (const request of requests.values()) request.reject(error)
    requests.clear()
  }
  worker.on('error', fail)
  worker.on('exit', (code) => fail(new Error(`Knowledge worker exited (${code})`)))
  worker.on('message', (reply: KnowledgeReply) => {
    const request = requests.get(reply.id)
    if (!request) return
    requests.delete(reply.id)
    if (!requests.size) worker.unref()
    if ('error' in reply) {
      request.reject(reply.reason ? new KnowledgeImportError(reply.reason) : new Error(reply.error))
    } else {
      request.resolve(reply.value)
    }
  })
  worker.unref()
  return client
}

export function callKnowledge<M extends Method>(
  userData: string, method: M, ...args: Parameters<KnowledgeLibrary[M]>
): Promise<Awaited<ReturnType<KnowledgeLibrary[M]>>> {
  const { worker, requests } = getWorker(userData)
  const id = ++nextId
  return new Promise<Awaited<ReturnType<KnowledgeLibrary[M]>>>((resolve, reject) => {
    requests.set(id, { resolve: (value) => resolve(value as Awaited<ReturnType<KnowledgeLibrary[M]>>), reject })
    worker.ref()
    try {
      worker.postMessage({ id, method, args } satisfies KnowledgeRequest)
    } catch (error) {
      requests.delete(id)
      if (!requests.size) worker.unref()
      reject(error)
    }
  })
}
