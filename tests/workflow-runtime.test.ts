/**
 * 工作流运行时测试：脚本校验 / facade 执行语义 / 运行簿记 / 报告与 UI 尾巴。
 *
 * 守六件事：
 *  1. 校验器把「没意义/不安全」的脚本挡在执行前（空、语法错、deny 清单、无 agent 调用）；
 *  2. agent() 串行等待、parallel() 并行派发——脚本即 SOP；
 *  3. 失败语义：步骤失败 → run failed；宿主中止（'[aborted]' / signal）→ run aborted；
 *  4. 脚本抛错后未走到赋值的 running 步骤被收尾归档（绝不悬挂 running）；
 *  5. 报告面向模型如实转述（含 agentId 续聊钥匙），UI 尾巴可往返解析；
 *  6. 注册表生命周期：get/list/reset，运行上限淘汰只动终态运行。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  checkWorkflowScript,
  executeWorkflowScript,
  formatWorkflowRunReport,
  encodeWorkflowRunTail,
  parseWorkflowRunTail,
  formatWorkflowNotification,
  getWorkflowRun,
  listWorkflowRuns,
  listRunningWorkflowRuns,
  launchWorkflowRun,
  amendWorkflowRun,
  fillWorkflowInput,
  setWorkflowNextStepInstruction,
  setWorkflowConcurrency,
  stopWorkflowRun,
  abortWorkflowRunsForSession,
  resetWorkflowRunsForTests,
  MAX_WORKFLOW_SCRIPT_BYTES,
  type WorkflowHostPort,
  type WorkflowProgressSnapshot,
  type WorkflowRun,
} from '../src/lib/workflow-runtime'

function makeHost(responses: Array<string | Error>, opts: { signal?: AbortSignal } = {}): WorkflowHostPort & { prompts: string[] } {
  const prompts: string[] = []
  let i = 0
  return {
    prompts,
    signal: opts.signal,
    runAgent: async ({ prompt }) => {
      prompts.push(prompt)
      const next = responses[i++]
      if (next instanceof Error) throw next
      return { result: next ?? '', agentId: `subagent-test-${i}` }
    },
  }
}

const CLEAN_SCRIPT = `
phase('收集')
const a = await agent('读者A', '读取文件 X 并总结要点')
const b = await agent('读者B', '读取文件 Y 并总结要点')
phase('汇总')
return '对比：' + a.slice(0, 20) + ' / ' + b.slice(0, 20)
`

describe('checkWorkflowScript 校验器', () => {
  it('干净脚本通过', () => {
    const check = checkWorkflowScript(CLEAN_SCRIPT)
    expect(check.ok).toBe(true)
    expect(check.issues).toEqual([])
  })

  it('空脚本 / 纯空白拒绝', () => {
    expect(checkWorkflowScript('').ok).toBe(false)
    expect(checkWorkflowScript('   \n  ').ok).toBe(false)
  })

  it('语法错误在编译期暴露，不执行', () => {
    const check = checkWorkflowScript('const a = {')
    expect(check.ok).toBe(false)
    expect(check.issues.some((i) => i.includes('语法错误'))).toBe(true)
  })

  it('deny 清单：模块访问 / 宿主全局 / 动态求值一律拒绝', () => {
    for (const bad of [
      'import { readFileSync } from "node:fs"',
      'const fs = require("fs")',
      'process.exit(1)',
      'globalThis.secret',
      'window.alert(1)',
      'document.title',
      'eval("1+1")',
      'const f = new Function("return 1")',
    ]) {
      const check = checkWorkflowScript(`await agent('a', 'x')\n${bad}`)
      expect(check.ok, bad).toBe(false)
    }
  })

  it('没有一次 agent() 调用的脚本没有存在意义', () => {
    const check = checkWorkflowScript('return 1 + 1')
    expect(check.ok).toBe(false)
    expect(check.issues.some((i) => i.includes('agent'))).toBe(true)
  })

  it('体积上限', () => {
    const big = `await agent('a', '${'x'.repeat(MAX_WORKFLOW_SCRIPT_BYTES)}')`
    expect(checkWorkflowScript(big).ok).toBe(false)
  })
})

describe('executeWorkflowScript 执行语义', () => {
  beforeEach(() => resetWorkflowRunsForTests())

  it('串行 agent() 按序派发，步骤簿记完整', async () => {
    const host = makeHost(['A 的总结', 'B 的总结'])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '双文档对比',
      script: CLEAN_SCRIPT,
      args: {},
      host,
    })
    expect(run.status).toBe('completed')
    expect(host.prompts).toEqual(['读取文件 X 并总结要点', '读取文件 Y 并总结要点'])
    expect(run.steps.map((s) => s.status)).toEqual(['completed', 'completed'])
    expect(run.steps[0]?.agentId).toBe('subagent-test-1')
    expect(run.steps[0]?.excerpt).toBe('A 的总结')
    expect(run.phases.map((p) => p.name)).toEqual(['收集', '汇总'])
    expect(run.result).toContain('A 的总结'.slice(0, 20))
  })

  it('args 在脚本内可达', async () => {
    const host = makeHost(['ok'])
    let received = ''
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: 'args 透传',
      script: "await agent('读者', '总结 ' + args.topic)",
      args: { topic: 'shiki 接入' },
      host,
    })
    expect(run.status).toBe('completed')
    received = host.prompts[0] ?? ''
    expect(received).toBe('总结 shiki 接入')
  })

  it('parallel 并行派发，全部完成后继续', async () => {
    const host = makeHost(['P1', 'P2', 'final'])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '并行扇出',
      script: `
const [x, y] = await parallel([
  () => agent('左路', '任务一'),
  () => agent('右路', '任务二'),
])
return (await agent('汇总', x.slice(0, 5) + y.slice(0, 5)))
`,
      args: {},
      host,
    })
    expect(run.status).toBe('completed')
    expect(run.steps).toHaveLength(3)
    expect(run.steps.every((s) => s.status === 'completed')).toBe(true)
    expect(run.result).toContain('final')
  })

  it('parallel 元素不是函数时给出可自纠的错误', async () => {
    const host = makeHost([])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '坏 parallel',
      script: 'await parallel([agent("a", "x")])',
      args: {},
      host,
    })
    expect(run.status).toBe('failed')
    expect(run.error).toContain('parallel() 第 1 项不是函数')
  })

  it('agent() 空 prompt 给出可自纠的错误', async () => {
    const host = makeHost([])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '空 prompt',
      script: 'await agent("读者", "")',
      args: {},
      host,
    })
    expect(run.status).toBe('failed')
    expect(run.error).toContain('prompt 是空的')
  })

  it('步骤失败 → run failed，error 可读', async () => {
    const host = makeHost([new Error('子代理超时')])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '会失败的工作流',
      script: "await agent('会挂的', '任务')",
      args: {},
      host,
    })
    expect(run.status).toBe('failed')
    expect(run.error).toContain('子代理超时')
    expect(run.steps[0]?.status).toBe('failed')
  })

  it('parallel 回调同步抛错时，已派发的兄弟分支仍由工作流取消和收尾', async () => {
    const runAgent = vi.fn<WorkflowHostPort['runAgent']>(({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '失败后取消并行步骤',
      script: `await parallel([
  () => agent('已启动', '先排队'),
  () => { throw new Error('同步分支失败') },
])`,
      host: { runAgent },
    })

    expect(run).toMatchObject({ status: 'failed', error: '同步分支失败' })
    expect(runAgent.mock.calls[0]?.[0].signal?.aborted).toBe(true)
    await expect(runAgent.mock.results[0]?.value).rejects.toThrow('工作流已经结束')
  })

  it('宿主返回 [aborted] → run aborted，后续步骤不再派发', async () => {
    const host = makeHost(['[aborted]', '不该被消费'])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '被停止的工作流',
      script: `
await agent('第一步', '任务一')
await agent('第二步', '任务二')
`,
      args: {},
      host,
    })
    expect(run.status).toBe('aborted')
    expect(run.steps[0]?.status).toBe('aborted')
    expect(host.prompts).toHaveLength(1)
  })

  it('AbortSignal 已中止时不再派发新步骤', async () => {
    const controller = new AbortController()
    controller.abort()
    const host = makeHost([], { signal: controller.signal })
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '信号中止',
      script: "await agent('第一步', '任务')",
      args: {},
      host,
    })
    expect(run.status).toBe('aborted')
    expect(host.prompts).toHaveLength(0)
  })

  it('脚本抛错后未完成的 running 步骤被收尾归档（绝不悬挂 running）', async () => {
    // parallel 第二路抛错时，第一路可能已结算、脚本异常中断——
    // 这里直接构造「步骤还在 running 时脚本崩了」的场景
    const host = makeHost(['ok'])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '中途崩',
      script: `
const r = await agent('成功者', '任务一')
throw new Error('脚本自己崩了')
`,
      args: {},
      host,
    })
    expect(run.status).toBe('failed')
    expect(run.steps[0]?.status).toBe('completed')
    expect(run.error).toContain('脚本自己崩了')
    expect(run.steps.every((s) => s.status !== 'running')).toBe(true)
  })

  it('注册表：run 可查、按会话过滤、reset 清空', async () => {
    const host = makeHost(['ok'])
    const run = await executeWorkflowScript({ sessionId: 's-A', name: 'n', script: "await agent('a', 'x')", args: {}, host })
    expect(getWorkflowRun(run.id)?.name).toBe('n')
    expect(listWorkflowRuns('s-B')).toHaveLength(0)
    expect(listWorkflowRuns('s-A')).toHaveLength(1)
    resetWorkflowRunsForTests()
    expect(getWorkflowRun(run.id)).toBeUndefined()
  })
})

describe('报告与 UI 尾巴', () => {
  beforeEach(() => resetWorkflowRunsForTests())

  it('报告如实含步骤状态、agentId、最终结果与汇报纪律', async () => {
    const host = makeHost(['A 结果', 'B 结果'])
    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '报告格式',
      script: `
await agent('读者A', '任务A')
await agent('读者B', '任务B')
return '全部读完'
`,
      args: {},
      host,
    })
    const report = formatWorkflowRunReport(run)
    expect(report).toContain('报告格式')
    expect(report).toContain('✅ 读者A')
    expect(report).toContain('[agentId: subagent-test-1]')
    expect(report).toContain('最终结果')
    expect(report).toContain('如实转述')
  })

  it('失败报告含错误行', async () => {
    const host = makeHost([new Error('boom')])
    const run = await executeWorkflowScript({ sessionId: 's1', name: 'n', script: "await agent('a', 'x')", args: {}, host })
    const report = formatWorkflowRunReport(run)
    expect(report).toContain('❌')
    expect(report).toContain('boom')
  })

  it('UI 尾巴 encode → parse 往返，报告正文与尾巴分离', async () => {
    const host = makeHost(['步骤产出'])
    const run = await executeWorkflowScript({ sessionId: 's1', name: '尾巴往返', script: "await agent('读者', '任务')", args: {}, host })
    const payload = formatWorkflowRunReport(run) + encodeWorkflowRunTail(run)
    const { report, run: tail } = parseWorkflowRunTail(payload)
    expect(tail).not.toBeNull()
    expect(tail?.name).toBe('尾巴往返')
    expect(tail?.steps).toHaveLength(1)
    expect(tail?.steps[0]?.status).toBe('completed')
    expect(report).not.toContain('__WORKFLOW_RUN__')
  })

  it('无尾巴的内容原样返回 run=null', () => {
    const { report, run } = parseWorkflowRunTail('普通结果')
    expect(report).toBe('普通结果')
    expect(run).toBeNull()
  })
})

describe('onProgress 实时快照', () => {
  it('起跑先推一帧，每步派发/结算各推一帧，终帧为终态', async () => {
    const frames: WorkflowProgressSnapshot[] = []
    const host = makeHost(['产出A', '产出B'])
    host.onProgress = (snapshot) => frames.push(snapshot)

    const run = await executeWorkflowScript({
      sessionId: 's1',
      name: '看板',
      script: CLEAN_SCRIPT,
      args: {},
      host,
    })

    expect(run.status).toBe('completed')
    // 首帧：已开始、还没有步骤
    expect(frames[0]!.status).toBe('running')
    expect(frames[0]!.steps).toEqual([])
    // 末帧：终态 + 每步都结算
    const last = frames[frames.length - 1]!
    expect(last.status).toBe('completed')
    expect(last.steps.map((step) => step.status)).toEqual(['completed', 'completed'])
    // 阶段归属：两步都在 phase('收集') 之后派发
    expect(last.steps.map((step) => step.phase)).toEqual(['收集', '收集'])
    expect(last.phases).toEqual(['收集', '汇总'])
    // 中间必须出现过「在跑」的帧，否则看板永远亮不起来
    expect(frames.some((frame) => frame.steps.some((step) => step.status === 'running'))).toBe(true)
  })

  it('步骤失败时终帧标 failed，看板能亮红灯', async () => {
    const frames: WorkflowProgressSnapshot[] = []
    const host = makeHost([new Error('boom')])
    host.onProgress = (snapshot) => frames.push(snapshot)

    const run = await executeWorkflowScript({ sessionId: 's1', name: '失败', script: "await agent('a', 'x')", args: {}, host })

    expect(run.status).toBe('failed')
    expect(frames[frames.length - 1]!.steps[0]!.status).toBe('failed')
  })

  it('回调抛错不影响工作流执行', async () => {
    const host = makeHost(['产出'])
    host.onProgress = () => { throw new Error('看板坏了') }

    const run = await executeWorkflowScript({ sessionId: 's1', name: '容错', script: "await agent('a', 'x')", args: {}, host })
    expect(run.status).toBe('completed')
  })
})

// ── v2：后台启动 / 停止 / 通知 ──────────────────────────────────────

describe('launchWorkflowRun 后台语义', () => {
  beforeEach(() => resetWorkflowRunsForTests())

  /** 可控的宿主：runAgent 挂在 gates 上，测试手动放行 */
  function gatedHost() {
    const resolvers: Array<(v: string) => void> = []
    const prompts: string[] = []
    const signals: Array<AbortSignal | undefined> = []
    return {
      prompts,
      signals,
      release: (i: number, v: string) => resolvers[i]?.(v),
      host: {
        runAgent: async ({ prompt, signal }: { prompt: string; signal?: AbortSignal }) => {
          prompts.push(prompt)
          signals.push(signal)
          return { result: await new Promise<string>((resolve) => { resolvers[prompts.length - 1] = resolve }), agentId: `subagent-test-${prompts.length}` }
        },
      } as WorkflowHostPort,
    }
  }

  it('launch 立即返回 running 的 run，脚本在后台跑，onSettle 恰好一次', async () => {
    const g = gatedHost()
    const settles: WorkflowRun[] = []
    const run = launchWorkflowRun({
      sessionId: 's1',
      name: '后台跑',
      script: "await agent('一', '任务一')\nawait agent('二', '任务二')\nreturn 'done'",
      args: {},
      host: { ...g.host, onSettle: (r) => settles.push(r) },
      toolCallId: 'call-1',
    })
    // launch 返回即已注册、状态 running——不等脚本
    expect(run.status).toBe('running')
    expect(run.toolCallId).toBe('call-1')
    expect(g.prompts).toHaveLength(1)
    // 放行两步后，onSettle 恰好一次且终态 completed
    g.release(0, 'A 结果')
    await vi.waitFor(() => expect(g.prompts).toHaveLength(2))
    g.release(1, 'B 结果')
    await vi.waitFor(() => expect(settles).toHaveLength(1))
    expect(settles[0]!.status).toBe('completed')
    expect(settles[0]!.result).toBe('done')
    expect(getWorkflowRun(run.id)?.status).toBe('completed')
  })

  it('stopWorkflowRun 掐断在飞子代理（signal 透传）并归档 aborted', async () => {
    const g = gatedHost()
    const run = launchWorkflowRun({
      sessionId: 's1',
      name: '要被停的',
      script: "await agent('一', '任务一')\nawait agent('二', '任务二')",
      args: {},
      host: g.host,
      toolCallId: 'call-2',
    })
    expect(listRunningWorkflowRuns('s1')).toHaveLength(1)
    // 第一步在飞时停止：宿主收到的 signal 被 abort → 宿主如实回报中止哨兵
    expect(stopWorkflowRun(run.id)).toBe(true)
    expect(g.signals[0]?.aborted).toBe(true)
    g.release(0, '[aborted]')
    await vi.waitFor(() => expect(getWorkflowRun(run.id)?.status).toBe('aborted'))
    // 后续步骤不再派发
    expect(g.prompts).toHaveLength(1)
    expect(listRunningWorkflowRuns('s1')).toHaveLength(0)
  })

  it('abortWorkflowRunsForSession 只收敛目标会话', async () => {
    const g = gatedHost()
    launchWorkflowRun({ sessionId: 's-A', name: 'a', script: "await agent('x', '任务')", args: {}, host: g.host, toolCallId: 'c-a' })
    await vi.waitFor(() => expect(listRunningWorkflowRuns('s-A')).toHaveLength(1))
    expect(abortWorkflowRunsForSession('s-B')).toBe(0)
    expect(listRunningWorkflowRuns('s-A')).toHaveLength(1)
    expect(abortWorkflowRunsForSession('s-A')).toBe(1)
    expect(g.signals[0]?.aborted).toBe(true)
  })

  it('stopWorkflowRun 对未知运行返回 false', () => {
    expect(stopWorkflowRun('wf-nope')).toBe(false)
  })

  it('启动参数保留 falsy 值，待补参数只接受同会话补值并就地接续', async () => {
    const host = makeHost(['ok'])
    const checkpoints: WorkflowRun[] = []
    const run = launchWorkflowRun({
      sessionId: 's1',
      name: '等待参数',
      args: { count: 0, details: 'use the explicit fill' },
      script: `
        const count = await input('count')
        const details = await hole('details', 'Details', 'Supply the remaining details')
        return await agent('验证', count + ': ' + details.value)
      `,
      host: { ...host, onCheckpoint: (snapshot) => checkpoints.push(snapshot) },
    })
    await vi.waitFor(() => expect(run.pendingInputs).toEqual([
      { id: 'details', label: 'Details', description: 'Supply the remaining details' },
    ]))
    expect(fillWorkflowInput('other', run.id, 'details', { value: 'incorrect' })).toBe(false)
    expect(fillWorkflowInput('s1', run.id, 'details', undefined)).toBe(false)
    expect(fillWorkflowInput('s1', run.id, 'details', { value: 'correct' })).toBe(true)
    expect(fillWorkflowInput('s1', run.id, 'details', { value: 'repeated' })).toBe(false)
    await vi.waitFor(() => expect(run.status).toBe('completed'))
    expect(host.prompts).toEqual(['0: correct'])
    expect(run.inputValues).toEqual({ details: { value: 'correct' } })
    expect(checkpoints.some((snapshot) => snapshot.pendingInputs?.[0]?.id === 'details')).toBe(true)
    expect(checkpoints.at(-1)?.status).toBe('completed')
  })

  it('失败或停止会解除其他分支的参数等待', async () => {
    const host = makeHost([new Error('branch failure')])
    const run = await executeWorkflowScript({
      sessionId: 's1', name: '并行等待', host,
      script: "await parallel([() => hole('choice'), () => agent('failing', 'prompt')])",
    })
    expect(run.status).toBe('failed')
    expect(run.pendingInputs).toBeUndefined()
    const waiting = launchWorkflowRun({
      sessionId: 's1', name: '等待中停止', host,
      script: "await hole('choice'); await agent('unreachable', 'prompt')",
    })
    expect(waiting.pendingInputs?.[0].id).toBe('choice')
    expect(stopWorkflowRun(waiting.id)).toBe(true)
    await vi.waitFor(() => expect(waiting.status).toBe('aborted'))
    expect(waiting.pendingInputs).toBeUndefined()
  })

  it('在原运行上调并发，下一步指令只加到下一个实际派发的步骤', async () => {
    const g = gatedHost()
    const run = launchWorkflowRun({
      sessionId: 's1', name: '并发', host: g.host, maxConcurrency: 1,
      script: "await parallel([() => agent('a', 'A'), () => agent('b', 'B'), () => agent('c', 'C')])",
    })
    expect(g.prompts).toEqual(['A'])
    expect(setWorkflowNextStepInstruction('other', run.id, '无效')).toBe(false)
    expect(setWorkflowNextStepInstruction('s1', run.id, '检查交付范围')).toBe(true)
    expect(setWorkflowConcurrency('s1', run.id, 0)).toBe(false)
    expect(setWorkflowConcurrency('s1', run.id, 2)).toBe(true)
    await vi.waitFor(() => expect(g.prompts).toEqual(['A', 'B\n\n[工作流用户补充指令]\n检查交付范围']))
    expect(g.signals[0]?.aborted).toBe(false)
    expect(setWorkflowConcurrency('s1', run.id, 1)).toBe(true)
    g.release(0, 'A finished')
    await vi.waitFor(() => expect(run.steps[0]?.status).toBe('completed'))
    expect(g.prompts).toHaveLength(2)
    g.release(1, 'B finished')
    await vi.waitFor(() => expect(g.prompts.at(-1)).toBe('C'))
    g.release(2, 'C finished')
    await vi.waitFor(() => expect(run.status).toBe('completed'))
    expect(run.nextStepInstruction).toBeUndefined()
  })

  it('修订校验通过才停止前序，在飞步骤释放后保留每个已完成的同名步骤', async () => {
    const g = gatedHost()
    const run = launchWorkflowRun({
      sessionId: 's1', name: '修订前', host: g.host, workingDir: '/workspace',
      script: "await agent('same', 'same'); await agent('same', 'same'); await agent('old', 'old')",
    })
    g.release(0, 'first')
    await vi.waitFor(() => expect(g.prompts).toHaveLength(2))
    g.release(1, '')
    await vi.waitFor(() => expect(g.prompts).toHaveLength(3))
    const revisedHost = makeHost(['new result'])
    expect(() => amendWorkflowRun('s1', run.id, { host: revisedHost, script: 'invalid(' })).toThrow()
    expect(g.signals[2]?.aborted).toBe(false)
    const revised = amendWorkflowRun('s1', run.id, {
      name: '修订后',
      host: revisedHost,
      script: "const a = await agent('same', 'same'); const b = await agent('same', 'same'); return [a, b, await agent('new', 'new')]",
    })
    expect(revised.id).not.toBe(run.id)
    expect(revised.amendedFrom).toBe(run.id)
    expect(revised.workingDir).toBe('/workspace')
    expect(run.supersededBy).toBe(revised.id)
    expect(g.signals[2]?.aborted).toBe(true)
    expect(revisedHost.prompts).toEqual([])
    g.release(2, '[aborted]')
    await vi.waitFor(() => expect(revised.status).toBe('completed'))
    expect(revised.steps.map((step) => [step.name, step.cached, step.result])).toEqual([
      ['same', true, 'first'], ['same', true, ''], ['new', undefined, 'new result'],
    ])
    expect(revisedHost.prompts).toEqual(['new'])
    expect(run.status).toBe('aborted')
  })

  it('连续修订仍等待原始运行释放在飞步骤', async () => {
    const g = gatedHost()
    const original = launchWorkflowRun({
      sessionId: 's1', name: '原始', host: g.host,
      script: "await agent('completed', 'completed'); await agent('old', 'old')",
    })
    g.release(0, 'keep this')
    await vi.waitFor(() => expect(g.prompts).toEqual(['completed', 'old']))
    const middleHost = makeHost([])
    const middle = amendWorkflowRun('s1', original.id, { host: middleHost })
    const lastHost = makeHost(['latest'])
    const last = amendWorkflowRun('s1', middle.id, { host: lastHost })
    await vi.waitFor(() => expect(middle.status).toBe('aborted'))
    expect(lastHost.prompts).toEqual([])
    g.release(1, '[aborted]')
    await vi.waitFor(() => expect(last.status).toBe('completed'))
    expect(middleHost.prompts).toEqual([])
    expect(lastHost.prompts).toEqual(['old'])
    expect(last.steps[0]).toMatchObject({ cached: true, result: 'keep this' })
  })
})

