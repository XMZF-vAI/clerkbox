/**
 * 工作区后端抽象（第一阶段）：文件、shell、终端、Git 四条执行面全部绑定同一个目标。
 *
 * 约定：
 * - 后端只做执行，判定（授权、能力、路径翻译、状态）一律先过 workspace-target.ts；
 * - 路径入参已经是**目标命名空间**下的绝对路径（由 resolveTargetPath 解析过）；
 * - 远端后端失败时抛 WorkspaceTargetError，绝不回落本机。
 */
import type { WorkspaceCapability, WorkspaceLinkState, WorkspaceTarget } from '../types/workspace-target'
import { WorkspaceTargetError, assertExecutable, targetCapabilities } from './workspace-target'

export interface WorkspaceRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface WorkspaceFileBackend {
  readText(path: string): Promise<string>
  writeText(path: string, content: string): Promise<void>
  exists(path: string): Promise<boolean>
  list(dir: string): Promise<string[]>
}

export interface WorkspaceShellBackend {
  /**
   * command 是要交给**目标环境** shell 解释的字符串；进程本身用 argv 数组拉起。
   * 返回 null 表示该 shellType 在目标上不可用。
   */
  spawnCommand(command: string, cwd: string, shellType?: string): { file: string; args: string[]; cwd?: string } | null
  run(command: string, opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<WorkspaceRunResult>
}

export interface WorkspaceTerminalBackend {
  spawn(opts: { id: string; cwd: string; cols: number; rows: number }): WorkspaceTerminalHandle
}

export interface WorkspaceTerminalHandle {
  onData(listener: (data: string) => void): void
  onExit(listener: (exitCode: number) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

export interface WorkspaceGitBackend {
  run(args: string[], opts: { cwd: string; timeoutMs: number; maxBuffer?: number }): Promise<{ code: number; stdout: string; stderr: string }>
}

export interface WorkspaceBackend {
  target: WorkspaceTarget
  capabilities: Record<WorkspaceCapability, boolean>
  files: WorkspaceFileBackend
  shell: WorkspaceShellBackend
  terminal: WorkspaceTerminalBackend
  git: WorkspaceGitBackend
}

/**
 * 能力闸：所有执行面在动手前必须过这里。
 * 不支持的能力抛 workspace-target-capability-unsupported——UI/API 据此如实回报，
 * 而不是让调用方拿到一个「看起来成功其实跑在本机」的结果。
 */
export function guardBackendCapability(
  target: WorkspaceTarget,
  state: WorkspaceLinkState,
  capability: WorkspaceCapability,
): void {
  assertExecutable(target, state, capability)
}

/** 第二阶段能力在远端目标上的统一拒绝面（预览 / 撤回快照 / 受管 worktree）。 */
export function unsupportedCapabilityError(target: WorkspaceTarget, capability: WorkspaceCapability): WorkspaceTargetError {
  return new WorkspaceTargetError(
    'workspace-target-capability-unsupported',
    `${capability} is not supported on ${target.kind} targets`,
  )
}

export function describeBackend(target: WorkspaceTarget): { id: string; kind: string; capabilities: Record<WorkspaceCapability, boolean> } {
  return { id: target.id, kind: target.kind, capabilities: targetCapabilities(target) }
}
