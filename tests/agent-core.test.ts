/**
 * agent-core 假端口测试（批次 B · P2）
 *
 * 用假的 AgentPorts（各端口均为 vi.fn / 内存实现）驱动 runReactLoop /
 * runSubAgentLoop，覆盖：纯函数、黄金序列（流解析→工具往返→收尾）、
 * 权限与运行时防护（截断/doom-loop/轮次上限）、重试与溢出恢复、
 * 自动压缩衔接（vi.mock compact）、子 agent 循环、goal 评估闭环。
 *
 * 假模型端口输出 OpenAI 兼容 SSE 分片；compactConversation 直接调模型 API，
 * 故 mock 掉（其余纯函数保留真实实现）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { compactConversationMock } = vi.hoisted(() => ({ compactConversationMock: vi.fn() }))
vi.mock('../src/lib/compact', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/compact')>()
  return { ...actual, compactConversation: compactConversationMock }
})

import {
  makeId,
  runReactLoop,
  runSubAgentLoop,
  isContextOverflowError,
  isRetryableError,
  extractRetryAfterMs,
  runWithRetry,
  getWorkingDir,
} from '../src/agent-core/loop'
import { createSeqCounter } from '../src/agent-core/protocol'
import { DSH_SYSTEM_PROMPT } from '../src/lib/harness-prompts/dsh'
import { SessionContext, SessionContextStore } from '../src/agent-core/session-context'
import type { AgentPorts, AgentSettings, AgentStorePort, PermissionApproval } from '../src/agent-core/ports'
import type { SkillCatalogEntry } from '../src/lib/skill-catalog'
import { toolRegistry } from '../src/lib/tool-registry'
import { parseToolResults } from '../src/lib/chat-row'
import type {
  AgentDefinition,
  Message,
  Session,
  SessionGoal,
  TaskMode,
  ToolDefinition,
} from '../src/types/agent'

// ── SSE 脚本辅助（OpenAI 兼容格式，loop 经 sseLines → parseEvent 归一化）──

const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
const textDelta = (t: string) => ({ choices: [{ delta: { content: t } }] })
const thinkDelta = (t: string) => ({ choices: [{ delta: { reasoning_content: t } }] })
const toolCallDelta = (index: number, id: string | undefined, name: string | undefined, args: string) => ({
  choices: [{
    delta: {
      tool_calls: [{
        index,
        ...(id ? { id } : {}),
        type: 'function',
        function: { ...(name ? { name } : {}), arguments: args },
      }],
    },
  }],
})
const finishChunk = (reason: string) => ({ choices: [{ delta: {}, finish_reason: reason }] })
const usageChunk = (u: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) =>
  ({ choices: [{ delta: {} }], usage: u })

async function* streamOf(lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line
}

const textTurn = (text: string) => [sse(textDelta(text)), sse(finishChunk('stop'))]
const toolTurn = (name: string, args: Record<string, unknown>, id = 'tc1') =>
  [sse(toolCallDelta(0, id, name, JSON.stringify(args))), sse(finishChunk('stop'))]

/** 单轮模型行为：SSE 行脚本 / 抛出的错误 / 按调用序号动态生成的工厂（可中途 abort） */
type Turn = string[] | Error | ((callIndex: number) => string[] | Error | AsyncIterable<string>)

// ── 假端口工厂 ──

function makeModel(turns: Turn[]) {
  const bodies: unknown[] = []
  const stream = vi.fn(async (body: unknown): Promise<AsyncIterable<string>> => {
    const call = bodies.length
    bodies.push(body)
    const turn = turns[Math.min(call, turns.length - 1)]
    const resolved = typeof turn === 'function' ? turn(call) : turn
    if (resolved instanceof Error) throw resolved
    if (Array.isArray(resolved)) return streamOf(resolved)
    return resolved
  })
  return { stream, bodies }
}

function makeSettings(overrides: Partial<AgentSettings> = {}): AgentSettings {
  return {
    model: 'test-model',
    apiCompat: 'openai',
    activeProviderId: 'p1',
    activeModelId: 'test-model',
    providers: [{
      id: 'p1',
      name: 'Test',
      apiCompat: 'openai',
      baseUrl: 'http://localhost',
      apiKey: 'sk-test',
      models: [{ id: 'test-model' }],
    }],
    temperature: 0.7,
    maxTokens: 16000,
    approvalMode: 'full',
    enableThinking: false,
    baseUrl: 'http://localhost',
    apiKey: 'sk-test',
    directFetch: false,
    maxInputTokens: 184000,
    agentsMdEnabled: false,
    claudeMdCompat: true,
    browserUseEnabled: false,
    computerUseEnabled: false,
    ...overrides,
  }
}

/** 内存版 store 端口：session.messages 即断言数据源 */
function makeStorePort(sessionInit: Partial<Session> = {}) {
  const session: Session = {
    id: 's1',
    title: 'test',
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...sessionInit,
  }
  const addMessage = vi.fn((sid: string, msg: Message) => {
    if (sid === session.id) session.messages.push(msg)
  })
  const updateMessage = vi.fn((sid: string, msgId: string, updates: Partial<Message>) => {
    const m = session.messages.find((x) => x.id === msgId)
    if (m) Object.assign(m, updates)
  })
  const store: AgentStorePort = {
    getSession: (sid: string) => (sid === session.id ? session : undefined),
    addMessage,
    updateMessage,
    setStatus: vi.fn(),
    compact: vi.fn((sid: string, messages: Message[]) => {
      if (sid === session.id) session.messages = [...messages]
    }),
  }
  return { store, session, addMessage, updateMessage }
}

function makeUiPort() {
  return {
    askQuestion: vi.fn(async () => ({})),
    setTodos: vi.fn(),
    notify: vi.fn(),
    recordUsage: vi.fn(),
    agentMemoryCapture: vi.fn(async () => {}),
    addSubAgentRun: vi.fn(),
    appendSubAgentMessage: vi.fn(),
    updateSubAgentMessage: vi.fn(),
    completeSubAgentRun: vi.fn(),
    abortSubAgentRun: vi.fn(),
    failSubAgentRun: vi.fn(),
  }
}

const DEFAULT_TOOLS: ToolDefinition[] = [{
  name: 'read_file',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}]

let dirSeq = 0
/** 每个测试用独立目录，避免 gitRepoCache（模块级 Map）跨用例串扰 */
const uniqueDir = () => `D:\\proj${++dirSeq}`

function makePorts(opts: {
  turns?: Turn[]
  settings?: Partial<AgentSettings>
  workingDir?: string
  goalState?: SessionGoal
  skillsCatalog?: SkillCatalogEntry[]
  toolDefs?: ToolDefinition[]
  execute?: (name: string, args: Record<string, unknown>) => Promise<string>
  findAgent?: AgentDefinition | null
} = {}) {
  const workingDir = opts.workingDir ?? uniqueDir()
  const model = makeModel(opts.turns ?? [textTurn('ok')])
  const settings = makeSettings(opts.settings)
  const { store, session, addMessage, updateMessage } = makeStorePort({ workingDir })
  const ui = makeUiPort()
  // 带形参声明：断言「审批请求长什么样」时要能从 mock 调用记录里取出实参
  const permission = {
    confirm: vi.fn(async (_request: Parameters<AgentPorts['permission']['confirm']>[0]): Promise<PermissionApproval> => ({ approved: true, scope: 'once' })),
  }
  const goal = {
    get: vi.fn(() => opts.goalState),
    setGoal: vi.fn(),
    updateGoal: vi.fn(),
  }
  const tools = {
    definitions: vi.fn(() => opts.toolDefs ?? DEFAULT_TOOLS),
    execute: vi.fn((opts.execute ?? (async () => 'OK')) as
      (name: string, args: Record<string, unknown>, ctx: unknown) => Promise<string>),
    findAgent: vi.fn(async () => opts.findAgent ?? null),
  }
  const env = {
    platform: 'win32',
    osDescription: 'Windows 11 (test)',
    shellDescription: 'PowerShell',
    isDev: false,
    homeDir: () => 'C:\\Users\\tester',
    readFile: vi.fn(async () => ''),
    readImageAsDataUrl: vi.fn(async () => null),
    runShell: vi.fn(async () => ({ exitCode: 1, stdout: '' })), // git 探测恒为非仓库
    buildMemoryPrompt: vi.fn(async () => '[memory-prompt]'),
  }
  const ports: AgentPorts = {
    sessionId: 's1',
    settings,
    model,
    tools,
    store,
    permission,
    ui,
    goal,
    skills: { catalog: vi.fn(() => opts.skillsCatalog ?? []) },
    env,
    emit: vi.fn(),
  }
  return { ports, model, session, ui, permission, goal, tools, env, store, addMessage, updateMessage, workingDir }
}

const userMsg = (content = 'hello'): Message => ({ id: 'u1', role: 'user', content, timestamp: Date.now() })

async function runLoop(ports: AgentPorts, opts: { taskMode?: TaskMode; messages?: Message[] } = {}) {
  const ctx = new SessionContext(ports.sessionId)
  // checkToolPermission 在工具执行深处读 ctx.activeTaskMode（宿主 sendMessage 负责设置）
  ctx.activeTaskMode = opts.taskMode ?? null
  const controller = new AbortController()
  await runReactLoop(ports, ctx, opts.messages ?? [userMsg()], controller, opts.taskMode)
  return { ctx, controller }
}

beforeEach(() => {
  compactConversationMock.mockReset()
})

