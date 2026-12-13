import { spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import type {
  CommandTaskCall,
  CommandTaskRequest,
  CommandTaskSnapshot,
  CommandTaskStartResult,
  CommandTaskStatus,
} from '../src/types/command-task'
import { decodeCommandOutput } from './workspace-shell'
import { requireWorkspaceBackend } from './workspace-backends'
import { WorkspaceTargetError, decodeStrictUtf8 } from '../src/agent-core/workspace-target'

// 既有调用方（main.ts / tests）从本模块取这两个纯函数；实现已移到 workspace-shell.ts，
// 以便工作区后端复用同一套 shell 规则而不产生循环依赖。
export { decodeCommandOutput, resolveCommandShell } from './workspace-shell'

const MAX_PREVIEW_BYTES = 32 * 1024
const MAX_FOREGROUND_STREAM_BYTES = 10 * 1024 * 1024
const MAX_FINISHED_TASKS = 128
const MAX_EARLY_CANCELLATIONS = 256
const EARLY_CANCELLATION_TTL_MS = 60_000
const PREVIEW_INTERVAL_MS = 150
const PROCESS_CLEANUP_MS = 2_000
const WINDOWS_TREE_CLEANUP_MS = 15_000
const MAX_DIRECT_ARGV_LENGTH = 128
const MAX_DIRECT_ARG_LENGTH = 8_192
const MAX_EXECUTABLE_LENGTH = 4_096
const MAX_STDIN_BYTES = 64 * 1024

export function commandTaskInputError({ command, argv, stdin }: CommandTaskRequest): string | null {
  if (stdin !== undefined && (typeof stdin !== 'string' || Buffer.byteLength(stdin, 'utf8') > MAX_STDIN_BYTES)) {
    return 'Invalid command stdin'
  }
  if (argv !== undefined && (!Array.isArray(argv) || argv.length > MAX_DIRECT_ARGV_LENGTH ||
    Array.from(argv).some((argument) => typeof argument !== 'string' || argument.length > MAX_DIRECT_ARG_LENGTH || argument.includes('\0')) ||
    typeof command !== 'string' || command.length === 0 || command.length > MAX_EXECUTABLE_LENGTH || command.includes('\0'))) {
    return 'Invalid direct process arguments'
  }
  return null
}

type StopStatus = 'stopped' | 'timed_out' | 'failed'
type OutputStream = 'stdout' | 'stderr'
type TaskListener = (snapshot: CommandTaskSnapshot) => void

/** 本机保留 GBK 兜底；远端目标严格 UTF-8，非法字节整条任务显式失败而不是吐乱码。 */
function decodeTaskOutput(buffer: Buffer, remote: boolean): { text: string; fallbackUsed: boolean } {
  if (!remote) return decodeCommandOutput(buffer)
  try {
    return { text: decodeStrictUtf8(buffer), fallbackUsed: false }
  } catch {
    return { text: buffer.toString('utf8'), fallbackUsed: false }
  }
}

interface OutputBuffer {
  chunks: Buffer[]
  bytes: number
}

interface CommandTask {
  snapshot: CommandTaskSnapshot
  callKey: string
  subAgentId?: string
  child: ChildProcess
  resolveStart: (result: CommandTaskStartResult) => void
  completionWaiters: Array<(snapshot?: CommandTaskSnapshot) => void>
  stdout: OutputBuffer
  stderr: OutputBuffer
  preview: Buffer
  deadline?: NodeJS.Timeout
  publishTimer?: NodeJS.Timeout
  finishTimer?: NodeJS.Timeout
  stopStatus?: StopStatus
  stopping?: Promise<boolean>
  error?: string
  exited: boolean
  /** 远端目标的输出恒按严格 UTF-8 解码（GBK 兜底会把 Linux 上的中文读成乱码）。 */
  remote: boolean
}

function canMoveToBackground(command: string): boolean {
  return !/^\s*(?:sleep|start-sleep|timeout|wait|pause)(?:\.exe)?(?:[\s;&|]|$)/i.test(command)
}

function commandCallKey({ sessionId, toolCallId, executionId }: CommandTaskCall): string {
  return JSON.stringify([sessionId, toolCallId, executionId])
}

function killCommandTree(child: ChildProcess): Promise<boolean> {
  const pid = child.pid
  if (!pid) return Promise.resolve(true)

  const killShell = () => {
    if (child.exitCode !== null || child.signalCode !== null) return true
    try { return child.kill('SIGKILL') } catch { return false }
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL')
      return Promise.resolve(true)
    } catch {
      return Promise.resolve(killShell())
    }
  }

  return new Promise((resolve) => {
    const killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    const deadline = setTimeout(() => {
      killer.kill()
      killShell()
      resolve(false)
    }, WINDOWS_TREE_CLEANUP_MS)
    killer.once('error', () => {
      clearTimeout(deadline)
      killShell()
      resolve(false)
    })
    killer.once('close', (code) => {
      clearTimeout(deadline)
      if (code !== 0) killShell()
      resolve(code === 0)
    })
  })
}

