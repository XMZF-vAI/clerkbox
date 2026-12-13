import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { CommandTasks } from '../electron/command-tasks'
import type { CommandTaskRequest, CommandTaskSnapshot } from '../src/types/command-task'

const isWindows = process.platform === 'win32'
const sessionId = 'session-a'
let execution = 0

function request(command: string, options: Partial<CommandTaskRequest> = {}): CommandTaskRequest {
  return {
    sessionId,
    toolCallId: 'call',
    executionId: `execution-${++execution}`,
    command,
    shellType: isWindows ? 'powershell' : 'sh',
    timeoutMs: 30_000,
    runInBackground: false,
    allowBackground: true,
    ...options,
  }
}

function ticking(seconds: number): string {
  return isWindows
    ? `Write-Output tick-one; Start-Sleep -Milliseconds 400; Write-Output tick-two; Start-Sleep -Seconds ${seconds}`
    : `printf 'tick-one\\n'; sleep 0.4; printf 'tick-two\\n'; sleep ${seconds}`
}

function readStdinCommand(): string {
  if (isWindows) {
    return '[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::Out.Write([Console]::In.ReadToEnd())'
  }
  const script = 'process.stdout.write(require("fs").readFileSync(0, "utf8"))'
  return `'${process.execPath}' -e '${script}'`
}

function running(tasks: CommandTasks, taskId: string): CommandTaskSnapshot | undefined {
  return tasks.list(sessionId).find((task) => task.id === taskId)
}