it('uses project-only memory with an empty home without reusing a local private memory snapshot', async () => {
  const { ports, env, model, workingDir } = makePorts()
  const ctx = new SessionContext('s1')
  ctx.memorySnapshot = { key: `s1|${env.homeDir()}|${workingDir}`, prompt: 'private-global-secret' }
  env.homeDir = () => ''
  env.buildMemoryPrompt.mockResolvedValue('safe-project-memory')
  await runReactLoop(ports, ctx, [userMsg()], new AbortController())
  expect(env.buildMemoryPrompt).toHaveBeenCalledWith(workingDir, '')
  expect(JSON.stringify(model.bodies)).toContain('safe-project-memory')
  expect(JSON.stringify(model.bodies)).not.toContain('private-global-secret')
})

describe('advisor in the main loop', () => {
  it('offers the tool in the main turn, returns advice, and keeps advisor usage out of the main context usage', async () => {
    const { ports, model, ui, session } = makePorts({
      turns: [toolTurn('advisor', {}), textTurn('I checked the missing case.')],
    })
    ports.tools.execute = (name, args, ctx) => toolRegistry.execute(name, args, ctx)
    const review = makeModel([[
      sse(textDelta('Check the missing case.')),
      sse(usageChunk({ prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 })),
      sse(finishChunk('stop')),
    ]])
    ports.advisor = { providerId: 'reviewer-provider', model: 'reviewer-model', apiCompat: 'openai', stream: review.stream }

    const { ctx } = await runLoop(ports, { messages: [userMsg('Review this change. The configured credential is sk-test.')] })

    expect(model.bodies[0]).toMatchObject({
      model: 'test-model',
      tools: expect.arrayContaining([expect.objectContaining({ function: expect.objectContaining({ name: 'advisor' }) })]),
    })
    expect(JSON.stringify(review.bodies)).not.toContain('sk-test')
    expect(review.bodies[0]).toMatchObject({ model: 'reviewer-model' })
    expect((review.bodies[0] as { tools?: unknown[] }).tools ?? []).toHaveLength(0)
    expect(JSON.stringify(model.bodies[1])).toContain('Check the missing case.')
    expect(session.messages.at(-1)?.content).toBe('I checked the missing case.')
    const result = session.messages.flatMap((message) => message.toolResults ?? []).find(({ toolCallId }) => toolCallId === 'tc1')
    expect(parseToolResults(JSON.stringify([result]))?.[0]?.advisor).toEqual({
      providerId: 'reviewer-provider', modelId: 'reviewer-model', totalTokens: 17,
    })
    expect(ui.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'advisor', providerId: 'reviewer-provider' }))
    expect(ctx.tokenTracker.getLastUsage()?.total_tokens).not.toBe(17)
  })

  it('continues after the provider fails and does not expose the provider error in the conversation', async () => {
    const { ports, model, session } = makePorts({ turns: [toolTurn('advisor', {}), textTurn('Continued.') ] })
    ports.tools.execute = (name, args, ctx) => toolRegistry.execute(name, args, ctx)
    const review = makeModel([new Error('private-provider-error')])
    ports.advisor = { providerId: 'reviewer-provider', model: 'reviewer-model', apiCompat: 'openai', stream: review.stream }
    await runLoop(ports)
    expect(model.bodies).toHaveLength(2)
    expect(JSON.stringify(model.bodies[1])).not.toContain('private-provider-error')
    expect(session.messages.some(({ toolResults }) => toolResults?.some(({ isError }) => isError))).toBe(true)
    expect(session.messages.at(-1)?.content).toBe('Continued.')
  })

  it('rejects a fabricated advisor call without an advisor and rejects tool arguments', async () => {
    const { ports, model, session } = makePorts({ turns: [toolTurn('advisor', {}), textTurn('Continued.')] })
    ports.tools.execute = (name, args, ctx) => toolRegistry.execute(name, args, ctx)
    await runLoop(ports)
    expect(JSON.stringify(model.bodies[0])).not.toContain('"advisor"')
    expect(session.messages.some(({ toolResults }) => toolResults?.some(({ isError }) => isError))).toBe(true)
    const consultation = vi.fn(async () => 'Unexpected')
    expect(await toolRegistry.execute('advisor', { prompt: 'private override' }, { consultAdvisor: consultation })).toMatch(/^Error:/)
    expect(consultation).not.toHaveBeenCalled()
  })
})

// ═══════════════ 纯函数与工具 ═══════════════

describe('createSeqCounter', () => {
  it('默认从 0 开始单调递增，get 读取不递增', () => {
    const seq = createSeqCounter()
    expect(seq.get()).toBe(0)
    expect(seq.next()).toBe(1)
    expect(seq.next()).toBe(2)
    expect(seq.get()).toBe(2)
  })

  it('支持指定起始值（重连续号）', () => {
    const seq = createSeqCounter(100)
    expect(seq.next()).toBe(101)
    expect(seq.get()).toBe(101)
  })
})

describe('makeId', () => {
  it('生成 msg- 前缀的唯一 id', () => {
    const a = makeId()
    const b = makeId()
    expect(a).toMatch(/^msg-/)
    expect(a).not.toBe(b)
  })
})

describe('isContextOverflowError', () => {
  it('识别各类溢出文案', () => {
    expect(isContextOverflowError(new Error('prompt is too long'))).toBe(true)
    expect(isContextOverflowError(new Error('This model maximum context length is 128000 tokens'))).toBe(true)
    expect(isContextOverflowError(new Error('request too large: context_length_exceeded'))).toBe(true)
  })

  it('AbortError 与普通错误不算溢出', () => {
    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    expect(isContextOverflowError(abortErr)).toBe(false)
    expect(isContextOverflowError(new Error('API Error 500: boom'))).toBe(false)
    expect(isContextOverflowError('plain string prompt is too long')).toBe(true)
  })
})

describe('isRetryableError', () => {
  it('瞬时错误可重试，溢出/配额/中断/4xx 不可重试', () => {
    expect(isRetryableError(new Error('API Error 429: rate limited'))).toBe(true)
    expect(isRetryableError(new Error('HTTP 503: unavailable'))).toBe(true)
    expect(isRetryableError(new Error('fetch failed'))).toBe(true)
    expect(isRetryableError(new Error('Request timeout after 30s'))).toBe(true)
    expect(isRetryableError(new Error('insufficient_quota: please add credits'))).toBe(false)
    expect(isRetryableError(new Error('prompt is too long'))).toBe(false)
    expect(isRetryableError(new Error('API Error 400: bad request'))).toBe(false)
    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    expect(isRetryableError(abortErr)).toBe(false)
  })
})

describe('extractRetryAfterMs', () => {
  it('提取服务端 Retry-After 毫秒数，缺失返回 null，上限 60s', () => {
    expect(extractRetryAfterMs(new Error('API Error 429 (retry after 8000ms): slow down'))).toBe(8000)
    expect(extractRetryAfterMs(new Error('API Error 429 (retry after 1ms): fast'))).toBe(1)
    expect(extractRetryAfterMs(new Error('API Error 429: no header'))).toBeNull()
    expect(extractRetryAfterMs(new Error('(retry after 999999ms)'))).toBe(60_000)
    expect(extractRetryAfterMs(new Error('(retry after 0ms)'))).toBeNull()
  })
})

