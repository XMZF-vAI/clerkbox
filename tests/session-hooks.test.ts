import { describe, it, expect, vi } from 'vitest'
import {
  SessionHookError,
  SessionHookRuntime,
  buildHookCommand,
  parseSessionHookDefinition,
  quoteHookToken,
  type HookExecutionRequest,
  type HookExecutor,
} from '../src/lib/session-hooks'
import { isTrustedDirectory, addTrustedDirectory, removeTrustedDirectory } from '../src/lib/workspace-trust'
import type { SessionHookDefinition } from '../src/types/session-hooks'

const CONTEXT = { sessionId: 's-1', messageId: 'm-1', workingDir: '/work/project' }

function hookOf(overrides: Record<string, unknown> = {}): SessionHookDefinition {
  return parseSessionHookDefinition({
    id: 'lint',
    event: 'assistant.turn.finished',
    command: 'npm',
    args: ['run', 'lint', '--session', '${sessionId}'],
    variables: ['sessionId'],
    timeoutMs: 5000,
    ...overrides,
  })
}

interface FakeExecutor {
  executor: HookExecutor
  calls: HookExecutionRequest[]
}

function createExecutor(
  behaviour: (request: HookExecutionRequest) => Promise<{ exitCode: number }> = async () => ({ exitCode: 0 })
): FakeExecutor {
  const calls: HookExecutionRequest[] = []
  const executor: HookExecutor = {
    run: (request) => {
      calls.push(request)
      return behaviour(request)
    },
  }
  return { executor, calls }
}

function createRuntime(options: { trusted?: boolean; executor?: HookExecutor } = {}) {
  const fake = options.executor ? { executor: options.executor, calls: [] } : createExecutor()
  const runtime = new SessionHookRuntime({
    executor: fake.executor,
    isWorkspaceTrusted: () => options.trusted ?? true,
    now: () => 1000,
  })
  return { runtime, calls: fake.calls }
}

describe('钩子定义校验', () => {
  it('默认停用且没有同意记录', () => {
    const hook = hookOf()
    expect(hook.enabled).toBe(false)
    expect(hook.consentedAt).toBeUndefined()
    expect(hook.timeoutMs).toBe(5000)
  })

  it('未知事件被拒绝', () => {
    try {
      parseSessionHookDefinition({ id: 'x', event: 'session.exploded', command: 'echo' })
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(SessionHookError)
      expect((error as SessionHookError).code).toBe('unknown-event')
    }
  })

  it('未知变量被拒绝', () => {
    expect(() =>
      parseSessionHookDefinition({
        id: 'x',
        event: 'session.start',
        command: 'echo',
        variables: ['PATH'],
      })
    ).toThrow(/unknown variable "PATH"/)
  })

  it('事件不提供的变量被拒绝', () => {
    expect(() =>
      parseSessionHookDefinition({
        id: 'x',
        event: 'session.start',
        command: 'echo',
        variables: ['toolName'],
      })
    ).toThrow(/not available for event/)
  })

  it('模板里引用未声明的变量被拒绝', () => {
    expect(() =>
      parseSessionHookDefinition({
        id: 'x',
        event: 'session.start',
        command: 'echo',
        args: ['${workingDir}'],
        variables: ['sessionId'],
      })
    ).toThrow(/referenced but not declared/)
  })

  it('越界超时与未知字段被拒绝', () => {
    expect(() => hookOf({ timeoutMs: 10 })).toThrow(/timeoutMs must be between/)
    expect(() => hookOf({ timeoutMs: 10_000_000 })).toThrow(/timeoutMs must be between/)
    expect(() => parseSessionHookDefinition({ id: 'x', event: 'session.start', command: 'echo', env: {} })).toThrow(
      /unknown field "env"/
    )
  })
})

