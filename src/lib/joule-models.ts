import type { JouleModel, JoulePlan, JouleStatus, JouleSubscription } from '../types/joule'
import type { ProviderModel } from '../types/agent'
import { DEFAULT_MAX_INPUT_TOKENS } from './context-usage'

/** Only prefer models that the account's live catalog actually exposes. */
export function defaultJouleModelId(models: Pick<ProviderModel, 'id'>[], selectedId?: string): string | undefined {
  return models.find((model) => model.id === selectedId)?.id
    ?? models.find((model) => model.id === 'deepseek-v4.1-flash')?.id
    ?? models[0]?.id
}

/** Keep welcome setup and the composer on the same existing subscription gate. */
export function canSelectJouleModel(
  account: { plan: JoulePlan | null; subscription: JouleSubscription | null; status: JouleStatus },
  now = Date.now(),
): boolean {
  return !!account.plan && (account.subscription?.expiresAt ?? 0) > now
    && account.status !== 'unlinked' && account.status !== 'expired' && account.status !== 'needs_reauth'
}

/** 老版 Joule 将未知窗口的默认输入、输出都写进模型，未标记来源。只迁移这组旧默认值。 */
export function migrateJouleInputBudget(model: ProviderModel): ProviderModel {
  if (model.maxInputTokensAuto === undefined && model.maxInputTokens === 120_000 && model.maxTokens === 16_000) {
    return { ...model, maxInputTokens: DEFAULT_MAX_INPUT_TOKENS, maxInputTokensAuto: true }
  }
  return model
}

/**
 * Joule 目录模型 → ClerkBox ProviderModel。
 * 服务端目录是新增/删除的唯一事实来源；用户手动改过的模型参数（label / 温度 /
 * 上下文预算 / 输出上限）保留，不被每次刷新覆盖。
 *
 * 思考能力完全来自服务端 `remote.thinking`（单一事实来源），CB 不按模型名猜；
 * 服务端未下发时沿用用户已有配置，绝不擅自套 low/medium/high。
 */
export function mergeJouleModels(existing: ProviderModel[], fetched: JouleModel[]): ProviderModel[] {
  const byId = new Map(existing.map((model) => [model.id, migrateJouleInputBudget(model)]))
  return fetched.map((remote) => {
    const prior = byId.get(remote.id)
    const maxInputTokensAuto = prior?.maxInputTokens == null || prior.maxInputTokensAuto === true
    const remoteThinking = remote.thinking
    const reasoningEfforts = remoteThinking
      ? [...remoteThinking.efforts]
      : (prior?.reasoningEfforts ?? [])
    const reasoningEffort = prior?.reasoningEffort && reasoningEfforts.includes(prior.reasoningEffort)
      ? prior.reasoningEffort
      : remoteThinking?.defaultEffort ?? reasoningEfforts[0]
    const thinkingAlwaysOn = remoteThinking?.alwaysOn ?? prior?.thinkingAlwaysOn
    return {
      id: remote.id,
      label: prior?.label ?? (remote.displayName && remote.displayName !== remote.id ? remote.displayName : undefined),
      // 始终开启思考的模型不允许被旧设置关掉；可关闭的模型尊重用户显式关闭
      supportsThinking: thinkingAlwaysOn
        ? true
        : (prior?.supportsThinking === false ? false : true),
      thinkingAlwaysOn,
      supportsImages: prior?.supportsImages,
      thinkingStyle: remoteThinking?.style ?? prior?.thinkingStyle ?? 'enable',
      reasoningEfforts,
      reasoningEffort,
      temperature: prior?.temperature,
      maxInputTokens: maxInputTokensAuto && remote.contextLength
        ? Math.max(32_000, remote.contextLength - 16_000)
        : prior?.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS,
      maxInputTokensAuto,
      maxTokens: prior?.maxTokens ?? 16000,
    }
  })
}