describe('command task lifecycle', () => {
  it('keeps a child command through turn cancellation and stops only that execution', async () => {
    const tasks = new CommandTasks()
    const child = request(ticking(20), { subAgentId: 'agent-1', stdin: 'input for the child process' })
    const parent = request(ticking(20))
    try {
      const childDone = tasks.start(child)
      const parentDone = tasks.start(parent)
      expect(tasks.list(sessionId)).toHaveLength(2)
      expect(tasks.cancelSession(sessionId)).toBe(1)
      expect(await parentDone).toMatchObject({ stopped: true })
      expect(tasks.list(sessionId).filter((task) => task.status === 'running')).toHaveLength(1)
      expect(tasks.cancelCall(child)).toBe(true)
      expect(await childDone).toMatchObject({ stopped: true })
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  it('honors cancellation that arrives before the matching start', async () => {
    const tasks = new CommandTasks()
    const child = request(ticking(20), { subAgentId: 'agent-1' })
    try {
      expect(tasks.cancelCall(child)).toBe(false)
      expect(await tasks.start(child)).toMatchObject({ stopped: true })
      expect(tasks.list(sessionId)).toEqual([])
    } finally {
      await tasks.dispose()
    }
  })
  it('streams output while a foreground command is still waiting', async () => {
    const tasks = new CommandTasks()
    const published: CommandTaskSnapshot[] = []
    tasks.subscribe((snapshot) => published.push(snapshot))
    try {
      const result = await tasks.start(request(ticking(1)))
      expect(result).toMatchObject({ kind: 'finished', exitCode: 0, stdout: expect.stringContaining('tick-two') })
      expect(published.some((task) => task.status === 'running' && task.output.includes('tick-one'))).toBe(true)
      expect(tasks.list(sessionId).at(-1)).toMatchObject({ status: 'succeeded', wasBackground: false })
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  it('writes optional UTF-8 stdin and preserves the existing empty stdin behavior by default', async () => {
    const tasks = new CommandTasks()
    const input = JSON.stringify({ prompt: '检查中文与换行\\nnext' })
    try {
      await expect(tasks.start(request(readStdinCommand(), { stdin: input })))
        .resolves.toMatchObject({ kind: 'finished', exitCode: 0, stdout: input })
      await expect(tasks.start(request(readStdinCommand())))
        .resolves.toMatchObject({ kind: 'finished', exitCode: 0, stdout: '' })
    } finally {
      await tasks.dispose()
    }
  }, 65_000)

  it('runs direct argv without interpreting shell metacharacters and supports stdin', async () => {
    const tasks = new CommandTasks()
    const input = JSON.stringify({ message: '直接 argv 输入' })
    const payload = isWindows ? '; Write-Output SHELL_INJECTION' : '; printf SHELL_INJECTION'
    const script = 'const fs = require("fs"); process.stdout.write(JSON.stringify({args: process.argv.slice(1), input: fs.readFileSync(0, "utf8")}))'
    try {
      const result = await tasks.start(request(process.execPath, {
        argv: ['-e', script, payload],
        stdin: input,
      }))
      expect(result).toMatchObject({ kind: 'finished', exitCode: 0 })
      if (result.kind !== 'finished') throw new Error('Expected a finished direct process')
      expect(JSON.parse(result.stdout)).toEqual({ args: [payload], input })
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  it('rejects invalid direct argv and local-only target escapes', async () => {
    const tasks = new CommandTasks()
    try {
      await expect(tasks.start(request(process.execPath, { argv: ['bad\0argument'] })))
        .resolves.toMatchObject({ kind: 'finished', exitCode: -1, stderr: 'Invalid direct process arguments' })
      await expect(tasks.start(request(process.execPath, { argv: [], targetId: 'remote-host' })))
        .resolves.toMatchObject({ kind: 'finished', exitCode: -1, stderr: 'Direct process execution is local-only' })
    } finally {
      await tasks.dispose()
    }
  })

  it('rejects malformed and oversized stdin before starting a child', async () => {
    const tasks = new CommandTasks()
    try {
      for (const stdin of [42 as unknown as string, '钩'.repeat(22_000)]) {
        await expect(tasks.start(request(process.execPath, { argv: [], stdin })))
          .resolves.toMatchObject({ kind: 'finished', exitCode: -1, stderr: 'Invalid command stdin' })
      }
      expect(tasks.list(sessionId)).toEqual([])
    } finally {
      await tasks.dispose()
    }
  })

  it('times out a long-running direct process', async () => {
    const tasks = new CommandTasks()
    try {
      await expect(tasks.start(request(process.execPath, {
        argv: ['-e', 'setInterval(() => {}, 1000)'],
        timeoutMs: 1_000,
        allowBackground: false,
      }))).resolves.toMatchObject({ kind: 'finished', timedOut: true, exitCode: -1 })
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  it('cancels a running direct process by its command identity', async () => {
    const tasks = new CommandTasks()
    const child = request(process.execPath, {
      argv: ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
      subAgentId: 'direct-process',
    })
    try {
      const completion = tasks.start(child)
      const snapshot = await vi.waitFor(() => {
        const runningTask = tasks.list(sessionId).find((task) => task.status === 'running')
        expect(runningTask?.output).toContain('ready')
        return runningTask
      }, { timeout: 5_000 })
      expect(tasks.cancelCall(child)).toBe(true)
      expect(await completion).toMatchObject({ kind: 'finished', stopped: true })
      expect(tasks.list(sessionId).find((task) => task.id === snapshot?.id)?.status).toBe('stopped')
    } finally {
      await tasks.dispose()
    }
  }, 10_000)

  it('keeps a background command running after the turn is cancelled and stops it by task ID', async () => {
    const tasks = new CommandTasks()
    try {
      const result = await tasks.start(request(ticking(20), { runInBackground: true }))
      expect(result.kind).toBe('background')
      if (result.kind !== 'background') throw new Error('Expected a background task')
      await vi.waitFor(() => expect(running(tasks, result.taskId)?.output).toContain('tick-two'), { timeout: 30_000 })
      expect(tasks.cancelSession(sessionId)).toBe(0)
      expect(tasks.stopTask('session-b', result.taskId)).toBe(false)
      expect(tasks.stopTask(sessionId, result.taskId)).toBe(true)
      expect(tasks.stopTask(sessionId, result.taskId)).toBe(false)
      expect(await tasks.waitForTask(sessionId, result.taskId)).toMatchObject({ status: 'stopped', wasBackground: true })
    } finally {
      await tasks.dispose()
    }
  }, 55_000)

  it('promotes a command after the foreground budget and retains its final output', async () => {
    const tasks = new CommandTasks()
    const command = isWindows
      ? 'Write-Output before; Start-Sleep -Seconds 2; Write-Output finished'
      : 'echo before; sleep 2; echo finished'
    try {
      const result = await tasks.start(request(command, { timeoutMs: 1_000, stdin: 'input ignored by the waiting command' }))
      expect(result).toMatchObject({ kind: 'background', reason: 'timeout' })
      if (result.kind !== 'background') throw new Error('Expected a background task')
      expect(await tasks.waitForTask('session-b', result.taskId)).toBeUndefined()
      const expected = {
        status: 'succeeded', wasBackground: true, output: expect.stringContaining('finished'),
      }
      expect(await tasks.waitForTask(sessionId, result.taskId)).toMatchObject(expected)
      expect(await tasks.waitForTask(sessionId, result.taskId)).toMatchObject(expected)
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  it.skipIf(!isWindows)('stops the subprocess started by a Windows background shell', async () => {
    const tasks = new CommandTasks()
    const script = 'console.log(process.pid); setInterval(function(){},1000)'
    const command = `& "${process.execPath}" -e '${script}'`
    try {
      const result = await tasks.start(request(command, { runInBackground: true }))
      expect(result.kind).toBe('background')
      if (result.kind !== 'background') throw new Error('Expected a background task')
      let pid = 0
      await vi.waitFor(() => {
        pid = Number(running(tasks, result.taskId)?.output.trim())
        expect(pid).toBeGreaterThan(0)
      }, { timeout: 30_000 })
      expect(process.kill(pid, 0)).toBe(true)
      expect(tasks.stopTask(sessionId, result.taskId)).toBe(true)
      expect(await tasks.waitForTask(sessionId, result.taskId)).toMatchObject({ status: 'stopped' })
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await tasks.dispose()
    }
  }, 55_000)

  it('times out a wait-only command and removes session data on deletion', async () => {
    const tasks = new CommandTasks()
    try {
      const command = isWindows ? 'Start-Sleep -Seconds 10' : 'sleep 10'
      const result = await tasks.start(request(command, { timeoutMs: 1_000 }))
      expect(result).toMatchObject({ kind: 'finished', timedOut: true })
      const background = await tasks.start(request(ticking(20), { runInBackground: true }))
      if (background.kind !== 'background') throw new Error('Expected a background task')
      const completion = tasks.waitForTask(sessionId, background.taskId)
      tasks.deleteSession(sessionId)
      expect(await completion).toBeUndefined()
      expect(await tasks.start(request(ticking(20), { runInBackground: true }))).toMatchObject({ kind: 'finished', stopped: true })
      await delay(200)
      expect(tasks.list(sessionId)).toEqual([])
    } finally {
      await tasks.dispose()
    }
  }, 20_000)
})
