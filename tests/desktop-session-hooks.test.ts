import { afterEach, expect, it, vi } from 'vitest'
import {
  applyDesktopSessionHooksSnapshot,
  configureDesktopSessionHookCommandPolicy,
  desktopSessionHooks,
  emitDesktopSessionHook,
  emitDesktopSessionHookBeforeTool,
  parseDesktopSessionHooksSnapshot,
  restoreDesktopSessionHooksSnapshot,
  syncDesktopSessionHooksSnapshot,
} from '../electron/session-hook-host'
import type { CommandTaskCall, CommandTaskRequest, CommandTaskStartResult } from '../src/types/command-task'

const commandTasks = vi.hoisted(() => ({
  start: vi.fn<(request: CommandTaskRequest) => Promise<CommandTaskStartResult>>(),
  cancelCall: vi.fn<(call: CommandTaskCall) => boolean>(),
}))
vi.mock('../electron/command-tasks', () => ({ commandTasks }))

const workingDir = process.platform === 'win32' ? 'C:\\workspace\\hooks' : '/workspace/hooks'
const hook = { id: 'desktop-check', event: 'session.start', command: 'echo', args: ['ready'], enabled: true, consentedAt: 123 }

afterEach(() => {
  applyDesktopSessionHooksSnapshot({ hooks: [], trustedDirectories: [] })
  configureDesktopSessionHookCommandPolicy(() => 'desktop-hooks-unavailable')
  vi.resetAllMocks()
})

it('rejects ambiguous hook definitions and invalid trusted directories at the desktop snapshot boundary', () => {
  expect(() => parseDesktopSessionHooksSnapshot({ hooks: [hook, hook], trustedDirectories: [workingDir] }))
    .toThrow('desktop-hooks-duplicate-id')
  expect(() => parseDesktopSessionHooksSnapshot({ hooks: [hook], trustedDirectories: ['relative/workspace'] }))
    .toThrow('desktop-hooks-invalid-snapshot')
})

it('restores manual hooks at startup and waits for live registration before applying plugin hooks', async () => {
  const pluginHook = { ...hook, id: 'plugin-test', pluginId: 'test' }
  const snapshot = { hooks: [hook, pluginHook], trustedDirectories: [workingDir] }
  restoreDesktopSessionHooksSnapshot(snapshot)
  expect(desktopSessionHooks.list()).toMatchObject([hook])

  await syncDesktopSessionHooksSnapshot(snapshot, async () => {})
  expect(desktopSessionHooks.list()).toMatchObject([hook, pluginHook])
})

it('checks direct command arguments with desktop policy before spawning', async () => {
  const policy = vi.fn<(command: string, argv?: string[]) => string | null>(() => null)
  configureDesktopSessionHookCommandPolicy(policy)
  const executable = 'C:\\Program Files\\hook runner.exe'
  const directHook = { ...hook, execution: 'process', command: executable, args: ['${sessionId}', '', 'one & two'], variables: ['sessionId'] }
  applyDesktopSessionHooksSnapshot(parseDesktopSessionHooksSnapshot({
    hooks: [directHook],
    trustedDirectories: [workingDir],
  }))
  commandTasks.start.mockResolvedValue({ kind: 'finished', exitCode: 0, stdout: '', stderr: '' })
  const context = { sessionId: 'desktop-direct', workingDir }
  const expectedArguments = ['desktop-direct', '', 'one & two']

  await expect(emitDesktopSessionHook('session.start', context)).resolves.toMatchObject([
    { status: 'started' },
    { status: 'finished', exitCode: 0 },
  ])
  expect(policy).toHaveBeenCalledWith(executable, expectedArguments)
  expect(commandTasks.start).toHaveBeenCalledWith(expect.objectContaining({
    command: executable, argv: expectedArguments, stdin: '{"sessionId":"desktop-direct"}\n',
  }))

  policy.mockReturnValueOnce('desktop policy denied arguments')
  await expect(emitDesktopSessionHook('session.start', context)).resolves.toMatchObject([
    { status: 'started' },
    { status: 'error', error: 'desktop policy denied arguments' },
  ])
  expect(commandTasks.start).toHaveBeenCalledTimes(1)
})

it('cancels the exact command when a synchronized snapshot revokes its workspace trust', async () => {
  configureDesktopSessionHookCommandPolicy(() => null)
  commandTasks.start.mockImplementation(() => new Promise((resolve) => {
    commandTasks.cancelCall.mockImplementationOnce(() => {
      resolve({ kind: 'finished', exitCode: -1, stdout: '', stderr: '', stopped: true })
      return true
    })
  }))
  const context = { sessionId: 'desktop-revoke-trust', workingDir }
  const snapshot = parseDesktopSessionHooksSnapshot({ hooks: [hook], trustedDirectories: [workingDir] })
  applyDesktopSessionHooksSnapshot(snapshot)

  const execution = emitDesktopSessionHook('session.start', context)
  expect(commandTasks.start).toHaveBeenCalledTimes(1)
  const request = commandTasks.start.mock.calls[0]![0]
  expect(request).toMatchObject({ cwd: workingDir, allowBackground: false, runInBackground: false })
  expect(request.command).toContain('echo')
  expect(request.command).toContain('ready')
  expect(JSON.parse(request.stdin ?? '')).toEqual({})
  applyDesktopSessionHooksSnapshot({ ...snapshot, trustedDirectories: [] })

  const records = await execution
  expect(commandTasks.cancelCall).toHaveBeenCalledTimes(1)
  expect(commandTasks.cancelCall).toHaveBeenCalledWith({
    sessionId: request.sessionId, toolCallId: request.toolCallId, executionId: request.executionId,
  })
  expect(records.map(({ status }) => status)).toEqual(['started', 'cancelled'])
  expect(records[1]).toMatchObject({ ...context, hookId: hook.id, invocationId: records[0]?.invocationId })
  expect(desktopSessionHooks.auditLog().filter((record) => record.sessionId === context.sessionId)).toEqual(records)
  await expect(emitDesktopSessionHook('session.start', context)).resolves.toMatchObject([
    { status: 'blocked', error: 'workspace-untrusted' },
  ])
  expect(commandTasks.start).toHaveBeenCalledTimes(1)
})

