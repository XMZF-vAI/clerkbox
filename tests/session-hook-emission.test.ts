/**
 * 会话钩子发射入口的回归锁。
 *
 * 关注三件事：真的能触发（不是只做了门控）、没订阅/没目录时完全不发射、
 * 以及发射失败/超时都不会冒到主流程。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const startCommandTask = vi.hoisted(() => vi.fn(async (_request: unknown) => ({
  kind: 'finished', exitCode: 0, stdout: '', stderr: '',
})))
const installed = vi.hoisted(() => [] as Array<{ id: string; version: string; enabled: boolean }>)

vi.mock('../src/lib/ipc-client', () => ({
  ipc: {
    platform: () => 'linux',
    startCommandTask,
    cancelCommandTaskCall: async () => undefined,
  },
}))
vi.mock('../src/stores/workspace-trust-store', () => ({
  useWorkspaceTrustStore: { getState: () => ({ isTrusted: () => true }) },
}))
vi.mock('../src/stores/plugin-store', () => ({
  usePluginStore: { getState: () => ({ installed }) },
}))

import { SessionHookRuntime, type HookExecutionRequest } from '../src/lib/session-hooks'
import { emitSessionHook } from '../src/lib/session-hook-emit'
import { beginPluginHookRestore, commandTaskHookExecutor, finishPluginHookRestore, registerPluginHookAvailability, sessionHookRuntime } from '../src/lib/session-hook-host'
import type { SessionHookDefinition } from '../src/types/session-hooks'

const WORKDIR = '/workspace/project'

it('forwards direct arguments and JSON stdin through the renderer command-task IPC', async () => {
  const result = await commandTaskHookExecutor.run({
    hookId: 'renderer-direct',
    event: 'user.message.submitted',
    command: 'check-message',
    argv: ['one & two', ''],
    stdin: '{"messageId":"m1"}\n',
    cwd: WORKDIR,
    timeoutMs: 1000,
    signal: new AbortController().signal,
  })
  expect(result).toMatchObject({ exitCode: 0 })
  expect(startCommandTask).toHaveBeenLastCalledWith(expect.objectContaining({
    command: 'check-message', argv: ['one & two', ''], stdin: '{"messageId":"m1"}\n',
    cwd: WORKDIR, runInBackground: false, allowBackground: false,
  }))
})

function makeRuntime(options: { trusted?: boolean; run?: (request: HookExecutionRequest) => Promise<{ exitCode: number }> } = {}) {
  const calls: HookExecutionRequest[] = []
  const runtime = new SessionHookRuntime({
    executor: {
      run: async (request) => {
        calls.push(request)
        return options.run ? options.run(request) : { exitCode: 0 }
      },
    },
    isWorkspaceTrusted: () => options.trusted !== false,
  })
  return { runtime, calls }
}

function hookDefinition(overrides: Partial<SessionHookDefinition> = {}): Record<string, unknown> {
  return {
    id: 'hook-a',
    event: 'user.message.submitted',
    command: 'echo',
    args: ['${sessionId}', '${messageId}'],
    variables: ['sessionId', 'messageId'],
    timeoutMs: 1000,
    enabled: false,
    ...overrides,
  }
}

it('withholds authorized plugin hooks until restoration and the matching package version are complete', async () => {
  const restored = { id: 'restored', version: '1.0.0', enabled: true }
  const failed = { id: 'failed', version: '1.0.0', enabled: true }
  const context = { sessionId: 'plugin-hooks', messageId: 'plugin-check', workingDir: WORKDIR }
  const hookIds = ['plugin-restored', 'plugin-stale', 'plugin-failed']
  installed.push(restored, failed)
  beginPluginHookRestore()

  try {
    for (const [id, pluginId] of [[hookIds[0], restored.id], [hookIds[1], restored.id], [hookIds[2], failed.id]]) {
      sessionHookRuntime.upsert(hookDefinition({ id, pluginId, enabled: true, consentedAt: 42 }))
    }
    registerPluginHookAvailability('plugin-restored', restored.id, restored.version)
    registerPluginHookAvailability('plugin-failed', failed.id, failed.version)
    expect(sessionHookRuntime.listAvailable()).toEqual([])
    await expect(sessionHookRuntime.emit('user.message.submitted', context)).resolves.toEqual([])

    finishPluginHookRestore(new Set([restored.id]))
    expect(sessionHookRuntime.listAvailable()).toMatchObject([{ id: 'plugin-restored', enabled: true, consentedAt: 42 }])
    await expect(sessionHookRuntime.emit('user.message.submitted', context)).resolves.toMatchObject([
      { hookId: 'plugin-restored', status: 'started' },
      { hookId: 'plugin-restored', status: 'finished' },
    ])

    registerPluginHookAvailability('plugin-restored', restored.id, '2.0.0')
    expect(sessionHookRuntime.listAvailable()).toEqual([])
    restored.version = '2.0.0'
    restored.enabled = false
    expect(sessionHookRuntime.listAvailable()).toEqual([])
    restored.enabled = true
    expect(sessionHookRuntime.listAvailable().map(({ id }) => id)).toEqual(['plugin-restored'])
  } finally {
    for (const id of hookIds) sessionHookRuntime.remove(id)
    installed.length = 0
    beginPluginHookRestore()
  }
})

/** 发射是即发即忘的：等一拍让审计与执行器落定 */
async function settle(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('emitSessionHook', () => {
  let runtime: SessionHookRuntime
  let calls: HookExecutionRequest[]

  beforeEach(() => {
    const made = makeRuntime()
    runtime = made.runtime
    calls = made.calls
  })

  it('没有钩子订阅该事件时完全不发射', () => {
    expect(emitSessionHook('session.start', { sessionId: 's1', workingDir: WORKDIR }, runtime)).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('没有工作目录就不发射（没有可受信的锚点）', () => {
    runtime.upsert(hookDefinition())
    runtime.grantConsent('hook-a')
    runtime.setEnabled('hook-a', true, { workingDir: WORKDIR })
    expect(emitSessionHook('user.message.submitted', { sessionId: 's1', workingDir: '' }, runtime)).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('已同意 + 已启用 + 工作区受信 → 真的执行，并把封闭清单里的变量传进去', async () => {
    runtime.upsert(hookDefinition())
    runtime.grantConsent('hook-a')
    expect(runtime.setEnabled('hook-a', true, { workingDir: WORKDIR }).ok).toBe(true)

    expect(
      emitSessionHook('user.message.submitted', { sessionId: 's1', messageId: 'm1', workingDir: WORKDIR }, runtime),
    ).toBe(true)
    await settle()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toContain('s1')
    expect(calls[0]?.command).toContain('m1')
    expect(runtime.auditLog().map((record) => record.status)).toEqual(['started', 'finished'])
  })

  it('停用的钩子不执行，也不产生审计记录', async () => {
    runtime.upsert(hookDefinition())
    runtime.grantConsent('hook-a')
    emitSessionHook('user.message.submitted', { sessionId: 's1', messageId: 'm1', workingDir: WORKDIR }, runtime)
    await settle()
    expect(calls).toHaveLength(0)
    expect(runtime.auditLog()).toHaveLength(0)
  })

  it('未同意的钩子被拦下并留审计，不执行', async () => {
    runtime.upsert(hookDefinition({ enabled: true }))
    emitSessionHook('user.message.submitted', { sessionId: 's1', messageId: 'm1', workingDir: WORKDIR }, runtime)
    await settle()
    expect(calls).toHaveLength(0)
    expect(runtime.auditLog().map((record) => record.status)).toEqual(['blocked'])
    expect(runtime.auditLog()[0]?.error).toBe('consent-required')
  })

  it('工作区未受信时同样被拦下', async () => {
    const untrusted = makeRuntime({ trusted: false })
    untrusted.runtime.upsert(hookDefinition())
    untrusted.runtime.grantConsent('hook-a')
    untrusted.runtime.setEnabled('hook-a', true, { workingDir: WORKDIR })
    // 启用时已判定未受信 → 仍为停用
    expect(untrusted.runtime.get('hook-a')?.enabled).toBe(false)
    emitSessionHook('user.message.submitted', { sessionId: 's1', messageId: 'm1', workingDir: WORKDIR }, untrusted.runtime)
    await settle()
    expect(untrusted.calls).toHaveLength(0)
  })

  it('执行失败不抛给主流程，只留 error 审计', async () => {
    const failing = makeRuntime({ run: async () => { throw new Error('boom') } })
    failing.runtime.upsert(hookDefinition())
    failing.runtime.grantConsent('hook-a')
    failing.runtime.setEnabled('hook-a', true, { workingDir: WORKDIR })

    expect(() =>
      emitSessionHook('user.message.submitted', { sessionId: 's1', messageId: 'm1', workingDir: WORKDIR }, failing.runtime),
    ).not.toThrow()
    await settle()
    expect(failing.runtime.auditLog().some((record) => record.status === 'error')).toBe(true)
  })

  it('超时只留 timeout 审计，主流程不受影响', async () => {
    const slow = makeRuntime({
      run: (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
    })
    slow.runtime.upsert(hookDefinition({ timeoutMs: 500 }))
    slow.runtime.grantConsent('hook-a')
    slow.runtime.setEnabled('hook-a', true, { workingDir: WORKDIR })

    emitSessionHook('user.message.submitted', { sessionId: 's1', messageId: 'm1', workingDir: WORKDIR }, slow.runtime)
    await settle(700)
    expect(slow.runtime.auditLog().some((record) => record.status === 'timeout')).toBe(true)
  })

  it('撤销同意会取消待执行钩子，之后不再触发', async () => {
    const slow = makeRuntime({
      run: (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
    })
    slow.runtime.upsert(hookDefinition({ timeoutMs: 5000 }))
    slow.runtime.grantConsent('hook-a')
    slow.runtime.setEnabled('hook-a', true, { workingDir: WORKDIR })

    emitSessionHook('user.message.submitted', { sessionId: 's1', messageId: 'm1', workingDir: WORKDIR }, slow.runtime)
    await settle()
    expect(slow.runtime.pending()).toHaveLength(1)

    slow.runtime.revokeConsent('hook-a')
    // 撤销只是发出中止信号：待执行项要等执行器真的收尾才从列表里消失
    await settle()
    expect(slow.runtime.pending()).toHaveLength(0)

    emitSessionHook('user.message.submitted', { sessionId: 's2', messageId: 'm2', workingDir: WORKDIR }, slow.runtime)
    await settle()
    expect(slow.calls).toHaveLength(1)
  })
})
