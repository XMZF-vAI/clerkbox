/**
 * 工作台文件面板的预览请求（命令面板的文件搜索命中 → 打开该文件）。
 *
 * FilesPanel 的预览状态在组件内部，没有对外 API；这里用一份一次性请求把目标路径递进去，
 * 面板挂载后消费。与 message-focus 同样的「保留到被消费」语义。
 */

let pendingPath: string | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

export function requestFilePreview(path: string): void {
  pendingPath = path
  notify()
}

export function peekFilePreview(): string | null {
  return pendingPath
}

export function clearFilePreview(): void {
  if (!pendingPath) return
  pendingPath = null
  notify()
}

export function subscribeFilePreview(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
