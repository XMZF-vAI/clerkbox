export type CommandTaskStatus = 'running' | 'background' | 'succeeded' | 'failed' | 'stopped' | 'timed_out'

export interface CommandTaskSnapshot {
  id: string
  sessionId: string
  toolCallId: string
  command: string
  status: CommandTaskStatus
  wasBackground: boolean
  output: string
  outputTruncated?: boolean
  startedAt: number
  endedAt?: number
  exitCode?: number
  revision: number
}

export interface CommandTaskCall {
  sessionId: string
  toolCallId: string
  executionId: string
}

export interface CommandTaskRequest extends CommandTaskCall {
  subAgentId?: string
  command: string
  /** Optional direct executable arguments. When present, the command runs without a shell and only locally. */
  argv?: string[]
  /** Optional UTF-8 text written to the child's stdin, then closed. */
  stdin?: string
  cwd?: string
  /**
   * 工作区目标 id（缺省 = 本机）。任务在哪里运行由它决定，与「谁操控宿主」的设备配对无关。
   * 远端目标不可用时任务显式失败，绝不在本机重试。
   */
  targetId?: string
  shellType: string
  timeoutMs: number
  runInBackground: boolean
  allowBackground: boolean
}

export type CommandTaskStartResult =
  | { kind: 'background'; taskId: string; reason: 'requested' | 'timeout' }
  | {
    kind: 'finished'
    stdout: string
    stderr: string
    exitCode: number
    encodingFallback?: boolean
    timedOut?: boolean
    stopped?: boolean
    outputTruncated?: boolean
  }
