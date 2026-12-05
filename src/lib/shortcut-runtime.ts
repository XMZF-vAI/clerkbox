/**
 * 系统全局作用域（scope: 'global'）的注册面。
 *
 * 窗口内作用域由 use-global-shortcuts 的 keydown 监听处理；系统级绑定必须交给主进程
 * globalShortcut（应用失焦时也要能触发），因此这里只负责「把当前命令表同步给主进程」
 * 并把注册失败（如组合键被别的应用占用）暴露给设置页。
 */
import { ipc } from './ipc-client'
import { toAccelerator, type ShortcutBinding } from './shortcuts'

export interface GlobalShortcutFailure {
  id: string
  accelerator: string
  reason: string
}

let failures: GlobalShortcutFailure[] = []
const listeners = new Set<() => void>()

export function getGlobalShortcutFailures(): GlobalShortcutFailure[] {
  return failures
}

export function subscribeGlobalShortcutFailures(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

let recording = false

/** 设置页录键期间为 true：全局钩子必须整体让路，否则录下的组合键会先触发命令 */
export function setShortcutRecording(active: boolean): void {
  recording = active
}

export function isShortcutRecording(): boolean {
  return recording
}

function setFailures(next: GlobalShortcutFailure[]): void {
  failures = next
  for (const listener of listeners) listener()
}

export interface GlobalShortcutCandidate {
  id: string
  shortcut?: ShortcutBinding
}

/** 把命令表里 scope=global 的绑定同步给主进程；空列表 = 全部注销 */
export async function syncGlobalShortcuts(commands: GlobalShortcutCandidate[]): Promise<void> {
  const wanted = commands.flatMap((command) => {
    const shortcut = command.shortcut
    if (!shortcut || shortcut.scope !== 'global') return []
    const accelerator = toAccelerator(shortcut)
    return accelerator ? [{ id: command.id, accelerator }] : []
  })
  try {
    const result = await ipc.registerGlobalShortcuts(wanted)
    setFailures(result.failed)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    setFailures(wanted.map((entry) => ({ ...entry, reason })))
  }
}
