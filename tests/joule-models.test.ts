import { describe, expect, it } from 'vitest'
import { canSelectJouleModel, defaultJouleModelId, mergeJouleModels } from '../src/lib/joule-models'
import type { JouleModel, JoulePlan, JouleStatus } from '../src/types/joule'
import type { ProviderModel } from '../src/types/agent'

describe('Joule default model', () => {
  const models = [{ id: 'other-model' }, { id: 'deepseek-v4.1-flash' }]

  it('prefers the real DeepSeek V4.1 Flash catalog ID without changing catalog order', () => {
    expect(defaultJouleModelId(models)).toBe('deepseek-v4.1-flash')
    expect(models.map((model) => model.id)).toEqual(['other-model', 'deepseek-v4.1-flash'])
  })

  it('preserves an existing selection and handles removed or missing catalog entries', () => {
    expect(defaultJouleModelId(models, 'other-model')).toBe('other-model')
    expect(defaultJouleModelId([{ id: 'claude-sonnet-5-5' }, ...models], 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
    expect(defaultJouleModelId(models, 'removed-model')).toBe('deepseek-v4.1-flash')
    expect(defaultJouleModelId([{ id: 'available-model' }])).toBe('available-model')
    expect(defaultJouleModelId([])).toBeUndefined()
  })
})

describe('shared Joule model selection eligibility', () => {
  const plan = { tier: 'test' } as JoulePlan
  it.each([
    [plan, 1001, 'connected', true],
    [plan, 1000, 'connected', false],
    [plan, 999, 'connected', false],
    [plan, null, 'connected', false],
    [null, 1001, 'connected', false],
    [plan, 1001, 'needs_reauth', false],
  ] as const)('checks plan, current expiry and reauthorization (%j, %s, %s)', (activePlan, expiresAt, status, expected) => {
    expect(canSelectJouleModel({
      plan: activePlan,
      subscription: expiresAt === null ? null : { tier: 'test', label: 'Test', expiresAt },
      status: status as JouleStatus,
    }, 1000)).toBe(expected)
  })
})

const remoteModel = (over: Partial<JouleModel> = {}): JouleModel => ({
  id: 'model-a',
  displayName: 'Model A',
  contextLength: null,
  est5h: 100,
  cap: 60,
  used: 5,
  remaining: 55,
  ...over,
})

describe('mergeJouleModels', () => {
  it('新模型按服务端顺序生成，displayName 写入 label，未知 context 默认 200K 输入', () => {
    const merged = mergeJouleModels([], [
      remoteModel({ id: 'b', displayName: 'Model B' }),
      remoteModel({ id: 'a', displayName: 'Model A' }),
    ])
    expect(merged.map((m) => m.id)).toEqual(['b', 'a'])
    expect(merged[0]!.label).toBe('Model B')
    expect(merged[0]!.maxInputTokens).toBe(200_000)
    expect(merged[0]!.maxTokens).toBe(16000)
    expect(merged[0]!.supportsThinking).toBe(true)
  })

  it('升级旧默认后，目录补充窗口大小时重新计算预算，手动设回 120K 则保留', () => {
    const legacy = { id: 'model-a', maxInputTokens: 120_000, maxTokens: 16_000 }
    const updated = mergeJouleModels([legacy], [remoteModel()])
    expect(updated[0]).toMatchObject({ maxInputTokens: 200_000, maxInputTokensAuto: true })
    const known = [remoteModel({ contextLength: 128_000 })]
    expect(mergeJouleModels(updated, known)[0]!.maxInputTokens).toBe(112_000)
    expect(mergeJouleModels([{ ...legacy, maxInputTokensAuto: false }], known)[0]!.maxInputTokens).toBe(120_000)
  })

  it('保留用户覆盖的模型参数，不被刷新覆盖', () => {
    const existing: ProviderModel[] = [
      {
        id: 'a',
        label: '我的别名',
        temperature: 0.2,
        maxInputTokens: 50000,
        maxTokens: 8000,
        reasoningEfforts: ['low', 'high'],
        reasoningEffort: 'high',
      },
    ]
    const merged = mergeJouleModels(existing, [remoteModel({ id: 'a', displayName: 'Model A' })])
    expect(merged[0]).toMatchObject({
      label: '我的别名',
      temperature: 0.2,
      maxInputTokens: 50000,
      maxTokens: 8000,
      reasoningEffort: 'high',
    })
  })

  it('服务端已删除的模型从本地移除', () => {
    const existing: ProviderModel[] = [{ id: 'gone', label: '旧模型' }, { id: 'a', label: 'A' }]
    const merged = mergeJouleModels(existing, [remoteModel({ id: 'a' })])
    expect(merged.map((m) => m.id)).toEqual(['a'])
  })

  it('已知 context 时预算按 context - 16000 并保底 32000', () => {
    const wide = mergeJouleModels([], [remoteModel({ contextLength: 200000 })])
    expect(wide[0]!.maxInputTokens).toBe(184000)
    const small = mergeJouleModels([], [remoteModel({ contextLength: 40000 })])
    expect(small[0]!.maxInputTokens).toBe(32000)
  })

  it('displayName 与 id 相同时不写冗余 label', () => {
    const merged = mergeJouleModels([], [remoteModel({ id: 'glm-5.3', displayName: 'glm-5.3' })])
    expect(merged[0]!.label).toBeUndefined()
  })

  it('按服务端 thinking 配置生成档位，不按模型名猜测', () => {
    const merged = mergeJouleModels([], [
      remoteModel({
        id: 'kimi-k3',
        displayName: 'Kimi K3',
        thinking: {
          style: 'effort',
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'max',
          alwaysOn: true,
        },
      }),
    ])
    expect(merged[0]).toMatchObject({
      thinkingStyle: 'effort',
      reasoningEfforts: ['low', 'high', 'max'],
      reasoningEffort: 'max',
      thinkingAlwaysOn: true,
      supportsThinking: true,
    })
  })

  it('服务端未下发 thinking 时保留本地旧配置，不套默认档位', () => {
    const existing: ProviderModel[] = [{
      id: 'unknown-model',
      thinkingStyle: 'enable',
      reasoningEfforts: ['low', 'high'],
      reasoningEffort: 'high',
      supportsThinking: true,
    }]
    const merged = mergeJouleModels(existing, [remoteModel({ id: 'unknown-model' })])
    expect(merged[0]).toMatchObject({
      thinkingStyle: 'enable',
      reasoningEfforts: ['low', 'high'],
      reasoningEffort: 'high',
    })
  })

  it('保留用户选中的合法档位，非法档位回落到服务端默认', () => {
    const keep = mergeJouleModels(
      [{ id: 'glm-5.3', reasoningEfforts: ['low', 'high', 'max'], reasoningEffort: 'high' }],
      [remoteModel({
        id: 'glm-5.3',
        thinking: { style: 'effort', efforts: ['low', 'high', 'max'], defaultEffort: 'max', alwaysOn: true },
      })],
    )
    expect(keep[0]!.reasoningEffort).toBe('high')

    const fallback = mergeJouleModels(
      [{ id: 'glm-5.3', reasoningEfforts: ['low', 'medium', 'high'], reasoningEffort: 'medium' }],
      [remoteModel({
        id: 'glm-5.3',
        thinking: { style: 'effort', efforts: ['low', 'high', 'max'], defaultEffort: 'max', alwaysOn: true },
      })],
    )
    expect(fallback[0]!.reasoningEffort).toBe('max')
  })

  it('始终开启思考的模型不能被旧设置关闭', () => {
    const merged = mergeJouleModels(
      [{ id: 'kimi-k3', supportsThinking: false }],
      [remoteModel({
        id: 'kimi-k3',
        thinking: { style: 'effort', efforts: ['low', 'high', 'max'], defaultEffort: 'max', alwaysOn: true },
      })],
    )
    expect(merged[0]!.supportsThinking).toBe(true)
    expect(merged[0]!.thinkingAlwaysOn).toBe(true)
  })
})