describe('变量渲染与引用安全', () => {
  it('变量按 argv 元素渲染并加引号', () => {
    const command = buildHookCommand(hookOf(), CONTEXT, 'sh')
    expect(command).toBe("npm run lint --session s-1")
  })

  it('含 shell 元字符的变量值不会逃出参数', () => {
    const hook = hookOf({ args: ['${workingDir}'], variables: ['sessionId', 'workingDir'] })
    const command = buildHookCommand(hook, { ...CONTEXT, workingDir: '/tmp; rm -rf /' }, 'sh')
    expect(command).toBe("npm '/tmp; rm -rf /'")
  })

  it('cmd.exe 无法安全引用的参数直接拒绝', () => {
    expect(() => quoteHookToken('%PATH%', 'cmd')).toThrow(SessionHookError)
    expect(() => quoteHookToken('a"b', 'cmd')).toThrow(SessionHookError)
    expect(quoteHookToken('C:\\work dir', 'cmd')).toBe('"C:\\work dir"')
  })

  it('powershell 用单引号并转义内部单引号', () => {
    expect(quoteHookToken("it's", 'powershell')).toBe("'it''s'")
  })

  it('触发时缺值报错而不是给空串', () => {
    const hook = hookOf({ event: 'tool.before', args: ['${toolName}'], variables: ['sessionId', 'toolName'] })
    expect(() => buildHookCommand(hook, CONTEXT, 'sh')).toThrow(/toolName is not available/)
  })
})

describe('启用前置条件', () => {
  it('未同意时不能启用', () => {
    const { runtime } = createRuntime({ trusted: true })
    runtime.upsert(hookOf())
    expect(runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })).toEqual({
      ok: false,
      reason: 'consent-required',
    })
  })

  it('已同意但工作区未受信时不能启用', () => {
    const { runtime } = createRuntime({ trusted: false })
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    expect(runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })).toEqual({
      ok: false,
      reason: 'workspace-untrusted',
    })
  })

  it('同意 + 受信后才能启用', () => {
    const { runtime } = createRuntime({ trusted: true })
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    expect(runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })).toEqual({ ok: true, hook: expect.anything() })
    expect(runtime.get('lint')?.enabled).toBe(true)
  })

  it('改了入口就等于换了一条钩子：同意作废且回到停用', () => {
    const { runtime } = createRuntime({ trusted: true })
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    runtime.upsert(hookOf({ command: 'yarn' }))
    expect(runtime.get('lint')?.enabled).toBe(false)
    expect(runtime.get('lint')?.consentedAt).toBeUndefined()
  })
})

describe('触发与审计', () => {
  it('默认停用时事件不触发任何钩子', async () => {
    const { runtime, calls } = createRuntime()
    runtime.upsert(hookOf())
    const records = await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(records).toEqual([])
    expect(calls).toHaveLength(0)
    expect(runtime.auditLog()).toEqual([])
  })

  it('启用后触发并留下 started + finished 审计', async () => {
    const { runtime, calls } = createRuntime()
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    const records = await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(records.map((r) => r.status)).toEqual(['started', 'finished'])
    expect(records[1]?.exitCode).toBe(0)
    expect(records[1]?.hookId).toBe('lint')
    expect(records[1]?.workingDir).toBe(CONTEXT.workingDir)
    expect(calls[0]?.command).toBe('npm run lint --session s-1')
    expect(calls[0]?.cwd).toBe(CONTEXT.workingDir)
  })

  it('事件不匹配时不触发', async () => {
    const { runtime, calls } = createRuntime()
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    await runtime.emit('session.start', CONTEXT)
    expect(calls).toHaveLength(0)
  })

  it('执行期工作区失信时记 blocked 且不执行', async () => {
    let trusted = true
    const fake = createExecutor()
    const runtime = new SessionHookRuntime({ executor: fake.executor, isWorkspaceTrusted: () => trusted })
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    trusted = false
    const records = await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(records).toHaveLength(1)
    expect(records[0]?.status).toBe('blocked')
    expect(records[0]?.error).toBe('workspace-untrusted')
    expect(fake.calls).toHaveLength(0)
  })

  it('超时：审计记 timeout 且中止执行器', async () => {
    const fake = createExecutor(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    )
    const runtime = new SessionHookRuntime({ executor: fake.executor, isWorkspaceTrusted: () => true })
    runtime.upsert(hookOf({ timeoutMs: 500 }))
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    const records = await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(records.map((r) => r.status)).toEqual(['started', 'timeout'])
    expect(fake.calls[0]?.signal.aborted).toBe(true)
    expect(runtime.pending()).toHaveLength(0)
  })

  it('执行器抛错记 error', async () => {
    const fake = createExecutor(async () => {
      throw new Error('spawn failed')
    })
    const runtime = new SessionHookRuntime({ executor: fake.executor, isWorkspaceTrusted: () => true })
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    const records = await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(records[1]?.status).toBe('error')
    expect(records[1]?.error).toBe('spawn failed')
  })

  it('渲染失败（缺变量）不执行命令，直接记 error', async () => {
    const fake = createExecutor()
    const runtime = new SessionHookRuntime({ executor: fake.executor, isWorkspaceTrusted: () => true })
    runtime.upsert(hookOf({ event: 'tool.before', args: ['${toolName}'], variables: ['sessionId', 'toolName'] }))
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    const records = await runtime.emit('tool.before', { sessionId: 's-1', workingDir: CONTEXT.workingDir })
    expect(records[1]?.status).toBe('error')
    expect(fake.calls).toHaveLength(0)
  })
})