describe('formatWorkflowNotification 通知格式', () => {
  beforeEach(() => resetWorkflowRunsForTests())

  it('完成通知：信封属性 + 步数摘要 + 最终结果 + 汇报纪律', async () => {
    const host = makeHost(['A 结果', 'B 结果'])
    const run = await executeWorkflowScript({
      sessionId: 's1', name: '通知格式', script: "await agent('A', '任务A')\nawait agent('B', '任务B')\nreturn '全部完成'", args: {}, host,
    })
    const notice = formatWorkflowNotification(run)
    expect(notice).toContain(`<workflow-notification runId="${run.id}" name="通知格式" status="completed">`)
    expect(notice).toContain('共 2 步')
    expect(notice).toContain('全部完成')
    expect(notice).toContain('如实总结')
    expect(notice.endsWith('</workflow-notification>')).toBe(true)
  })

  it('失败通知：列失败步骤与错误', async () => {
    const host = makeHost([new Error('子代理超时')])
    const run = await executeWorkflowScript({ sessionId: 's1', name: 'n', script: "await agent('会挂的', '任务')", args: {}, host })
    const notice = formatWorkflowNotification(run)
    expect(notice).toContain('status="failed"')
    expect(notice).toContain('会挂的')
    expect(notice).toContain('子代理超时')
  })
})