describe('runWithRetry', () => {
  it('首次成功直接返回，不触发 onRetry', async () => {
    const onRetry = vi.fn()
    const result = await runWithRetry(async () => 'ok', { onRetry })
    expect(result).toBe('ok')
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('失败后重试成功，onRetry 按次回调并最终返回结果', async () => {
    const onRetry = vi.fn()
    let attempts = 0
    const result = await runWithRetry(async () => {
      attempts++
      if (attempts < 3) throw new Error('API Error 503 (retry after 1ms): down')
      return 'recovered'
    }, { retries: 5, baseDelayMs: 1, onRetry })
    expect(result).toBe('recovered')
    expect(attempts).toBe(3)
    expect(onRetry).toHaveBeenCalledTimes(2)
    expect(onRetry.mock.calls[0][0]).toBe(1) // attempt 从 1 起
  })

  it('shouldRetry 返回 false 时立即抛出', async () => {
    let attempts = 0
    await expect(runWithRetry(async () => {
      attempts++
      throw new Error('fatal')
    }, { retries: 5, baseDelayMs: 1, shouldRetry: () => false })).rejects.toThrow('fatal')
    expect(attempts).toBe(1)
  })

  it('重试次数耗尽后抛出最后一次错误', async () => {
    let attempts = 0
    await expect(runWithRetry(async () => {
      attempts++
      throw new Error('API Error 429: always')
    }, { retries: 3, baseDelayMs: 1 })).rejects.toThrow('API Error 429')
    expect(attempts).toBe(4) // 1 次初始 + 3 次重试
  })

  it('getRetryAfterMs 提供的延迟优先于指数退避', async () => {
    const delays: number[] = []
    let attempts = 0
    await runWithRetry(async () => {
      attempts++
      if (attempts === 1) throw new Error('slow down')
      return 'ok'
    }, {
      baseDelayMs: 5000,
      getRetryAfterMs: () => 1,
      onRetry: (_attempt, delay) => delays.push(delay),
    })
    expect(delays[0]).toBe(1)
  })
})

describe('getWorkingDir', () => {
  const fakePorts = (session?: Partial<Session>): AgentPorts =>
    ({ sessionId: 's', store: { getSession: () => session } }) as unknown as AgentPorts

  it('优先级：requestWorkingDir > session.workingDir > defaultWorkDir > 空串', () => {
    const ports = fakePorts({ workingDir: 'D:\\a', defaultWorkDir: 'D:\\def' })
    const ctx = new SessionContext('s')
    expect(getWorkingDir(ports, ctx)).toBe('D:\\a')
    ctx.requestWorkingDir = 'D:\\req'
    expect(getWorkingDir(ports, ctx)).toBe('D:\\req')

    const ports2 = fakePorts({ defaultWorkDir: 'D:\\def' })
    expect(getWorkingDir(ports2, new SessionContext('s'))).toBe('D:\\def')

    expect(getWorkingDir(fakePorts(undefined), new SessionContext('s'))).toBe('')
  })
})

describe('SessionContextStore', () => {
  it('get 惰性创建并复用同一实例，peek 未创建返回 undefined', () => {
    const store = new SessionContextStore()
    expect(store.peek('a')).toBeUndefined()
    const ctx = store.get('a')
    expect(ctx).toBeInstanceOf(SessionContext)
    expect(ctx.sessionId).toBe('a')
    expect(store.get('a')).toBe(ctx)
    expect(store.sessionIds()).toEqual(['a'])
  })

  it('delete 后再 get 返回新实例', () => {
    const store = new SessionContextStore()
    const ctx1 = store.get('a')
    store.delete('a')
    expect(store.peek('a')).toBeUndefined()
    expect(store.get('a')).not.toBe(ctx1)
  })
})

// ═══════════════ runReactLoop · 黄金序列 ═══════════════

describe('runReactLoop · 黄金序列', () => {
  it('resolves uploaded image paths only at the model boundary without storing base64', async () => {
    const { ports, model, session } = makePorts()
    ports.settings.activeProviderId = 'vision'
    ports.settings.activeModelId = 'vision-model'
    ports.settings.providers = [{ id: 'vision', name: 'Vision', apiCompat: 'openai', baseUrl: '', apiKey: '', models: [{ id: 'vision-model', supportsImages: true }] }]
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
    ports.env.readImageAsDataUrl = vi.fn(async () => dataUrl)
    const message: Message = { ...userMsg('Describe this'), attachments: [{ id: 'upload-photo', kind: 'image', name: 'photo.png', path: 'D:\\project\\photo.png', mimeType: 'image/png' }] }
    await runLoop(ports, { messages: [message] })
    expect(ports.env.readImageAsDataUrl).toHaveBeenCalledWith('D:\\project\\photo.png', 'image/png')
    expect(JSON.stringify(model.stream.mock.calls)).toContain(dataUrl)
    expect(JSON.stringify(message)).not.toContain('base64')
    expect(JSON.stringify(session.messages)).not.toContain('base64')
  })

  it('does not read image bytes for non-vision models and tolerates missing uploaded images', async () => {
    const message: Message = { ...userMsg(), attachments: [{ id: 'upload-missing', kind: 'image', name: 'missing.png', path: 'D:\\project\\missing.png', mimeType: 'image/png' }] }
    const plain = makePorts()
    await runLoop(plain.ports, { messages: [message] })
    expect(plain.env.readImageAsDataUrl).not.toHaveBeenCalled()
    const vision = makePorts()
    vision.ports.settings.activeProviderId = 'vision'
    vision.ports.settings.activeModelId = 'vision-model'
    vision.ports.settings.providers = [{ id: 'vision', name: 'Vision', apiCompat: 'openai', baseUrl: '', apiKey: '', models: [{ id: 'vision-model', supportsImages: true }] }]
    await runLoop(vision.ports, { messages: [message] })
    expect(vision.env.readImageAsDataUrl).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vision.model.stream.mock.calls)).not.toContain('image_url')
    expect(vision.session.messages.at(-1)?.content).toBe('ok')
  })

  it('纯文本回复：分片拼装、最终消息字段完整', async () => {
    const { ports, session } = makePorts({ turns: [[
      sse(textDelta('你好')),
      sse(textDelta('，')),
      sse(textDelta('世界')),
      sse(finishChunk('stop')),
    ]] })
    await runLoop(ports)
    expect(session.messages).toHaveLength(1)
    const a = session.messages[0]
    expect(a.role).toBe('assistant')
    expect(a.content).toBe('你好，世界')
    expect(a.finishReason).toBe('stop')
    expect(a._isStreaming).toBeFalsy()
    expect(a.toolCalls).toBeUndefined()
  })

  it('keeps a completed reply when optional memory capture encounters an invalid history timestamp', async () => {
    const { ports, session, ui } = makePorts({ turns: [textTurn('done')] })
    await expect(runLoop(ports, { messages: [{ ...userMsg(), timestamp: Number.NaN }] })).resolves.toBeDefined()
    expect(session.messages.at(-1)?.content).toBe('done')
    expect(session.messages.at(-1)?._isStreaming).toBeFalsy()
    expect(ui.agentMemoryCapture).not.toHaveBeenCalled()
  })

  it('keeps a completed reply when the optional memory port throws synchronously', async () => {
    const { ports, session, ui } = makePorts({ turns: [textTurn('done')] })
    ui.agentMemoryCapture.mockImplementation(() => { throw new Error('memory offline') })
    await expect(runLoop(ports)).resolves.toBeDefined()
    expect(session.messages.at(-1)?.content).toBe('done')
    expect(ui.agentMemoryCapture).toHaveBeenCalledOnce()
  })

  it('思考与正文分流：reasoning_content 字段与 <think> 内联标签', async () => {
    const { ports, session } = makePorts({ turns: [[
      sse(thinkDelta('思')),
      sse(thinkDelta('考')),
      sse(textDelta('答案')),
      sse(finishChunk('stop')),
    ]] })
    await runLoop(ports)
    expect(session.messages[0].thinkingContent).toBe('思考')
    expect(session.messages[0].content).toBe('答案')

    // <think> 标签跨分片：尾料冲刷保证结尾不被吞
    const { ports: p2, session: s2 } = makePorts({ turns: [[
      sse(textDelta('<think>re')),
      sse(textDelta('ason</think>ans')),
      sse(finishChunk('stop')),
    ]] })
    await runLoop(p2)
    expect(s2.messages[0].thinkingContent).toBe('reason')
    expect(s2.messages[0].content).toBe('ans')
  })

  it('usage 上报：写入助手消息、ui.recordUsage 与 tokenTracker', async () => {
    const { ports, session, ui, model } = makePorts({ turns: [[
      sse(textDelta('hi')),
      sse(usageChunk({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })),
      sse(finishChunk('stop')),
    ]] })
    const { ctx } = await runLoop(ports)
    expect(session.messages[0].usage).toMatchObject({ prompt_tokens: 10, total_tokens: 15 })
    expect(ui.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
      usage: expect.objectContaining({ total_tokens: 15 }),
      sessionId: 's1',
      model: 'test-model',
      providerId: 'p1',
    }))
    expect(ctx.tokenTracker.getLastUsage()).toMatchObject({ total_tokens: 15 })
    expect(model.bodies).toHaveLength(1)
  })

  it('请求体结构：system 首位、tools、model、stream、temperature', async () => {
    const { ports, model } = makePorts({ turns: [textTurn('ok')] })
    await runLoop(ports)
    const body = model.bodies[0] as Record<string, any>
    expect(body.model).toBe('test-model')
    expect(body.stream).toBe(true)
    expect(body.temperature).toBe(0.7)
    const messages = body.messages as Array<Record<string, any>>
    expect(messages[0]!.role).toBe('system')
    expect(messages.some((m) => m.role === 'system' && m.content.includes('Current Working Directory'))).toBe(true)
    expect(messages.at(-1)!.role).toBe('user')
    expect(messages.at(-1)!.content).toContain('hello')
    const tools = body.tools as Array<Record<string, any>>
    expect(tools.some((t) => t.function?.name === 'read_file')).toBe(true)
  })

  it('工具往返：cwd 注入、tool 消息入库、下一轮请求回放 tool 消息', async () => {
    const wd = 'D:\\proj-tool'
    const { ports, session, model, tools, workingDir } = makePorts({
      workingDir: wd,
      execute: async () => 'FILE-CONTENT',
      turns: [toolTurn('read_file', { path: 'a.txt' }), textTurn('ALL DONE')],
    })
    expect(workingDir).toBe(wd)
    await runLoop(ports)

    // 执行参数：相对路径已按会话工作目录解析，ctx 携带 sessionId/workingDir/readFileState
    expect(tools.execute).toHaveBeenCalledTimes(1)
    const [name, args, toolCtx] = tools.execute.mock.calls[0]!
    expect(name).toBe('read_file')
    expect(args).toMatchObject({ path: `${wd}\\a.txt` })
    expect(toolCtx).toMatchObject({ sessionId: 's1', workingDir: wd })
    expect((toolCtx as { readFileState?: unknown }).readFileState).toBeInstanceOf(Map)

    // 消息序列：assistant(带 toolCalls/toolResults) → tool → assistant 总结
    const roles = session.messages.map((m) => m.role)
    expect(roles).toEqual(['assistant', 'tool', 'assistant'])
    expect(session.messages[0].toolCalls).toMatchObject([{ name: 'read_file' }])
    expect(session.messages[1].content).toBe('FILE-CONTENT')
    expect(session.messages[2].content).toBe('ALL DONE')
    expect(session.messages[2].collapsed).toBeUndefined() // 最终总结不折叠

    // 第二轮请求回放：assistant 带 tool_calls，tool 结果以 role:'tool' 进入
    const body2 = model.bodies[1] as Record<string, any>
    const msgs2 = body2.messages as Array<Record<string, any>>
    expect(msgs2.some((m) => m.role === 'assistant' && m.tool_calls?.[0]?.function?.name === 'read_file')).toBe(true)
    expect(msgs2.some((m) => m.role === 'tool' && m.content === 'FILE-CONTENT')).toBe(true)
  })

  it('实际工具失败时发出失败钩子，不向钩子传工具输出，并保留 tool.after', async () => {
    const { ports } = makePorts({
      execute: async () => 'Error: private tool output',
      turns: [toolTurn('read_file', { path: 'secret.txt' }), textTurn('done')],
    })
    const hooks = vi.fn(async (..._args: Parameters<NonNullable<AgentPorts['sessionHooks']>>) => [])
    ports.sessionHooks = hooks

    await runLoop(ports)

    expect(hooks).toHaveBeenCalledWith('tool.before', expect.objectContaining({
      sessionId: 's1', toolName: 'read_file', workingDir: expect.any(String), messageId: expect.any(String),
    }), expect.any(AbortSignal))
    expect(hooks).toHaveBeenCalledWith('tool.after', expect.objectContaining({
      sessionId: 's1', toolName: 'read_file', workingDir: expect.any(String), messageId: expect.any(String),
    }), expect.any(AbortSignal))
    expect(hooks).toHaveBeenCalledWith('tool.failed', expect.objectContaining({
      sessionId: 's1', toolName: 'read_file', workingDir: expect.any(String), messageId: expect.any(String),
    }), expect.any(AbortSignal))
    expect(JSON.stringify(hooks.mock.calls)).not.toContain('private tool output')
  })

  it('工具调用参数分片累加后正确 JSON 解析', async () => {
    const { ports, tools, workingDir } = makePorts({
      turns: [[
        sse(toolCallDelta(0, 'tc1', 'read_file', '{"pa')),
        sse(toolCallDelta(0, undefined, undefined, 'th": "b.txt"}')),
        sse(finishChunk('stop')),
      ], textTurn('done')],
    })
    await runLoop(ports)
    expect(tools.execute).toHaveBeenCalledWith('read_file', { path: `${workingDir}\\b.txt` }, expect.anything())
  })

  it('read_file 命中技能目录：助手消息记录 loadedSkills 快照', async () => {
    const skillMdPath = 'D:\\proj-skill\\.clerkbox\\skills\\demo\\SKILL.md'
    const entry = {
      id: 'sk1', slug: 'demo', name: 'Demo Skill', description: 'demo',
      triggerKeywords: [], version: '1.0.0', icon: '🧩', skillMdPath, chainsTo: [], active: true,
    } as SkillCatalogEntry
    const { ports, session } = makePorts({
      workingDir: 'D:\\proj-skill',
      skillsCatalog: [entry],
      turns: [toolTurn('read_file', { path: skillMdPath }), textTurn('loaded')],
    })
    await runLoop(ports)
    const withSkills = session.messages.find((m) => m.loadedSkills?.length)
    expect(withSkills).toBeDefined()
    expect(withSkills!.loadedSkills![0]).toMatchObject({ id: 'sk1', name: 'Demo Skill' })
  })

  it('工具执行异常：结果标记 isError，循环继续收尾', async () => {
    const { ports, session } = makePorts({
      execute: async () => { throw new Error('boom') },
      turns: [toolTurn('read_file', { path: 'a.txt' }), textTurn('recovered')],
    })
    await runLoop(ports)
    const toolMsg = session.messages.find((m) => m.role === 'tool')
    expect(toolMsg).toBeDefined()
    expect(toolMsg!.toolResults![0].isError).toBe(true)
    expect(toolMsg!.content.length).toBeGreaterThan(0)
    expect(session.messages.at(-1)!.content).toBe('recovered')
  })

  it('同批只读工具并行执行且结果保持模型顺序', async () => {
    const { ports, session, tools } = makePorts({
      execute: async (name, args) => {
        if ((args as { path: string }).path.includes('a')) {
          await new Promise((r) => setTimeout(r, 30))
          return 'A-RESULT'
        }
        return 'B-RESULT'
      },
      turns: [[
        sse(toolCallDelta(0, 'tc-a', 'read_file', '{"path":"a.txt"}')),
        sse(toolCallDelta(1, 'tc-b', 'read_file', '{"path":"b.txt"}')),
        sse(finishChunk('stop')),
      ], textTurn('done')],
    })
    await runLoop(ports)
    expect(tools.execute).toHaveBeenCalledTimes(2)
    const assistant = session.messages.find((m) => m.role === 'assistant' && m.toolResults?.length)
    expect(assistant!.toolResults!.map((r) => r.content)).toEqual(['A-RESULT', 'B-RESULT'])
  })
})

