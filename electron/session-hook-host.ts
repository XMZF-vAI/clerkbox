import { randomUUID } from 'node:crypto'
import { HOOK_GATE_MAX_REASON_LENGTH, HOOK_GATE_MAX_STDOUT_BYTES, SessionHookRuntime, parseSessionHookDefinition } from '../src/lib/session-hooks'
import { isTrustableDirectory, isTrustedDirectory } from '../src/lib/workspace-trust'
import type { SessionHookAuditRecord, SessionHookContext, SessionHookDefinition, SessionHookEvent, SessionHookGateResult } from '../src/types/session-hooks'
import { commandTasks } from './command-tasks'

export interface DesktopSessionHooksSnapshot {
  hooks: SessionHookDefinition[]
  trustedDirectories: string[]
}

const shell = process.platform === 'win32' ? 'cmd' : 'sh'
const maximumHooks = 200
const maximumTrustedDirectories = 200
let trustedDirectories: string[] = []
let commandRejection = (_command: string, _argv?: string[]): string | null => 'desktop-hooks-unavailable'

export const desktopSessionHooks = new SessionHookRuntime({
  isWorkspaceTrusted: (workingDir) => isTrustedDirectory(trustedDirectories, workingDir),
  executor: {
    async run(request) {
      const rejection = commandRejection(request.command, request.argv)
      if (rejection) throw new Error(rejection)
      const call = { sessionId: 'desktop-session-hooks', toolCallId: request.hookId, executionId: randomUUID() }
      if (request.signal.aborted) return { exitCode: -1 }
      const cancel = () => { commandTasks.cancelCall(call) }
      request.signal.addEventListener('abort', cancel, { once: true })
      try {
        const result = await commandTasks.start({
          ...call, command: request.command, cwd: request.cwd, shellType: shell, timeoutMs: request.timeoutMs,
          argv: request.argv, stdin: request.stdin,
          runInBackground: false, allowBackground: false,
        })
        if (result.kind !== 'finished') throw new Error('desktop-hook-unexpected-background-task')
        if (result.timedOut) throw new Error('desktop-hook-command-timeout')
        return {
          exitCode: result.exitCode,
          stdout: result.stdout.slice(0, HOOK_GATE_MAX_STDOUT_BYTES + 1),
          stderr: result.stderr.slice(0, HOOK_GATE_MAX_REASON_LENGTH + 1),
        }
      } finally {
        request.signal.removeEventListener('abort', cancel)
      }
    },
  },
})

export function configureDesktopSessionHookCommandPolicy(check: (command: string, argv?: string[]) => string | null): void {
  commandRejection = check
}

export function parseDesktopSessionHooksSnapshot(raw: unknown): DesktopSessionHooksSnapshot {
  const input = raw as Partial<DesktopSessionHooksSnapshot> | null
  if (!input || !Array.isArray(input.hooks) || !Array.isArray(input.trustedDirectories) ||
      input.hooks.length > maximumHooks || input.trustedDirectories.length > maximumTrustedDirectories ||
      input.trustedDirectories.some((dir) => !isTrustableDirectory(dir) || dir.length > 4_096)) {
    throw new Error('desktop-hooks-invalid-snapshot')
  }
  const hooks = input.hooks.map((item) => parseSessionHookDefinition(item))
  if (new Set(hooks.map(({ id }) => id)).size !== hooks.length) throw new Error('desktop-hooks-duplicate-id')
  return { hooks, trustedDirectories: [...input.trustedDirectories] }
}

export function applyDesktopSessionHooksSnapshot(snapshot: DesktopSessionHooksSnapshot): void {
  trustedDirectories = snapshot.trustedDirectories
  desktopSessionHooks.cancelUntrusted()
  desktopSessionHooks.replaceSnapshot(snapshot.hooks)
}

export function restoreDesktopSessionHooksSnapshot(raw: unknown): void {
  const snapshot = parseDesktopSessionHooksSnapshot(raw)
  // 插件钩子要等渲染端完成本次插件注册，再随实时快照恢复。
  applyDesktopSessionHooksSnapshot({ ...snapshot, hooks: snapshot.hooks.filter((hook) => !hook.pluginId) })
}

export async function syncDesktopSessionHooksSnapshot(
  raw: unknown,
  persistSnapshot: (serialized: string | null) => Promise<void>,
): Promise<void> {
  let snapshot: DesktopSessionHooksSnapshot
  let serialized: string
  try {
    snapshot = parseDesktopSessionHooksSnapshot(raw)
    serialized = JSON.stringify(snapshot)
    if (serialized.length > 512 * 1024) throw new Error('desktop-hooks-snapshot-too-large')
  } catch (error) {
    applyDesktopSessionHooksSnapshot({ hooks: [], trustedDirectories: [] })
    await persistSnapshot(null)
    throw error
  }
  applyDesktopSessionHooksSnapshot(snapshot)
  await persistSnapshot(serialized)
}

export async function emitDesktopSessionHook(
  event: SessionHookEvent,
  context: SessionHookContext,
  signal?: AbortSignal,
): Promise<SessionHookAuditRecord[]> {
  if (!context.sessionId || !context.workingDir || signal?.aborted) return []
  try {
    return await desktopSessionHooks.emit(event, context, shell, signal)
  } catch {
    return []
  }
}

export async function emitDesktopSessionHookBeforeTool(
  context: SessionHookContext,
  signal?: AbortSignal,
): Promise<SessionHookGateResult> {
  if (!context.sessionId || !context.workingDir || signal?.aborted) {
    return { blocked: false, cancelled: signal?.aborted === true, records: [] }
  }
  try {
    return await desktopSessionHooks.emitBeforeTool(context, shell, signal)
  } catch {
    return { blocked: false, cancelled: signal?.aborted === true, records: [] }
  }
}