it('preserves consent from an authoritative edit and cancels the previous definition', async () => {
  configureDesktopSessionHookCommandPolicy(() => null)
  commandTasks.start
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce({ kind: 'finished', exitCode: 0, stdout: '', stderr: '' })
  const context = { sessionId: 'desktop-replace-definition', workingDir }
  const original = { hooks: [hook], trustedDirectories: [workingDir] }
  applyDesktopSessionHooksSnapshot(parseDesktopSessionHooksSnapshot(original))

  const previousExecution = emitDesktopSessionHook('session.start', context)
  applyDesktopSessionHooksSnapshot(parseDesktopSessionHooksSnapshot(original))
  expect(commandTasks.cancelCall).not.toHaveBeenCalled()

  const updated = { ...hook, args: ['updated'], consentedAt: 456 }
  applyDesktopSessionHooksSnapshot(parseDesktopSessionHooksSnapshot({ ...original, hooks: [updated] }))

  await expect(previousExecution).resolves.toMatchObject([{ status: 'started' }, { status: 'cancelled' }])
  expect(commandTasks.cancelCall).toHaveBeenCalledTimes(1)
  expect(desktopSessionHooks.get(hook.id)).toMatchObject(updated)
  await expect(emitDesktopSessionHook('session.start', context)).resolves.toMatchObject([
    { status: 'started' }, { status: 'finished' },
  ])
  expect(commandTasks.start.mock.calls[1]?.[0].command).toContain('updated')
})

it('clears the live and persisted configuration after a trusted snapshot is rejected', async () => {
  configureDesktopSessionHookCommandPolicy(() => null)
  commandTasks.start.mockImplementationOnce(() => new Promise(() => {}))
  let savedSnapshot: string | null = null
  const persistSnapshot = vi.fn(async (serialized: string | null) => { savedSnapshot = serialized })
  const context = { sessionId: 'desktop-rejected-snapshot', workingDir }
  await syncDesktopSessionHooksSnapshot({ hooks: [hook], trustedDirectories: [workingDir] }, persistSnapshot)
  expect(JSON.parse(savedSnapshot!)).toMatchObject({ hooks: [hook], trustedDirectories: [workingDir] })
  const execution = emitDesktopSessionHook('session.start', context)

  const tooManyHooks = Array.from({ length: 201 }, (_, index) => ({ ...hook, id: `hook-${index}` }))
  await expect(syncDesktopSessionHooksSnapshot({
    hooks: tooManyHooks, trustedDirectories: [workingDir],
  }, persistSnapshot)).rejects.toThrow('desktop-hooks-invalid-snapshot')

  expect(persistSnapshot).toHaveBeenLastCalledWith(null)
  expect(savedSnapshot).toBeNull()
  expect(desktopSessionHooks.list()).toEqual([])
  await expect(execution).resolves.toMatchObject([{ status: 'started' }, { status: 'cancelled' }])
  expect(commandTasks.cancelCall).toHaveBeenCalledTimes(1)
  await expect(emitDesktopSessionHook('session.start', context)).resolves.toEqual([])
  expect(commandTasks.start).toHaveBeenCalledTimes(1)
})

it('desktop host returns a gate decision from bounded command output', async () => {
  configureDesktopSessionHookCommandPolicy(() => null)
  const gate = {
    ...hook,
    id: 'desktop-tool-gate',
    event: 'tool.before',
    mode: 'gate',
  }
  applyDesktopSessionHooksSnapshot(parseDesktopSessionHooksSnapshot({
    hooks: [gate],
    trustedDirectories: [workingDir],
  }))
  commandTasks.start.mockResolvedValue({
    kind: 'finished',
    exitCode: 0,
    stdout: '{"decision":"block","reason":"desktop policy"}',
    stderr: '',
  })

  const result = await emitDesktopSessionHookBeforeTool({
    sessionId: 'desktop-gate',
    workingDir,
    toolName: 'read_file',
  })

  expect(result).toMatchObject({ blocked: true, cancelled: false, reason: 'desktop policy' })
  expect(commandTasks.start).toHaveBeenCalledTimes(1)
  expect(commandTasks.start.mock.calls[0]?.[0]).toMatchObject({
    cwd: workingDir,
    runInBackground: false,
    allowBackground: false,
  })
})

it('desktop host returns cancelled without executing for an already aborted caller', async () => {
  configureDesktopSessionHookCommandPolicy(() => null)
  applyDesktopSessionHooksSnapshot(parseDesktopSessionHooksSnapshot({
    hooks: [{ ...hook, id: 'desktop-tool-gate', event: 'tool.before', mode: 'gate' }],
    trustedDirectories: [workingDir],
  }))
  const controller = new AbortController()
  controller.abort()

  await expect(emitDesktopSessionHookBeforeTool({
    sessionId: 'desktop-gate-cancelled',
    workingDir,
    toolName: 'read_file',
  }, controller.signal)).resolves.toMatchObject({ blocked: false, cancelled: true })
  expect(commandTasks.start).not.toHaveBeenCalled()
})