// ═══════════════ runReactLoop · harness 兼容模式 ═══════════════

describe('runReactLoop · harness 兼容模式', () => {
  const systemTexts = (body: unknown): string[] =>
    ((body as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))

  it('通用模式与编程模式分别使用各自的回复详细程度设置', async () => {
    const general = makePorts({
      settings: { interfaceMode: 'general', generalResponseDetail: 'concise', codingResponseDetail: 'detailed' },
      turns: [textTurn('brief')],
    })
    await runLoop(general.ports)
    expect(systemTexts(general.model.bodies[0]).join('\n')).toContain('Keep the visible response concise.')
    expect(systemTexts(general.model.bodies[0]).join('\n')).not.toContain('Give a thorough, well-structured response.')

    const coding = makePorts({
      settings: { interfaceMode: 'coding', generalResponseDetail: 'concise', codingResponseDetail: 'detailed' },
      turns: [textTurn('detailed')],
    })
    await runLoop(coding.ports)
    expect(systemTexts(coding.model.bodies[0]).join('\n')).toContain('Give a thorough, well-structured response.')
  })

  it('dsh 档使用官方 prompt 和独立 runtime context，过滤 ClerkBox 专属上下文', async () => {
    const { ports, model, session, tools } = makePorts({ turns: [textTurn('done')] })
    session.harnessMode = 'dsh'
    await runLoop(ports)
    const messages = (model.bodies[0] as { messages: Array<{ role: string; content: unknown }>; tools: Array<{ function: { name: string } }> }).messages
    expect(messages.find((message) => message.role === 'system')?.content).toBe(DSH_SYSTEM_PROMPT.replaceAll('{{model}}', 'test-model'))
    const runtimeContext = messages.find((message) => message.role === 'user')?.content
    expect(String(runtimeContext)).toContain('<system-reminder>')
    expect(String(runtimeContext)).toContain('Current working directory: "D:\\\\proj')
    expect(String(runtimeContext)).not.toContain('## .clerkbox Working Directory')
    expect(String(runtimeContext)).not.toContain('### 🧩 Skill Catalog')
    expect((model.bodies[0] as { tools: Array<{ function: { name: string } }> }).tools.map((tool) => tool.function.name)).toContain('read')
    expect(tools.definitions).toHaveBeenCalledWith('default', true)
  })

  it('Codex official tool names map to matching local core handlers', async () => {
    const { ports, model, session } = makePorts({
      toolDefs: [
        ...DEFAULT_TOOLS,
        { name: 'execute_command', description: 'Execute a command', parameters: { type: 'object' } },
        { name: 'todowrite', description: 'Update todos', parameters: { type: 'object' } },
      ],
      turns: [
        toolTurn('exec_command', { cmd: 'Get-Location', workdir: 'D:\\project' }),
        toolTurn('update_plan', { plan: [{ step: 'Inspect the project', status: 'in_progress' }] }),
        textTurn('done'),
      ],
    })
    session.harnessMode = 'codex'

    await runLoop(ports)

    expect((model.bodies[0] as { tools: Array<{ function: { name: string } }> }).tools.map((tool) => tool.function.name))
      .toEqual(['exec_command', 'update_plan'])
    expect(ports.tools.execute).toHaveBeenNthCalledWith(
      1,
      'execute_command',
      expect.objectContaining({ command: 'Get-Location', cwd: 'D:\\project', shell: 'powershell' }),
      expect.any(Object),
    )
    expect(ports.tools.execute).toHaveBeenNthCalledWith(
      2,
      'todowrite',
      { items: [{ text: 'Inspect the project', status: 'in_progress' }] },
      expect.any(Object),
    )
    expect(session.messages.flatMap((message) => message.toolCalls ?? []).map((call) => call.name))
      .toEqual(['exec_command', 'update_plan'])
  })

  it('serializes a batch of writes under their official dsh tool names', async () => {
    const events: string[] = []
    const { ports, session } = makePorts({
      toolDefs: [{ name: 'write_file', description: 'Write a file', parameters: { type: 'object' } }],
      turns: [[
        sse(toolCallDelta(0, 'first', 'write', '{"file_path":"example.txt","content":"first"}')),
        sse(toolCallDelta(1, 'last', 'write', '{"file_path":"example.txt","content":"last"}')),
        sse(finishChunk('stop')),
      ], textTurn('done')],
      execute: async (_name, { content }) => {
        events.push(`start ${content}`)
        if (content === 'first') await Promise.resolve()
        events.push(`finish ${content}`)
        return 'OK'
      },
    })
    session.harnessMode = 'dsh'
    await runLoop(ports)
    expect(events).toEqual(['start first', 'finish first', 'start last', 'finish last'])
  })

  it('dsh read tool maps official file_path arguments to the workspace file reader', async () => {
    const { ports, session, workingDir } = makePorts({ turns: [toolTurn('read', { file_path: 'src\\main.ts', offset: 3, limit: 5 }), textTurn('done')] })
    session.harnessMode = 'dsh'

    await runLoop(ports)

    expect(ports.tools.execute).toHaveBeenCalledWith(
      'read_file',
      { path: `${workingDir}\\src\\main.ts`, offset: 3, limit: 5 },
      expect.any(Object),
    )
  })

  it('compat mode gives a direct unsupported result for advisor and knowledge tools', async () => {
    const { ports, session } = makePorts({
      turns: [
        toolTurn('advisor', {}),
        toolTurn('search_knowledge', { query: 'test' }),
        textTurn('done'),
      ],
    })
    session.harnessMode = 'dsh'
    await runLoop(ports)
    const results = session.messages.flatMap((message) => message.toolResults ?? [])
    expect(results.every((result) => result.isError)).toBe(true)
    expect(results.map((result) => result.content)).toEqual(expect.arrayContaining([
      'Error: "advisor" is not supported in DSH compatibility mode.',
      'Error: "search_knowledge" is not supported in DSH compatibility mode.',
    ]))
    expect(ports.tools.execute).not.toHaveBeenCalled()
  })

  it('default 档：不出现任何兼容模式的静态段', async () => {
    const { ports, model } = makePorts({ turns: [textTurn('done')] })
    await runLoop(ports)
    expect(systemTexts(model.bodies[0])).not.toContain(DSH_SYSTEM_PROMPT)
  })
})

