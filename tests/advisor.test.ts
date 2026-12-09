import { afterEach, describe, expect, it, vi } from 'vitest'
import { consultAdvisor, type AdvisorModelPort } from '../src/agent-core/advisor'
import { estimateTokensForText } from '../src/lib/token-estimate'
import type { Message } from '../src/types/agent'

function message(role: Message['role'], content: string, extra: Partial<Message> = {}): Message {
  return { id: content, role, content, timestamp: 0, ...extra }
}

function provider(overrides: Partial<AdvisorModelPort> = {}): AdvisorModelPort {
  return {
    providerId: 'review-provider',
    model: 'review-model',
    apiCompat: 'openai',
    stream: async function () {
      return (async function* () {
        yield 'data: {"choices":[{"delta":{"content":"Check the tests."}}]}\n\n'
      })()
    },
    ...overrides,
  }
}

const task = message('user', 'Compare the test results.')

afterEach(() => vi.useRealTimers())

describe('consultAdvisor', () => {
  it('sends only a sanitized transcript and selected evidence to the configured advisor', async () => {
    const evidence = {
      toolCallId: 'spawn-call',
      content: 'All tests passed in D:\\private\\project. CUSTOM_CREDENTIAL. {"api_key":"quoted secret"}\nSet-Cookie: SESSION_VALUE; another=COOKIE_VALUE',
    }
    const waitResult = {
      toolCallId: 'wait-call',
      content: JSON.stringify({ timed_out: false, statuses: [{ agent_id: 'subagent-01', generation: 1, status: 'completed' }] }),
    }
    const terminalResult = {
      toolCallId: 'terminal-call',
      content: 'Name                           Value\n----                           -----\nENV_ACCOUNT_PASSWORD           terminal-table-credential',
    }
    const priorAdvice = { toolCallId: 'advisor-call', content: 'PRIOR_ADVISOR_OUTPUT' }
    const other = provider()
    const usage = { prompt_tokens: 90, completion_tokens: 14, total_tokens: 104 }
    const stream = vi.fn(async function (_body: unknown, _signal: AbortSignal) {
      return (async function* () {
        yield 'data: {"choices":[{"delta":{"content":"<thi'
        yield 'nk>Provider reasoning</think>Check "}}]}\n\n'
        yield 'data: {"choices":[{"delta":{"content":"the test coverage."}}]}\n\n'
        yield `data: ${JSON.stringify({ usage })}\n\n`
      })()
    })
    const onUsage = vi.fn()
    const result = await consultAdvisor({ ...other, stream }, {
      messages: [
        message('system', 'PRIVATE_SYSTEM_PROMPT'),
        message('user', 'Prior request.'),
        message('user', 'Compare the test results. <system-reminder>INTERNAL_PROJECT_GUIDANCE</system-reminder>', {
          attachments: [{ id: 'file', name: 'ATTACHMENT_NAME', kind: 'file', path: '/home/me/ATTACHMENT_NAME' }],
        }),
        message('assistant', 'I ran the tests. data:image/png;base64,INLINE_IMAGE', {
          thinkingContent: 'PRIVATE_REASONING',
          toolCalls: [
            { id: evidence.toolCallId, name: 'spawn_agent', arguments: { prompt: 'RAW_SUBAGENT_PROMPT' } },
            { id: waitResult.toolCallId, name: 'wait_agent', arguments: { agent_ids: ['subagent-01'] } },
            { id: terminalResult.toolCallId, name: 'execute_command', arguments: { command: 'RAW_COMMAND_ARGUMENTS' } },
            { id: 'file-call', name: 'read_file', arguments: { path: 'RAW_FILE_ARGUMENT' } },
            { id: priorAdvice.toolCallId, name: 'advisor', arguments: {} },
          ],
          toolResults: [evidence, waitResult, terminalResult, priorAdvice],
        }),
        message('tool', evidence.content, { toolResults: [evidence] }),
        message('tool', waitResult.content, { toolResults: [waitResult] }),
        message('tool', terminalResult.content, { toolResults: [terminalResult] }),
        message('tool', 'RAW_FILE_CONTENT', { toolResults: [{ toolCallId: 'file-call', content: 'RAW_FILE_CONTENT' }] }),
        message('tool', priorAdvice.content, { toolResults: [priorAdvice] }),
        message('user', '<background-agent-notifications>\n<command-task-notification>terminal-notification-credential</command-task-notification>\n</background-agent-notifications>'),
        message('user', 'SYNTHETIC_REWIND', { isRewindNotice: true }),
        message('user', 'SYNTHETIC_NOTICE', { isSubAgentNotice: true }),
        message('user', '⏳ Goal check #1: INTERNAL_GOAL'),
        message('user', '⏳ 目标检查 #2：INTERNAL_GOAL_ZH'),
        message('user', '⚠️ Maximum tool-call turns reached for this run. INTERNAL_WRAP_UP'),
        message('user', 'SYNTHETIC_RESTORE', { isCompactAttachment: true }),
        message('assistant', 'UNREVIEWED_CHILD_TRANSCRIPT', { subAgentId: 'child' }),
      ],
      signal: new AbortController().signal,
      secrets: ['CUSTOM_CREDENTIAL'],
      onUsage,
    })

    expect(result).toBe('Check the test coverage.')
    expect(stream).toHaveBeenCalledTimes(1)
    expect(onUsage).toHaveBeenCalledTimes(1)
    expect(onUsage).toHaveBeenCalledWith(usage)
    const [body] = stream.mock.calls[0]
    expect(body).toMatchObject({ model: other.model, stream: true, max_tokens: 2048 })
    expect(body).not.toHaveProperty('tools')
    const wireText = JSON.stringify(body)
    expect(wireText).toContain('Latest user task\\nCompare the test results.')
    expect(wireText).toContain('Prior request.')
    expect(wireText).toContain('I ran the tests.')
    expect(wireText.match(/All tests passed/g)).toHaveLength(1)
    expect(wireText.match(/"timed_out\\"/g)).toHaveLength(1)
    expect(wireText).toContain('Tool excerpt (spawn_agent)')
    expect(wireText).toContain('Tool excerpt (wait_agent)')
    expect(wireText).toContain('[redacted-secret]')
    expect(wireText).not.toMatch(/Tool excerpt \(execute_command\)|ENV_ACCOUNT_PASSWORD|terminal-table-credential|terminal-notification-credential/)
    expect(wireText).not.toMatch(/PRIVATE_|ATTACHMENT_NAME|SESSION_VALUE|COOKIE_VALUE|INLINE_IMAGE|RAW_|SYNTHETIC_|INTERNAL_|UNREVIEWED_|CUSTOM_CREDENTIAL|PRIOR_ADVISOR_OUTPUT|quoted secret|private\\\\project/)
  })

  it('keeps the latest task when a long history exceeds a model input budget', async () => {
    const stream = vi.fn(provider().stream)
    const messages = [
      message('user', 'Earlier task.'),
      message('user', `Current goal. ${'需要检查'.repeat(10_000)}`),
      ...Array.from({ length: 70 }, (_, index) => message('assistant', `Progress ${index}. ${'work '.repeat(300)}`)),
    ]

    await consultAdvisor(provider({ maxInputTokens: 256, maxOutputTokens: 32, stream }), {
      messages,
      signal: new AbortController().signal,
    })

    const [body] = stream.mock.calls[0] as [{ max_tokens: number; messages: Array<{ content: string }> }, AbortSignal]
    expect(body.max_tokens).toBe(32)
    expect(body.messages[1].content).toContain('Current goal.')
    expect(body.messages[1].content).toContain('Progress 69.')
    expect(estimateTokensForText(body.messages.map(({ content }) => content).join('\n'))).toBeLessThanOrEqual(256)
  })

  it('reads Anthropic text and usage without forwarding thinking blocks or enabling request caching', async () => {
    const stream = vi.fn(async function (_body: unknown, _signal: AbortSignal) {
      return (async function* () {
        yield 'data: {"type":"message_start","message":{"usage":{"input_tokens":27}}}\n\n'
        yield 'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Hidden"}}\n\n'
        yield 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Validate the missing case."}}\n\n'
        yield 'data: {"type":"message_delta","usage":{"output_tokens":8},"delta":{"stop_reason":"end_turn"}}\n\n'
      })()
    })
    const onUsage = vi.fn()
    const result = await consultAdvisor(provider({ apiCompat: 'anthropic', stream }), {
      messages: [task], signal: new AbortController().signal, onUsage,
    })

    expect(result).toBe('Validate the missing case.')
    expect(onUsage).toHaveBeenCalledTimes(1)
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ total_tokens: 35 }))
    const [body] = stream.mock.calls[0]
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('thinking')
    expect(JSON.stringify(body)).not.toContain('cache_control')
  })

  it('bounds visible output even if the provider exceeds the requested token limit', async () => {
    const stream = vi.fn(async function () {
      return (async function* () {
        yield `data: ${JSON.stringify({ choices: [{ delta: { content: '查看测试覆盖率。'.repeat(100) } }] })}\n\n`
      })()
    })
    const result = await consultAdvisor(provider({ stream, maxOutputTokens: 32 }), {
      messages: [task], signal: new AbortController().signal,
    })

    expect(result).toContain('查看测试覆盖率。')
    expect(result).toContain('[… truncated]')
    expect(estimateTokensForText(result)).toBeLessThanOrEqual(32)
  })

  it('redacts a credential that crosses the visible output cutoff', async () => {
    const secret = `credential-prefix-${'x'.repeat(200)}`
    const stream = async function () {
      return (async function* () {
        yield `data: ${JSON.stringify({ choices: [{ delta: { content: 'Review the test coverage. '.repeat(3) + secret.slice(0, 30) } }] })}\n\n`
        yield `data: ${JSON.stringify({ choices: [{ delta: { content: secret.slice(30) + ' Add a regression check.' } }] })}\n\n`
      })()
    }
    const result = await consultAdvisor(provider({ stream, maxOutputTokens: 32 }), {
      messages: [task], signal: new AbortController().signal, secrets: [secret],
    })

    expect(result).toContain('[redacted-secret]')
    expect(result).toContain('Add a regression check.')
    expect(result).not.toContain('credential-prefix-')
  })

  it('propagates cancellation during a stalled connection', async () => {
    const parent = new AbortController()
    const stream = vi.fn(async (_body: unknown, _signal: AbortSignal) => new Promise<AsyncIterable<string>>(() => {}))
    const advice = consultAdvisor(provider({ stream }), { messages: [task], signal: parent.signal })
    const failure = expect(advice).rejects.toMatchObject({ name: 'AbortError' })

    parent.abort()

    await failure
    expect(stream.mock.calls[0][1].aborted).toBe(true)
  })

  it('enforces the total timeout while reading a started stream', async () => {
    vi.useFakeTimers()
    const parent = new AbortController()
    const cleanup = vi.fn()
    const stream = vi.fn(async function (_body: unknown, signal: AbortSignal) {
      return (async function* () {
        try {
          yield 'data: {"choices":[{"delta":{"content":"Incomplete"}}]}\n\n'
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        } finally {
          cleanup()
        }
      })()
    })
    const advice = consultAdvisor(provider({ stream }), { messages: [task], signal: parent.signal })
    const failure = expect(advice).rejects.toMatchObject({ kind: 'timeout' })

    await vi.advanceTimersByTimeAsync(120_000)

    await failure
    expect(stream).toHaveBeenCalledTimes(1)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(stream.mock.calls[0][1].aborted).toBe(true)
    expect(parent.signal.aborted).toBe(false)
  })

  it('surfaces provider failures without retrying or exposing provider error text', async () => {
    const abortedBeforeCleanup = vi.fn()
    const stream = vi.fn(async function (_body: unknown, signal: AbortSignal) {
      return (async function* () {
        try {
          yield 'data: {"error":{"message":"Provider echoed the API key"}}\n\n'
        } finally {
          abortedBeforeCleanup(signal.aborted)
        }
      })()
    })
    const result = consultAdvisor(provider({ stream }), { messages: [task], signal: new AbortController().signal })

    await expect(result).rejects.toMatchObject({ kind: 'provider', message: 'The advisor provider returned a stream error.' })
    expect(stream).toHaveBeenCalledTimes(1)
    expect(abortedBeforeCleanup).toHaveBeenCalledWith(true)
  })

  it('keeps the selected reasoning parameters and reserves tokens for visible advice', async () => {
    const stream = vi.fn(provider().stream)
    const advice = await consultAdvisor(provider({
      model: 'minimax-m4', thinking: true, thinkingStyle: 'effort', reasoningEffort: 'max',
      maxOutputTokens: 16000, temperature: 0.7, stream,
    }), { messages: [task], signal: new AbortController().signal })
    expect(advice).toBe('Check the tests.')
    expect(stream.mock.calls[0][0]).toMatchObject({ model: 'minimax-m4', reasoning_effort: 'max', max_tokens: 16000, temperature: 0.7 })
  })

  it('distinguishes reasoning budget exhaustion from an empty reply', async () => {
    const stream = async function () {
      return (async function* () {
        yield 'data: {"choices":[{"delta":{"reasoning_content":"Hidden"},"finish_reason":"length"}]}\n\n'
      })()
    }
    await expect(consultAdvisor(provider({ stream }), { messages: [task], signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: 'length' })
  })

  it('retains the HTTP status without exposing the response body', async () => {
    const stream = vi.fn(async () => { throw new Error('API Error 400: private provider response') })
    const result = consultAdvisor(provider({ stream }), { messages: [task], signal: new AbortController().signal })
    await expect(result).rejects.toMatchObject({ kind: 'provider', httpStatus: 400 })
    await expect(result).rejects.not.toThrow('private provider response')
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('retries a 502 before generation, honoring Retry-After and keeping the selected request', async () => {
    vi.useFakeTimers()
    const stream = vi.fn(provider().stream)
      .mockRejectedValueOnce(new Error('API Error 502 (retry after 200ms): bad gateway'))
    const result = consultAdvisor(provider({ model: 'deepseek-v4.1-flash', stream }), {
      messages: [task], signal: new AbortController().signal,
    })

    await vi.advanceTimersByTimeAsync(199)
    expect(stream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toBe('Check the tests.')
    expect(stream).toHaveBeenCalledTimes(2)
    expect(stream.mock.calls[1][0]).toBe(stream.mock.calls[0][0])
  })

  it('reports a persistent gateway failure after two retries', async () => {
    vi.useFakeTimers()
    const stream = vi.fn(provider().stream).mockRejectedValue(new Error('API Error 502 (retry after 100ms): bad gateway'))
    const result = consultAdvisor(provider({ stream }), { messages: [task], signal: new AbortController().signal })
    const failure = expect(result).rejects.toMatchObject({ kind: 'provider', httpStatus: 502 })
    await vi.advanceTimersByTimeAsync(200)
    await failure
    expect(stream).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['401', 'network authentication failed'],
    ['429', '{"error":{"code":"quota_exceeded"}}'],
  ])('does not retry HTTP %s when credentials or quota need attention', async (status, detail) => {
    const stream = vi.fn(provider().stream).mockRejectedValue(new Error(`API Error ${status}: ${detail}`))
    const result = consultAdvisor(provider({ stream }), { messages: [task], signal: new AbortController().signal })
    await expect(result).rejects.toMatchObject({ kind: 'provider', httpStatus: Number(status) })
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('stops during retry backoff when the parent cancels', async () => {
    vi.useFakeTimers()
    const parent = new AbortController()
    const stream = vi.fn(provider().stream).mockRejectedValue(new Error('API Error 502 (retry after 1000ms): bad gateway'))
    const result = consultAdvisor(provider({ stream }), { messages: [task], signal: parent.signal })
    const failure = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(100)
    parent.abort()
    await failure
    expect(vi.getTimerCount()).toBe(0)
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('does not repeat a request that already started generating', async () => {
    const stream = vi.fn(async function* () {
      yield 'data: {"choices":[{"delta":{"reasoning_content":"Hidden"}}]}\n\n'
      throw new Error('API Error 502: interrupted stream')
    })
    await expect(consultAdvisor(provider({ stream: async () => stream() }), {
      messages: [task], signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: 'provider', httpStatus: 502 })
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('avoids contacting the provider when the current user task has only an attachment', async () => {
    const stream = vi.fn(provider().stream)
    const result = consultAdvisor(provider({ stream }), {
      messages: [task, message('user', '', {
        attachments: [{ id: 'image', kind: 'image', name: 'attachment.png', dataUrl: 'data:image/png;base64,ATTACHMENT' }],
      })],
      signal: new AbortController().signal,
    })

    await expect(result).rejects.toMatchObject({ kind: 'context' })
    expect(stream).not.toHaveBeenCalled()
  })
})
