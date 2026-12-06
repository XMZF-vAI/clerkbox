/**
 * 会话钩子的发射入口。
 *
 * 发射必须是**旁路**：钩子失败、超时、缺同意或工作区未受信，都不能影响主流程，
 * 也不能给用户的消息带来任何延迟。所以这里统一做「有钩子才发射 + 永不抛错」。
 *
 * 没有工作目录的会话不发射：工作区受信是按目录判定的，没有目录就没有可受信的锚点。
 */
import { emitBeforeTool as emitSessionHookBeforeTool, sessionHookRuntime, defaultHookShell } from './session-hook-host'
import type { SessionHookRuntime, HookShellType } from './session-hooks'
import type { SessionHookContext, SessionHookEvent } from '../types/session-hooks'

const localHookSessions = new Map<string, string>()

export function runSessionHook(event: SessionHookEvent, context: SessionHookContext, signal?: AbortSignal) {
  if (!context.sessionId || !context.workingDir || signal?.aborted) return Promise.resolve([])
  return sessionHookRuntime.emit(event, context, safeShell(), signal)
}

export function runSessionHookBeforeTool(context: SessionHookContext, signal?: AbortSignal) {
  if (!context.sessionId || !context.workingDir || signal?.aborted) {
    return Promise.resolve({ blocked: false, cancelled: signal?.aborted === true, records: [] })
  }
  return emitSessionHookBeforeTool(context, signal)
}

export function startRendererHookSession(context: SessionHookContext, signal: AbortSignal) {
  if (!context.workingDir || signal.aborted || localHookSessions.has(context.sessionId)) return Promise.resolve([])
  localHookSessions.set(context.sessionId, context.workingDir)
  return runSessionHook('session.start', context, signal)
}

export function endRendererHookSession(sessionId: string) {
  const workingDir = localHookSessions.get(sessionId)
  localHookSessions.delete(sessionId)
  if (workingDir) void runSessionHook('session.end', { sessionId, workingDir }).catch(() => undefined)
}

/** 宿主平台不可用（测试环境）时退回 sh，绝不因此让发射抛错 */
function safeShell(): HookShellType {
  try {
    return defaultHookShell()
  } catch {
    return 'sh'
  }
}

/** 没有任何钩子订阅该事件时直接返回，避免每次发消息都构造一次 Promise */
function hasSubscriber(runtime: SessionHookRuntime, event: SessionHookEvent): boolean {
  return runtime.list().some((hook) => hook.event === event)
}

/**
 * 触发一个具名事件。返回是否真的发射了（仅用于测试与诊断）。
 *
 * runtime 参数只为可测性存在：生产路径一律用宿主单例。
 */
export function emitSessionHook(
  event: SessionHookEvent,
  context: SessionHookContext,
  runtime: SessionHookRuntime = sessionHookRuntime,
): boolean {
  if (!context.sessionId || !context.workingDir) return false
  if (!hasSubscriber(runtime, event)) return false
  try {
    void runtime.emit(event, context, safeShell()).catch(() => undefined)
    return true
  } catch {
    // 钩子发射本身出错也不许冒到主流程
    return false
  }
}