// ═══════════════ runReactLoop · 权限与运行时防护 ═══════════════

describe('runReactLoop · 权限与运行时防护', () => {
  it('full 档：危险命令免确认直接执行（cwd 注入）', async () => {
    const { ports, tools, permission } = makePorts({
      settings: { approvalMode: 'full' },
      turns: [toolTurn('execute_command', { command: 'rm -rf /tmp/x' }), textTurn('done')],
    })
    await runLoop(ports)
    expect(permission.confirm).not.toHaveBeenCalled()
    expect(tools.execute).toHaveBeenCalledTimes(1)
    const [name, args] = tools.execute.mock.calls[0]
    expect(name).toBe('execute_command')
    expect(args).toHaveProperty('cwd')
  })

  it('manual 档：危险命令弹确认，用户取消 → 拒绝执行并通知', async () => {
    const { ports, tools, permission, store, session } = makePorts({
      settings: { approvalMode: 'manual' },
      turns: [toolTurn('execute_command', { command: 'rm -rf /tmp/x' }), textTurn('done')],
    })
    permission.confirm.mockResolvedValueOnce({ approved: false, scope: 'once' })
    await runLoop(ports)
    expect(permission.confirm).toHaveBeenCalledTimes(1)
    expect(tools.execute).not.toHaveBeenCalled()
    // 危险命令确认流：先标 confirm-danger + 通知，取消后恢复 working
    expect(store.setStatus).toHaveBeenCalledWith('s1', 'confirm-danger')
    expect(store.setStatus).toHaveBeenCalledWith('s1', 'working')
    const toolMsg = session.messages.find((m) => m.role === 'tool')
    expect(toolMsg!.toolResults![0].isError).toBe(true)
  })

  it('manual 档：危险命令确认通过 → 执行', async () => {
    const { ports, tools, permission } = makePorts({
      settings: { approvalMode: 'manual' },
      turns: [toolTurn('execute_command', { command: 'rm -rf /tmp/x' }), textTurn('done')],
    })
    await runLoop(ports)
    expect(permission.confirm).toHaveBeenCalledTimes(1)
    expect(tools.execute).toHaveBeenCalledTimes(1)
  })

  it('人工审批触发审批钩子后仍完全沿用原审批决议', async () => {
    const { ports, tools, permission } = makePorts({
      settings: { approvalMode: 'manual' },
      turns: [toolTurn('execute_command', { command: 'rm -rf /tmp/x' }), textTurn('done')],
    })
    const hooks = vi.fn(async (..._args: Parameters<NonNullable<AgentPorts['sessionHooks']>>) => [])
    const gate = vi.fn(async () => ({ blocked: false, cancelled: false, records: [] }))
    ports.sessionHooks = hooks
    ports.sessionHookBeforeTool = gate

    await runLoop(ports)

    expect(permission.confirm).toHaveBeenCalledOnce()
    expect(tools.execute).toHaveBeenCalledOnce()
    expect(hooks).toHaveBeenCalledWith('tool.permission.requested', expect.objectContaining({
      sessionId: 's1', toolName: 'execute_command', workingDir: expect.any(String), messageId: expect.any(String),
    }), expect.any(AbortSignal))
    expect(hooks).toHaveBeenCalledWith('tool.before', expect.objectContaining({ toolName: 'execute_command' }), expect.any(AbortSignal))
    const permissionHookCall = hooks.mock.calls.findIndex(([event]) => event === 'tool.permission.requested')
    const beforeHookCall = hooks.mock.calls.findIndex(([event]) => event === 'tool.before')
    expect(permissionHookCall).toBeGreaterThanOrEqual(0)
    expect(beforeHookCall).toBeGreaterThan(permissionHookCall)
    expect(gate.mock.invocationCallOrder[0]).toBeLessThan(permission.confirm.mock.invocationCallOrder[0]!)
    expect(hooks.mock.invocationCallOrder[beforeHookCall]).toBeGreaterThan(permission.confirm.mock.invocationCallOrder[0]!)
  })

  it('gate 端口异常后继续人工审批，用户拒绝时不发出执行前通知', async () => {
    const { ports, tools, permission } = makePorts({
      settings: { approvalMode: 'manual' },
      turns: [toolTurn('execute_command', { command: 'rm -rf /tmp/x' }), textTurn('done')],
    })
    const hooks = vi.fn(async (..._args: Parameters<NonNullable<AgentPorts['sessionHooks']>>) => [])
    ports.sessionHooks = hooks
    ports.sessionHookBeforeTool = vi.fn(async () => { throw new Error('hook host unavailable') })
    permission.confirm.mockResolvedValueOnce({ approved: false, scope: 'once' })

    await runLoop(ports)

    expect(permission.confirm).toHaveBeenCalledOnce()
    expect(tools.execute).not.toHaveBeenCalled()
    expect(hooks.mock.calls.map(([event]) => event)).toContain('tool.permission.requested')
    expect(hooks.mock.calls.map(([event]) => event)).not.toContain('tool.before')
  })

  it('等待明确启用的 before-tool gate；拦截时不请求权限也不运行工具', async () => {
    const { ports, tools, permission, session } = makePorts({
      settings: { approvalMode: 'full' },
      turns: [toolTurn('execute_command', { command: 'echo hello' }), textTurn('done')],
    })
    ports.sessionHookBeforeTool = vi.fn(async () => ({ blocked: true, cancelled: false, reason: 'private hook output', records: [] }))

    await runLoop(ports)

    expect(ports.sessionHookBeforeTool).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1', toolName: 'execute_command', workingDir: expect.any(String), messageId: expect.any(String),
    }), expect.any(AbortSignal))
    expect(permission.confirm).not.toHaveBeenCalled()
    expect(tools.execute).not.toHaveBeenCalled()
    expect(session.messages.find((message) => message.role === 'tool')?.content).not.toContain('private hook output')
  })

  it('审批请求带结构化入参（宿主与界面靠它画预览、算「本会话允许」的匹配键）', async () => {
    const { ports, permission } = makePorts({
      settings: { approvalMode: 'manual' },
      turns: [toolTurn('execute_command', { command: 'rm -rf /tmp/x' }), textTurn('done')],
    })
    await runLoop(ports)
    // 过去只传一对已渲染好的 title/body 字符串：宿主拿不到 tool/args，
    // 界面既画不出富预览也算不出匹配键，于是 main 模式的危险操作实际无人能批。
    expect(permission.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'execute_command',
        args: expect.objectContaining({ command: 'rm -rf /tmp/x' }),
        reason: 'dangerous-command',
        risk: 'dangerous',
      }),
      expect.any(AbortSignal)
    )
    const [request] = permission.confirm.mock.calls[0]
    // 命令原文不靠已渲染文案传递（测试环境里 i18n 未装载资源，只能断言结构字段）：
    // 宿主与界面都从 args 取，两种模式共用同一份 buildPermissionPreview
    expect(request.title.length).toBeGreaterThan(0)
    expect(request.body.length).toBeGreaterThan(0)
    expect(typeof request.workingDir).toBe('string')
  })

  it('plan 模式只读：write_file 拒绝、read_file 放行', async () => {
    const { ports, tools, session } = makePorts({
      turns: [
        toolTurn('write_file', { path: 'out.txt', content: 'x' }),
        toolTurn('read_file', { path: 'a.txt' }),
        textTurn('done'),
      ],
    })
    await runLoop(ports, { taskMode: 'plan' })
    const names = tools.execute.mock.calls.map((c) => c[0])
    expect(names).toEqual(['read_file'])
    const firstToolMsg = session.messages.find((m) => m.role === 'tool')!
    expect(firstToolMsg.toolResults![0].isError).toBe(true)
  })

  it('plan 模式放行全部 7 个 app_* 自我管控工具（只读，规划期同样需要这些上下文）', async () => {
    const appNames = [
      'app_status', 'app_list_sessions', 'app_read_session', 'app_list_skills',
      'app_list_agents', 'app_search_memory', 'app_list_mcp_servers',
    ]
    const { ports, tools, permission, session } = makePorts({
      turns: [
        ...appNames.map((name, i) => toolTurn(name, i === 2 ? { sessionId: 's1' } : {}, `tc${i + 1}`)),
        textTurn('done'),
      ],
    })
    await runLoop(ports, { taskMode: 'plan' })
    expect(tools.execute.mock.calls.map((c) => c[0])).toEqual(appNames)
    // 只读工具不该触发任何审批弹窗
    expect(permission.confirm).not.toHaveBeenCalled()
    const refused = session.messages.filter((m) => m.role === 'tool' && m.toolResults?.[0]?.isError)
    expect(refused).toHaveLength(0)
  })

  it('多个 app_* 只读工具同批并发执行（不被误判成副作用工具而串行）', async () => {
    let inFlight = 0
    let peak = 0
    const { ports, tools } = makePorts({
      turns: [
        [
          sse(toolCallDelta(0, 'tc1', 'app_status', '{}')),
          sse(toolCallDelta(1, 'tc2', 'app_list_sessions', '{}')),
          sse(toolCallDelta(2, 'tc3', 'app_list_mcp_servers', '{}')),
          sse(finishChunk('stop')),
        ],
        textTurn('done'),
      ],
      execute: async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 10))
        inFlight--
        return 'OK'
      },
    })
    await runLoop(ports)
    expect(tools.execute).toHaveBeenCalledTimes(3)
    // 并发峰值 3 = 同批 Promise.all；峰值 1 说明被 sideEffectingTools 误伤成串行
    expect(peak).toBe(3)
  })

  it('spec 模式：仅允许写入 .clerkbox/specs，禁止目录外写入与命令执行', async () => {
    // 目录内写入放行
    const inside = makePorts({
      turns: [toolTurn('write_file', { path: '.clerkbox\\specs\\plan.md', content: 'x' }), textTurn('done')],
    })
    await runLoop(inside.ports, { taskMode: 'spec' })
    expect(inside.tools.execute).toHaveBeenCalledTimes(1)

    // 目录外写入拒绝
    const outside = makePorts({
      turns: [toolTurn('write_file', { path: 'outside.txt', content: 'x' }), textTurn('done')],
    })
    await runLoop(outside.ports, { taskMode: 'spec' })
    expect(outside.tools.execute).not.toHaveBeenCalled()
    const refused = outside.session.messages.find((m) => m.role === 'tool')!
    expect(refused.toolResults![0].isError).toBe(true)

    // 命令一律拒绝
    const cmd = makePorts({
      turns: [toolTurn('execute_command', { command: 'echo hi' }), textTurn('done')],
    })
    await runLoop(cmd.ports, { taskMode: 'spec' })
    expect(cmd.tools.execute).not.toHaveBeenCalled()
  })

  it('残缺参数保护：JSON 解析失败（_raw）→ 本轮全部工具调用拒绝', async () => {
    const { ports, tools, session } = makePorts({
      turns: [[
        sse(toolCallDelta(0, 'tc1', 'write_file', '{"path": "a.txt', )),
        sse(finishChunk('stop')),
      ], textTurn('done')],
    })
    await runLoop(ports)
    expect(tools.execute).not.toHaveBeenCalled()
    const toolMsg = session.messages.find((m) => m.role === 'tool')
    expect(toolMsg!.toolResults![0].isError).toBe(true)
    expect(toolMsg!.content).toContain('was not executed')
  })

  it('截断保护：finish_reason=length → 工具调用一律不执行', async () => {
    const { ports, tools, session } = makePorts({
      turns: [[
        sse(toolCallDelta(0, 'tc1', 'write_file', '{"path": "a.txt", "content": "full"}')),
        sse(finishChunk('length')),
      ], textTurn('done')],
    })
    await runLoop(ports)
    expect(tools.execute).not.toHaveBeenCalled()
    const toolMsg = session.messages.find((m) => m.role === 'tool')
    expect(toolMsg!.toolResults![0].isError).toBe(true)
    expect(toolMsg!.content).toContain('output token limit')
  })

  it('doom-loop：连续第 3 次完全相同的调用被拒绝', async () => {
    const sameTurn = toolTurn('read_file', { path: 'a.txt' })
    const { ports, tools, session } = makePorts({
      turns: [sameTurn, sameTurn, sameTurn, textTurn('done')],
    })
    await runLoop(ports)
    expect(tools.execute).toHaveBeenCalledTimes(2)
    const toolMsgs = session.messages.filter((m) => m.role === 'tool')
    expect(toolMsgs).toHaveLength(3)
    expect(toolMsgs[2].toolResults![0].isError).toBe(true)
    expect(toolMsgs[2].content).toContain('already been made repeatedly')
  })

  it('轮次上限：工具执行用尽后注入收尾指令并终止', async () => {
    const capTurn: Turn = (call) =>
      [sse(toolCallDelta(0, `tc${call}`, 'read_file', JSON.stringify({ path: `a${call}.txt` }))), sse(finishChunk('stop'))]
    const { ports, tools, session } = makePorts({ turns: [capTurn] })
    await runLoop(ports)
    // 恰好执行到上限为止。上限跟 loop.ts 的 MAX_REACT_ITERATIONS 走，
    // 别把这个数字写死 —— 写死等于把旧上限永久锁进测试
    expect(tools.execute).toHaveBeenCalledTimes(500)
    // 收尾轮拒绝执行 + 兜底终止消息
    const finalAssistant = session.messages.at(-1)!
    expect(finalAssistant.role).toBe('assistant')
    expect(finalAssistant.content.length).toBeGreaterThan(0)
    expect(finalAssistant.toolCalls).toBeUndefined()
  }, 120_000)
})