export class CommandTasks {
  private readonly active = new Map<string, CommandTask>()
  private readonly finished = new Map<string, CommandTaskSnapshot>()
  private readonly earlyCancellations = new Map<string, number>()
  private readonly deletedSessions = new Set<string>()
  private readonly listeners = new Set<TaskListener>()
  private readonly processCleanup = new Set<Promise<boolean>>()
  private closed = false

  subscribe(listener: TaskListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  start(request: CommandTaskRequest): Promise<CommandTaskStartResult> {
    if (this.closed) return Promise.resolve({ kind: 'finished', stdout: '', stderr: 'Application is closing', exitCode: -1 })
    if (this.deletedSessions.has(request.sessionId)) {
      return Promise.resolve({ kind: 'finished', stdout: '', stderr: 'Conversation was deleted', exitCode: -1, stopped: true })
    }
    const callKey = commandCallKey(request)
    const cancelledUntil = this.earlyCancellations.get(callKey)
    if (cancelledUntil !== undefined) {
      this.earlyCancellations.delete(callKey)
      if (cancelledUntil >= Date.now()) {
        return Promise.resolve({ kind: 'finished', stdout: '', stderr: '', exitCode: -1, stopped: true })
      }
    }
    const { sessionId, toolCallId, command, argv, cwd, subAgentId, runInBackground } = request
    const allowBackground = request.allowBackground && !subAgentId
    const timeoutMs = Math.min(Math.max(request.timeoutMs || 120_000, 1_000), 600_000)
    const inputError = commandTaskInputError(request)
    if (inputError) return Promise.resolve({ kind: 'finished', stdout: '', stderr: inputError, exitCode: -1 })

    let spawnSpec: { file: string; args: string[]; cwd?: string } | null
    if (argv !== undefined) {
      if (request.targetId !== undefined && request.targetId !== 'local') {
        return Promise.resolve({ kind: 'finished', stdout: '', stderr: 'Direct process execution is local-only', exitCode: -1 })
      }
      spawnSpec = { file: command, args: argv, cwd }
    } else {
      // 远端目标须通过授权、连接与能力检查。失败时直接返回对应错误。
      try {
        const backend = requireWorkspaceBackend(request.targetId, 'shell.exec')
        spawnSpec = backend.shell.spawnCommand(command, cwd ?? '', request.shellType)
      } catch (error) {
        const code = error instanceof WorkspaceTargetError ? error.code : 'workspace-target-invalid'
        return Promise.resolve({ kind: 'finished', stdout: '', stderr: `[ClerkBox] ${code}`, exitCode: -1 })
      }
    }
    if (!spawnSpec) return Promise.resolve({ kind: 'finished', stdout: '', stderr: 'Unsupported shell type', exitCode: -1 })
    const spec = spawnSpec
    const remote = request.targetId !== undefined && request.targetId !== 'local'

    return new Promise((resolveStart) => {
      const child = spawn(spec.file, spec.args, {
        cwd: spec.cwd,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        windowsHide: true,
        detached: !remote && process.platform !== 'win32',
        stdio: [request.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
      const task: CommandTask = {
        snapshot: {
          id: randomUUID(), sessionId, toolCallId, command,
          status: 'running', wasBackground: false, output: '', startedAt: Date.now(), revision: 0,
        },
        callKey,
        subAgentId,
        child,
        resolveStart,
        completionWaiters: [],
        stdout: { chunks: [], bytes: 0 },
        stderr: { chunks: [], bytes: 0 },
        preview: Buffer.alloc(0),
        exited: false,
        remote,
      }
      this.active.set(task.snapshot.id, task)
      child.once('spawn', () => {
        if (request.stdin !== undefined && child.stdin) {
          child.stdin.on('error', () => undefined)
          if (task.stopStatus || task.exited) child.stdin.end()
          else child.stdin.end(request.stdin, 'utf8')
        }
        if (allowBackground && runInBackground) this.moveToBackground(task, 'requested')
      })
      child.stdout?.on('data', (chunk: Buffer) => this.append(task, 'stdout', chunk))
      child.stderr?.on('data', (chunk: Buffer) => this.append(task, 'stderr', chunk))
      child.once('error', (error) => {
        task.error = error.message
        this.finish(task, null)
      })
      child.once('exit', (code) => {
        task.exited = true
        clearTimeout(task.deadline)
        // 子进程可以继承 shell 的输出管道。退出事件后短暂等待末尾输出，避免管道被继承时一直等待。
        task.finishTimer ??= setTimeout(() => this.finish(task, code), PROCESS_CLEANUP_MS)
      })
      child.once('close', (code) => this.finish(task, code))
      task.deadline = setTimeout(() => {
        if (task.exited || task.stopStatus) return
        if (allowBackground && canMoveToBackground(command)) {
          this.moveToBackground(task, 'timeout')
        } else {
          this.stop(task, 'timed_out')
        }
      }, timeoutMs)
      this.publish(task)
    })
  }

  list(sessionId: string): CommandTaskSnapshot[] {
    return [
      ...this.finished.values(),
      ...Array.from(this.active.values(), ({ snapshot }) => snapshot),
    ].filter((task) => task.sessionId === sessionId)
  }

  waitForTask(sessionId: string, id: string): Promise<CommandTaskSnapshot | undefined> {
    const snapshot = this.finished.get(id)
    if (snapshot?.sessionId === sessionId) return Promise.resolve(snapshot)
    const task = this.active.get(id)
    if (!task || task.snapshot.sessionId !== sessionId) return Promise.resolve(undefined)
    return new Promise((resolve) => { task.completionWaiters.push(resolve) })
  }

  stopTask(sessionId: string, id: string): boolean {
    const task = this.active.get(id)
    return task?.snapshot.sessionId === sessionId ? this.stop(task, 'stopped') : false
  }

  cancelCall(call: CommandTaskCall): boolean {
    const key = commandCallKey(call)
    for (const task of this.active.values()) {
      if (task.callKey === key) return this.stop(task, 'stopped')
    }
    // A cancellation can arrive before its separate start invocation. Scope it to one execution.
    this.earlyCancellations.set(key, Date.now() + EARLY_CANCELLATION_TTL_MS)
    if (this.earlyCancellations.size > MAX_EARLY_CANCELLATIONS) {
      const oldest = this.earlyCancellations.keys().next()
      if (!oldest.done) this.earlyCancellations.delete(oldest.value)
    }
    return false
  }

  cancelSession(sessionId: string): number {
    let killed = 0
    for (const task of this.active.values()) {
      if (task.snapshot.sessionId !== sessionId || task.snapshot.wasBackground || task.subAgentId) continue
      if (this.stop(task, 'stopped')) killed++
    }
    return killed
  }

  deleteSession(sessionId: string): void {
    this.deletedSessions.add(sessionId)
    for (const task of this.active.values()) {
      if (task.snapshot.sessionId !== sessionId) continue
      this.stop(task, 'stopped')
      this.finish(task, null, false)
    }
    for (const [id, snapshot] of this.finished) {
      if (snapshot.sessionId === sessionId) this.finished.delete(id)
    }
  }

  async dispose(): Promise<void> {
    this.closed = true
    for (const task of this.active.values()) {
      this.stop(task, 'stopped')
      this.finish(task, null, false)
    }
    await Promise.allSettled(this.processCleanup)
  }

  private publish(task: CommandTask): void {
    clearTimeout(task.publishTimer)
    task.publishTimer = undefined
    const { text } = decodeTaskOutput(task.preview, task.remote)
    const error = task.error ? `[ClerkBox] ${task.error}` : ''
    task.snapshot = {
      ...task.snapshot,
      output: text && error ? `${text}\n${error}` : text || error,
      revision: task.snapshot.revision + 1,
    }
    for (const listener of this.listeners) {
      try { listener(task.snapshot) } catch (error) {
        console.warn('[command-tasks] Snapshot delivery failed', error)
      }
    }
  }

  private append(task: CommandTask, stream: OutputStream, chunk: Buffer): void {
    if (!this.active.has(task.snapshot.id)) return
    const overflow = task.preview.length + chunk.length - MAX_PREVIEW_BYTES
    if (overflow > 0) task.snapshot = { ...task.snapshot, outputTruncated: true }
    task.preview = chunk.length >= MAX_PREVIEW_BYTES
      ? Buffer.from(chunk.subarray(-MAX_PREVIEW_BYTES))
      : Buffer.concat([task.preview.subarray(Math.max(0, overflow)), chunk])
    if (!task.snapshot.wasBackground) {
      const output = task[stream]
      if (output.bytes + chunk.length > MAX_FOREGROUND_STREAM_BYTES) {
        task.error = 'Command output exceeded 10 MB'
        this.stop(task, 'failed')
      } else {
        output.chunks.push(chunk)
        output.bytes += chunk.length
      }
    }
    task.publishTimer ??= setTimeout(() => this.publish(task), PREVIEW_INTERVAL_MS)
  }

  private moveToBackground(task: CommandTask, reason: 'requested' | 'timeout'): void {
    if (task.stopStatus || task.exited || task.snapshot.wasBackground || !this.active.has(task.snapshot.id)) return
    clearTimeout(task.deadline)
    task.snapshot = { ...task.snapshot, status: 'background', wasBackground: true }
    task.stdout.chunks = []
    task.stderr.chunks = []
    task.resolveStart({ kind: 'background', taskId: task.snapshot.id, reason })
    this.publish(task)
  }

  private stop(task: CommandTask, status: StopStatus): boolean {
    if (task.stopStatus || task.exited) return false
    task.stopStatus = status
    clearTimeout(task.deadline)
    const cleanup = killCommandTree(task.child)
    task.stopping = cleanup
    this.processCleanup.add(cleanup)
    void cleanup.then((stopped) => {
      this.processCleanup.delete(cleanup)
      task.stopping = undefined
      if (!stopped) {
        task.stopStatus = 'failed'
        task.error = 'Could not confirm command process tree stopped'
      }
      if (task.exited || !stopped) this.finish(task, null)
      else task.finishTimer ??= setTimeout(() => {
        if (!task.exited) {
          task.stopStatus = 'failed'
          task.error = 'Command process did not report exit'
        }
        this.finish(task, null)
      }, PROCESS_CLEANUP_MS)
    })
    return true
  }

  private finish(task: CommandTask, code: number | null, retain = true): void {
    if (retain && task.stopping) return
    if (!this.active.delete(task.snapshot.id)) return
    clearTimeout(task.deadline)
    clearTimeout(task.finishTimer)
    clearTimeout(task.publishTimer)
    task.child.stdout?.destroy()
    task.child.stderr?.destroy()

    const exitCode = task.stopStatus || code === null ? -1 : code
    const status: CommandTaskStatus = task.stopStatus ?? (exitCode === 0 ? 'succeeded' : 'failed')
    task.snapshot = { ...task.snapshot, status, exitCode, endedAt: Date.now() }
    if (retain) {
      this.publish(task)
      this.finished.set(task.snapshot.id, task.snapshot)
      while (this.finished.size > MAX_FINISHED_TASKS) {
        const oldest = this.finished.keys().next()
        if (!oldest.done) this.finished.delete(oldest.value)
      }
    }
    for (const resolve of task.completionWaiters) resolve(retain ? task.snapshot : undefined)

    if (!task.snapshot.wasBackground) {
      const stdout = decodeTaskOutput(Buffer.concat(task.stdout.chunks, task.stdout.bytes), task.remote)
      const stderr = decodeTaskOutput(Buffer.concat(task.stderr.chunks, task.stderr.bytes), task.remote)
      task.resolveStart({
        kind: 'finished',
        stdout: stdout.text,
        stderr: task.error ? [stderr.text, task.error].filter(Boolean).join('\n') : stderr.text,
        exitCode,
        encodingFallback: stdout.fallbackUsed || stderr.fallbackUsed,
        timedOut: status === 'timed_out',
        stopped: status === 'stopped',
        outputTruncated: task.error === 'Command output exceeded 10 MB',
      })
    }
  }
}

export const commandTasks = new CommandTasks()