describe('停用与撤销同意', () => {
  function hangingRuntime() {
    const fake = createExecutor(
      (request) =>
        new Promise((resolve) => {
          request.signal.addEventListener('abort', () => resolve({ exitCode: -1 }), { once: true })
        })
    )
    const runtime = new SessionHookRuntime({ executor: fake.executor, isWorkspaceTrusted: () => true })
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    return { runtime, fake }
  }

  it('停用会取消待执行钩子，之后不再触发', async () => {
    const { runtime, fake } = hangingRuntime()
    const running = runtime.emit('assistant.turn.finished', CONTEXT)
    expect(runtime.pending()).toHaveLength(1)
    runtime.setEnabled('lint', false, { workingDir: CONTEXT.workingDir })
    const records = await running
    expect(records.map((r) => r.status)).toEqual(['started', 'cancelled'])
    expect(fake.calls[0]?.signal.aborted).toBe(true)
    expect(runtime.pending()).toHaveLength(0)

    await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(fake.calls).toHaveLength(1)
  })

  it('撤销同意同样取消待执行钩子并阻止后续触发', async () => {
    const { runtime, fake } = hangingRuntime()
    const running = runtime.emit('assistant.turn.finished', CONTEXT)
    runtime.revokeConsent('lint')
    await running
    expect(runtime.get('lint')?.enabled).toBe(false)
    expect(runtime.get('lint')?.consentedAt).toBeUndefined()
    await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(fake.calls).toHaveLength(1)
  })

  it('删除钩子取消待执行', async () => {
    const { runtime, fake } = hangingRuntime()
    const running = runtime.emit('assistant.turn.finished', CONTEXT)
    runtime.remove('lint')
    await running
    expect(runtime.list()).toEqual([])
    expect(fake.calls[0]?.signal.aborted).toBe(true)
  })

  it('cancelPending 取消全部在途钩子', async () => {
    const { runtime, fake } = hangingRuntime()
    const running = runtime.emit('assistant.turn.finished', CONTEXT)
    runtime.cancelPending()
    await running
    expect(fake.calls[0]?.signal.aborted).toBe(true)
    expect(runtime.pending()).toHaveLength(0)
  })

  it('订阅者收到每一条审计记录', async () => {
    const { runtime } = createRuntime()
    const listener = vi.fn()
    const unsubscribe = runtime.subscribe(listener)
    runtime.upsert(hookOf())
    runtime.grantConsent('lint')
    runtime.setEnabled('lint', true, { workingDir: CONTEXT.workingDir })
    await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    await runtime.emit('assistant.turn.finished', CONTEXT)
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

describe('工作区信任判定', () => {
  it('精确匹配，父目录信任不传递给子目录', () => {
    const trusted = ['/work/project']
    expect(isTrustedDirectory(trusted, '/work/project')).toBe(true)
    expect(isTrustedDirectory(trusted, '/work/project/sub')).toBe(false)
    expect(isTrustedDirectory(trusted, '/work/other')).toBe(false)
  })

  it('相对路径永不受信', () => {
    expect(isTrustedDirectory(['/work/project'], 'project')).toBe(false)
    expect(isTrustedDirectory(['/work/project'], '')).toBe(false)
  })

  it('增删幂等', () => {
    const once = addTrustedDirectory([], '/work/project')
    expect(addTrustedDirectory(once, '/work/project')).toEqual(once)
    expect(removeTrustedDirectory(once, '/work/project')).toEqual([])
    expect(removeTrustedDirectory(once, '/nope')).toEqual(once)
  })
})