// ═══════════════ runReactLoop · 重试与恢复 ═══════════════

describe('runReactLoop · 重试与恢复', () => {
  it('429 瞬时错误：单轮内指数退避重试后成功', async () => {
    const { ports, model, session } = makePorts({
      turns: [
        new Error('API Error 429 (retry after 1ms): rate limited'),
        textTurn('ok-after-retry'),
      ],
    })
    await runLoop(ports)
    expect(model.stream).toHaveBeenCalledTimes(2)
    expect(session.messages).toHaveLength(1)
    expect(session.messages[0].content).toBe('ok-after-retry')
    expect(session.messages[0]._retrying).toBeUndefined()
  })

  it('重试耗尽：错误上抛，流未建立时不残留占位消息', async () => {
    const { ports, model, session } = makePorts({
      turns: [new Error('API Error 429 (retry after 1ms): always down')],
    })
    await expect(runLoop(ports)).rejects.toThrow('API Error 429')
    expect(model.stream).toHaveBeenCalledTimes(6) // 1 + 5 retries
    // 占位消息在流成功建立后才创建；连接失败重试耗尽 → 无残留
    expect(session.messages).toHaveLength(0)
  })

  it('流中途 abort：不执行任何工具，无工具消息', async () => {
    const ctx = new SessionContext('s1')
    const controller = new AbortController()
    const { ports, tools, session } = makePorts({
      turns: [() => (async function* () {
        yield sse(toolCallDelta(0, 'tc1', 'read_file', '{"path":"a.txt"}'))
        controller.abort()
        yield sse(finishChunk('stop'))
      })()],
    })
    await runReactLoop(ports, ctx, [userMsg()], controller)
    expect(tools.execute).not.toHaveBeenCalled()
    expect(session.messages.some((m) => m.role === 'tool')).toBe(false)
    expect(session.messages[0]._isStreaming).toBeFalsy()
  })

  it('上下文溢出：强制压缩一次后重放请求成功', async () => {
    compactConversationMock.mockResolvedValueOnce({
      boundaryMessage: { id: 'b1', role: 'system', content: 'compact-boundary', timestamp: 1, isCompactSummary: true },
      summaryMessage: { id: 'sum1', role: 'user', content: 'SUMMARY-TEXT', timestamp: 1, isCompactSummary: true },
      fileAttachments: [],
      preCompactTokenCount: 99999,
      postCompactTokenCount: 10,
    })
    const { ports, model, session, store } = makePorts({
      turns: [
        new Error('API Error 400: prompt is too long'),
        textTurn('recovered'),
      ],
    })
    await runLoop(ports)
    expect(compactConversationMock).toHaveBeenCalledTimes(1)
    expect(store.compact).toHaveBeenCalledTimes(1)
    expect(model.stream).toHaveBeenCalledTimes(2)
    // 重放请求携带压缩摘要
    const body2 = model.bodies[1] as Record<string, any>
    const msgs2 = body2.messages as Array<Record<string, any>>
    expect(msgs2.some((m) => m.content === 'SUMMARY-TEXT')).toBe(true)
    expect(session.messages.at(-1)!.content).toBe('recovered')
    // 压缩占位消息已被 compact 原子替换，不残留 _isCompacting
    expect(session.messages.every((m) => !m._isCompacting)).toBe(true)
  })

  it('自动压缩阈值：超预算长对话在请求前压缩', async () => {
    compactConversationMock.mockResolvedValueOnce({
      boundaryMessage: { id: 'b1', role: 'system', content: 'compact-boundary', timestamp: 1, isCompactSummary: true },
      summaryMessage: { id: 'sum1', role: 'user', content: 'SUMMARY-TEXT', timestamp: 1, isCompactSummary: true },
      fileAttachments: [],
      preCompactTokenCount: 99999,
      postCompactTokenCount: 10,
    })
    // 预算 1000 → 阈值 max(1000-20000, 800)=800；14 条 × 400 token（600 个 CJK 字符）= 5600 > 800
    const big = '长'.repeat(600)
    const messages = Array.from({ length: 14 }, (_, i) =>
      ({ id: `u${i}`, role: 'user' as const, content: big, timestamp: i }))
    const { ports, model, store } = makePorts({
      settings: { maxInputTokens: 1000 },
      turns: [textTurn('after-compact')],
    })
    const { ctx } = await runLoop(ports, { messages })
    expect(compactConversationMock).toHaveBeenCalledTimes(1)
    expect(store.compact).toHaveBeenCalledTimes(1)
    expect(model.stream).toHaveBeenCalledTimes(1)
    // 压缩后 tracker 重置（本轮无 usage 回报）
    expect(ctx.tokenTracker.getLastUsage()).toBeNull()
  })

  it('压缩失败：回落截断继续请求，不残留压缩占位', async () => {
    compactConversationMock.mockRejectedValueOnce(new Error('compact api down'))
    const big = '长'.repeat(600)
    const messages = Array.from({ length: 14 }, (_, i) =>
      ({ id: `u${i}`, role: 'user' as const, content: big, timestamp: i }))
    const { ports, model, session } = makePorts({
      settings: { maxInputTokens: 1000 },
      turns: [textTurn('still-works')],
    })
    await runLoop(ports, { messages })
    expect(compactConversationMock).toHaveBeenCalledTimes(1)
    expect(model.stream).toHaveBeenCalledTimes(1)
    expect(session.messages.at(-1)!.content).toBe('still-works')
    expect(session.messages.every((m) => !m._isCompacting)).toBe(true)
  })
})

