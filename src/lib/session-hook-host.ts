/**
 * 会话钩子的宿主执行器。
 *
 * 钩子只走已批准的宿主命令入口（startCommandTask）：与 Agent 的 execute_command
 * 同一条通道、同一个主进程危险命令闸门、同一个「仅受信任桌面窗口可调用」判定。
 * 钩子不新增任何工具能力，也不会经过远控授权面。
 */
import { ipc } from './ipc-client'
import { usePluginStore } from '../stores/plugin-store'
import { useWorkspaceTrustStore } from '../stores/workspace-trust-store'
import type { SessionHookDefinition } from '../types/session-hooks'
import { HOOK_GATE_MAX_REASON_LENGTH, HOOK_GATE_MAX_STDOUT_BYTES, SessionHookRuntime, type HookExecutor, type HookExecutionRequest } from './session-hooks'
import type { HookShellType } from './session-hooks'

let executionSequence = 0
let pluginHooksRestored = false
const registeredPluginHooks = new Map<string, { pluginId: string; version: string }>()

export function beginPluginHookRestore(): boolean {
  const wasRestored = pluginHooksRestored
  pluginHooksRestored = false
  registeredPluginHooks.clear()
  return wasRestored
}

export function registerPluginHookAvailability(id: string, pluginId: string, version: string): void {
  registeredPluginHooks.set(id, { pluginId, version })
}

export function unregisterPluginHookAvailability(id: string, pluginId: string): void {
  if (registeredPluginHooks.get(id)?.pluginId === pluginId) registeredPluginHooks.delete(id)
}

export function finishPluginHookRestore(restoredPluginIds: ReadonlySet<string>): void {
  for (const [id, registration] of registeredPluginHooks) {
    if (!restoredPluginIds.has(registration.pluginId)) registeredPluginHooks.delete(id)
  }
  pluginHooksRestored = true
}

function isHookAvailable(hook: SessionHookDefinition): boolean {
  if (!hook.pluginId) return true
  const registration = registeredPluginHooks.get(hook.id)
  // 已注册的钩子还需等待整个包提交为当前启用版本。
  return pluginHooksRestored && registration?.pluginId === hook.pluginId &&
    usePluginStore.getState().installed.some((plugin) =>
      plugin.id === registration.pluginId && plugin.enabled && plugin.version === registration.version)
}

function nextExecutionId(hookId: string): string {
  executionSequence += 1
  return `hook-${hookId}-${executionSequence}-${Date.now().toString(36)}`
}

/** 与 tool-registry 的 execute_command 同一套默认 shell 判定 */
export function defaultHookShell(): HookShellType {
  return ipc.platform() === 'win32' ? 'cmd' : 'sh'
}

export const commandTaskHookExecutor: HookExecutor = {
  async run(request: HookExecutionRequest): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
    const call = {
      sessionId: `hook-${request.hookId}`.slice(0, 256),
      toolCallId: `hook-${request.hookId}`.slice(0, 256),
      executionId: nextExecutionId(request.hookId).slice(0, 256),
    }
    if (request.signal.aborted) return { exitCode: -1 }
    const onAbort = () => { void ipc.cancelCommandTaskCall(call).catch(() => undefined) }
    request.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await ipc.startCommandTask({
        ...call,
        command: request.command,
        argv: request.argv,
        stdin: request.stdin,
        cwd: request.cwd,
        shellType: defaultHookShell(),
        timeoutMs: request.timeoutMs,
        // 钩子不许转后台：超时或被取消必须当场结束，不能留下游离进程
        runInBackground: false,
        allowBackground: false,
      })
      if (result.kind === 'finished') return {
        exitCode: result.exitCode,
        stdout: result.stdout.slice(0, HOOK_GATE_MAX_STDOUT_BYTES + 1),
        stderr: result.stderr.slice(0, HOOK_GATE_MAX_REASON_LENGTH + 1),
      }
      return { exitCode: -1 }
    } finally {
      request.signal.removeEventListener('abort', onAbort)
    }
  },
}

export const sessionHookRuntime = new SessionHookRuntime({
  executor: commandTaskHookExecutor,
  isWorkspaceTrusted: (workingDir) => useWorkspaceTrustStore.getState().isTrusted(workingDir),
  isHookAvailable,
})

export async function emitBeforeTool(context: Parameters<SessionHookRuntime['emitBeforeTool']>[0], signal?: AbortSignal) {
  if (!context.sessionId || !context.workingDir || signal?.aborted) {
    return { blocked: false, cancelled: signal?.aborted === true, records: [] }
  }
  try {
    return await sessionHookRuntime.emitBeforeTool(context, defaultHookShell(), signal)
  } catch {
    return { blocked: false, cancelled: signal?.aborted === true, records: [] }
  }
}