// ═══════════════ runSubAgentLoop ═══════════════

const testAgent: AgentDefinition = {
  agentType: 'explorer',
  name: 'Explorer',
  whenToUse: 'explore codebase',
  description: 'explorer agent',
  tools: ['read_file'],
  systemPrompt: 'SUB-SYSTEM-PROMPT',
  maxTurns: 5,
  source: 'built-in',
}

describe('runSubAgentLoop', () => {
  it('正常完成：system prompt 覆盖、白名单工具执行、结果回流', async () => {
    const { ports, model, ui, tools } = makePorts({
      findAgent: testAgent,
      turns: [toolTurn('read_file', { path: 'a.txt' }), textTurn('SUB-RESULT')],
    })
    const ctx = new SessionContext('s1')
    const result = await runSubAgentLoop(ports, ctx, 'explorer', 'explore this', new AbortController())
    expect(result).toBe('SUB-RESULT')
    expect(ui.addSubAgentRun).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentType: 'explorer',
      status: 'running',
      prompt: 'explore this',
    }))
    expect(ui.completeSubAgentRun).toHaveBeenCalledWith('s1', expect.any(String), 'SUB-RESULT')
    // 子 agent 请求：system 为 agent 自带 prompt，且注入工作目录解析后的路径
    const body = model.bodies[0] as Record<string, any>
    expect((body.messages as Array<Record<string, any>>)[0]).toMatchObject({
      role: 'system',
      content: 'SUB-SYSTEM-PROMPT',
    })
    expect(tools.execute).toHaveBeenCalledWith('read_file', expect.objectContaining({}), expect.anything())
  })

  it('未知 agent 类型：抛出且不注册运行卡片', async () => {
    const { ports, ui } = makePorts({ findAgent: null })
    const ctx = new SessionContext('s1')
    await expect(runSubAgentLoop(ports, ctx, 'ghost', 'p', new AbortController())).rejects.toThrow()
    expect(ui.addSubAgentRun).not.toHaveBeenCalled()
  })

  it('工具白名单外的调用被拒绝执行', async () => {
    const { ports, tools, ui } = makePorts({
      findAgent: testAgent,
      turns: [toolTurn('write_file', { path: 'a.txt', content: 'x' }), textTurn('done')],
    })
    const ctx = new SessionContext('s1')
    const result = await runSubAgentLoop(ports, ctx, 'explorer', 'p', new AbortController())
    expect(result).toBe('done')
    expect(tools.execute).not.toHaveBeenCalled()
    expect(ui.completeSubAgentRun).toHaveBeenCalled()
  })

  it('父 controller abort：返回 [aborted] 并标记运行中止', async () => {
    const parentController = new AbortController()
    const { ports, ui, tools } = makePorts({
      findAgent: testAgent,
      turns: [() => (async function* () {
        yield sse(toolCallDelta(0, 'tc1', 'read_file', '{"path":"a.txt"}'))
        parentController.abort()
        yield sse(finishChunk('stop'))
      })()],
    })
    const ctx = new SessionContext('s1')
    const result = await runSubAgentLoop(ports, ctx, 'explorer', 'p', parentController)
    expect(result).toBe('[aborted]')
    expect(ui.abortSubAgentRun).toHaveBeenCalledWith('s1', expect.any(String))
    expect(tools.execute).not.toHaveBeenCalled()
  })

  it('模型非重试错误：failSubAgentRun 并上抛', async () => {
    const { ports, ui } = makePorts({
      findAgent: testAgent,
      turns: [new Error('API Error 400: bad request')],
    })
    const ctx = new SessionContext('s1')
    await expect(runSubAgentLoop(ports, ctx, 'explorer', 'p', new AbortController()))
      .rejects.toThrow('API Error 400')
    expect(ui.failSubAgentRun).toHaveBeenCalledWith('s1', expect.any(String), 'API Error 400: bad request')
  })
})

// ═══════════════ goal 评估闭环 ═══════════════

const activeGoal: SessionGoal = {
  condition: 'write tests',
  status: 'active',
  createdAt: 1,
  updatedAt: 1,
  evaluations: 0,
}

describe('runReactLoop · goal 评估闭环', () => {
  it('评估器判定 achieved：终态卡片 + 目标置达成', async () => {
    const { ports, model, goal, session } = makePorts({
      goalState: activeGoal,
      turns: [
        textTurn('work done'),
        textTurn('{"verdict":"achieved","reason":"all tests pass"}'),
      ],
    })
    await runLoop(ports, { taskMode: 'goal' })
    expect(model.stream).toHaveBeenCalledTimes(2) // 主回复 + 评估器
    // 评估器请求：system 为评估器提示词
    const evalBody = model.bodies[1] as Record<string, any>
    expect((evalBody.messages as Array<Record<string, any>>)[0].role).toBe('system')
    expect(goal.updateGoal).toHaveBeenCalledWith('s1', expect.objectContaining({
      status: 'achieved',
      conclusion: 'all tests pass',
    }))
    const card = session.messages.find((m) => m.goalEvent)
    expect(card?.goalEvent).toMatchObject({ verdict: 'achieved', reason: 'all tests pass' })
  })

  it('评估器判定 in_progress：注入续跑消息后自动继续，直至达成', async () => {
    const { ports, model, goal, session } = makePorts({
      goalState: activeGoal,
      turns: [
        textTurn('attempting'),
        textTurn('{"verdict":"in_progress","reason":"keep going"}'),
        textTurn('more work'),
        textTurn('{"verdict":"achieved","reason":"done now"}'),
      ],
    })
    await runLoop(ports, { taskMode: 'goal' })
    expect(model.stream).toHaveBeenCalledTimes(4) // 主1 + 评估1 + 主2 + 评估2
    // 续跑引导作为 user 消息入库（初始消息不经过 addMessage）
    expect(session.messages.some((m) => m.role === 'user')).toBe(true)
    expect(goal.updateGoal).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      status: 'achieved',
      conclusion: 'done now',
    }))
    const cards = session.messages.filter((m) => m.goalEvent)
    expect(cards.at(-1)!.goalEvent).toMatchObject({ verdict: 'achieved' })
  })

  it('[GOAL_COMPLETE] 快速通道：跳过评估器直接达成', async () => {
    const { ports, model, goal, session } = makePorts({
      goalState: activeGoal,
      turns: [textTurn('final report [GOAL_COMPLETE]')],
    })
    await runLoop(ports, { taskMode: 'goal' })
    expect(model.stream).toHaveBeenCalledTimes(1) // 不跑评估器
    expect(goal.updateGoal).toHaveBeenCalledWith('s1', expect.objectContaining({
      status: 'achieved',
    }))
    // 完成标记从展示内容剥离
    const finalAssistant = session.messages.find((m) => m.role === 'assistant')!
    expect(finalAssistant.content).toBe('final report')
    expect(session.messages.some((m) => m.goalEvent?.verdict === 'achieved')).toBe(true)
  })
})

/**
 * Agent 动作的审批打扰次数（端到端跑真循环）。
 *
 * 这是用户实际投诉的那件事：「每一步都要弹窗」。一个典型浏览任务是
 * navigate → snapshot → click → type → click，用真循环跑一遍并数 confirm 调用次数，
 * 比任何设计注释都有说服力。
 */
describe('runReactLoop · Agent 动作审批粒度', () => {
  const BROWSER_SETTINGS = { browserUseEnabled: true, computerUseEnabled: false, approvalMode: 'auto' } as const

  /** 一次典型任务：3 个写动作 + 2 个只读动作交错 */
  const browserTask = () => [
    toolTurn('browser_navigate', { url: 'https://example.com' }, 'c1'),
    toolTurn('browser_snapshot', {}, 'c2'),
    toolTurn('browser_click', { ref: 'e1' }, 'c3'),
    toolTurn('browser_snapshot', {}, 'c4'),
    toolTurn('browser_type', { ref: 'e2', text: 'hello' }, 'c5'),
    toolTurn('browser_click', { ref: 'e3' }, 'c6'),
    textTurn('done'),
  ]

  it('选「本会话始终允许」→ 整个任务只弹一次，五个动作全部执行', async () => {
    const { ports, permission, tools } = makePorts({ settings: BROWSER_SETTINGS, turns: browserTask() })
    permission.confirm.mockResolvedValue({ approved: true, scope: 'session' })
    await runLoop(ports)
    expect(permission.confirm).toHaveBeenCalledTimes(1)
    const executed = vi.mocked(tools.execute).mock.calls.map((c) => c[0])
    expect(executed).toEqual([
      'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_snapshot', 'browser_type', 'browser_click',
    ])
  })

  it('只读动作一次都不问（截图 / 读页面 / 纯导航）', async () => {
    const { ports, permission, tools } = makePorts({
      settings: BROWSER_SETTINGS,
      turns: [
        toolTurn('browser_navigate', { url: 'https://example.com' }, 'c1'),
        toolTurn('browser_snapshot', {}, 'c2'),
        toolTurn('browser_screenshot', {}, 'c3'),
        toolTurn('browser_evaluate', { expression: 'document.title' }, 'c4'),
        toolTurn('browser_wait', { selector: '.done' }, 'c5'),
        textTurn('done'),
      ],
    })
    await runLoop(ports)
    // 整个任务零打扰
    expect(permission.confirm).not.toHaveBeenCalled()
    expect(vi.mocked(tools.execute)).toHaveBeenCalledTimes(5)
  })

  it('选「允许一次」→ 只放行那一个动作，下一个写动作重新问（这是用户明确选择的行为）', async () => {
    const { ports, permission, tools } = makePorts({ settings: BROWSER_SETTINGS, turns: browserTask() })
    permission.confirm.mockResolvedValue({ approved: true, scope: 'once' })
    await runLoop(ports)
    // 3 个写动作 → 3 次询问；2 个只读动作不问
    expect(permission.confirm).toHaveBeenCalledTimes(3)
    expect(vi.mocked(tools.execute).mock.calls.map((c) => c[0])).toContain('browser_type')
  })

  it('拒绝后动作不执行，且不留下会话级放行（下一轮还会再问）', async () => {
    const { ports, permission, tools } = makePorts({ settings: BROWSER_SETTINGS, turns: browserTask() })
    permission.confirm.mockResolvedValue({ approved: false, scope: 'once' })
    await runLoop(ports)
    const executed = vi.mocked(tools.execute).mock.calls.map((c) => c[0])
    expect(executed).not.toContain('browser_click')
    expect(executed).not.toContain('browser_type')
    // 只读部分照常
    expect(executed).toContain('browser_snapshot')
  })

  it('能力开关关着 → 一次都不问，全部拒绝', async () => {
    const { ports, permission, tools } = makePorts({
      settings: { browserUseEnabled: false, approvalMode: 'auto' },
      turns: browserTask(),
    })
    await runLoop(ports)
    expect(permission.confirm).not.toHaveBeenCalled()
    const executed = vi.mocked(tools.execute).mock.calls.map((c) => c[0])
    expect(executed).not.toContain('browser_click')
  })

  it('桌面操控同样只弹一次', async () => {
    const { ports, permission, tools } = makePorts({
      settings: { browserUseEnabled: false, computerUseEnabled: true, approvalMode: 'auto' },
      turns: [
        toolTurn('computer_screenshot', {}, 'c1'),
        toolTurn('computer_click', { x: 10, y: 20 }, 'c2'),
        toolTurn('computer_type', { text: 'hi' }, 'c3'),
        toolTurn('computer_key', { key: 'Enter' }, 'c4'),
        textTurn('done'),
      ],
    })
    permission.confirm.mockResolvedValue({ approved: true, scope: 'session' })
    await runLoop(ports)
    expect(permission.confirm).toHaveBeenCalledTimes(1)
    expect(vi.mocked(tools.execute).mock.calls.map((c) => c[0])).toEqual([
      'computer_screenshot', 'computer_click', 'computer_type', 'computer_key',
    ])
  })

  it('审批档位 full → 一次都不问（用户已声明完全信任）', async () => {
    const { ports, permission, tools } = makePorts({
      settings: { browserUseEnabled: true, approvalMode: 'full' },
      turns: browserTask(),
    })
    await runLoop(ports)
    expect(permission.confirm).not.toHaveBeenCalled()
    expect(vi.mocked(tools.execute).mock.calls.map((c) => c[0])).toContain('browser_type')
  })
})

/**
 * 轮次上限收尾路径（用户实测：「AI 执行到后面，系统突然发条指令让它停下来」）
 *
 * 那条指令就是 MAX_STEPS_MESSAGE。问题不在「到限额」本身，而在它被当成一条
 * role:'user' 的真实用户消息**持久化**了（原 `ports.store.addMessage(sessionId, wrapMsg)`）：
 *   1. 用户在对话记录里看到一条自己没发过的指令；
 *   2. 更糟的是下一次运行会把这坨历史从库里读出来喂给模型 —— 模型读到的是
 *      「用户刚要求我立刻总结、不要调工具」，于是之后每轮都被幽灵指令压着不干活。
 *      一次到限额会持续污染这个会话的后面所有轮次。
 *
 * 正确做法参照同文件 goal 模式（addGoalCard + collapseIntermediateMessages + return）：
 * 终止状态走 UI 状态，不伪装成用户输入。收尾指令只进本轮内存。
 */
describe('runReactLoop · 轮次上限收尾', () => {
  const MAX_STEPS_MARKER = 'Maximum tool-call turns reached'

  it('跑到上限时，收尾指令绝不进持久化存储', async () => {
    // 600 轮一直要工具，必然撞上限；第 601 轮给纯文本收尾
    const turns: Turn[] = Array.from({ length: 600 }, (_, i) => toolTurn('read_file', { path: `f${i}.txt` }, `tc${i}`))
    turns.push(textTurn('done'))
    const { ports, addMessage, session } = makePorts({ turns })

    const ctx = new SessionContext(ports.sessionId)
    await runReactLoop(ports, ctx, [userMsg()], new AbortController(), undefined)

    const polluted = session.messages.filter(
      (m) => m.role === 'user' && m.content.includes(MAX_STEPS_MARKER),
    )
    expect(polluted, '不该有任何假用户消息落库').toEqual([])
    expect(addMessage).not.toHaveBeenCalledWith('s1', expect.objectContaining({
      role: 'user',
      content: expect.stringContaining(MAX_STEPS_MARKER),
    }))
  }, 120_000)

  it('收尾指令仍作为「本轮输入」交给模型（不能连总结的机会都不给）', async () => {
    const turns: Turn[] = Array.from({ length: 600 }, (_, i) => toolTurn('read_file', { path: `f${i}.txt` }, `tc${i}`))
    turns.push(textTurn('final summary'))
    const { ports, model } = makePorts({ turns })

    const ctx = new SessionContext(ports.sessionId)
    await runReactLoop(ports, ctx, [userMsg()], new AbortController(), undefined)

    const bodies = vi.mocked(model.stream).mock.calls.map((c) => c[0] as { messages?: unknown })
    expect(JSON.stringify(bodies.at(-1)?.messages ?? [])).toContain(MAX_STEPS_MARKER)
  }, 120_000)

  it('上限足够高：150 轮不会被掐断（旧的 100 正好卡在这类任务上）', async () => {
    const turns: Turn[] = Array.from({ length: 150 }, (_, i) => toolTurn('read_file', { path: `f${i}.txt` }, `tc${i}`))
    turns.push(textTurn('still working'))
    const { ports, tools, model } = makePorts({ turns })

    const ctx = new SessionContext(ports.sessionId)
    await runReactLoop(ports, ctx, [userMsg()], new AbortController(), undefined)

    expect(vi.mocked(tools.execute), '150 轮都该真的执行').toHaveBeenCalledTimes(150)
    const bodies = vi.mocked(model.stream).mock.calls.map((c) => c[0] as { messages?: unknown })
    expect(JSON.stringify(bodies.at(-1)?.messages ?? [])).not.toContain(MAX_STEPS_MARKER)
  }, 120_000)

  it('源码层面：统一循环的收尾指令只进内存对话，不进任何 UI 轨迹', async () => {
    const fs = await import('fs')
    const src = fs.readFileSync(new URL('../src/agent-core/loop.ts', import.meta.url), 'utf8')
    const block = src.slice(
      src.indexOf('轮次上限收尾：工具执行轮数用尽后'),
      src.indexOf('const results: ToolResult[] = []'),
    )
    // 收尾指令注入 conversationMessages（仅 API 可见），绝不走 sink——
    // store.addMessage / appendSubAgentMessage 都会让它变成一条可持久化的用户消息
    expect(block).toContain('MAX_STEPS_MESSAGE')
    expect(block).toContain('conversationMessages.push')
    expect(block).not.toMatch(/sink\.add\([^)]*MAX_STEPS/)
    expect(block).not.toMatch(/addMessage\([^)]*MAX_STEPS/)
  })
})
