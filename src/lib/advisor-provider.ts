import type { ModelProvider } from '../types/agent'
import type { AdvisorModelPort } from '../agent-core/advisor'
import { requiresApiKey } from './provider-catalog'

export interface AdvisorSelection {
  providerId: string
  modelId: string
}

export function canUseAdvisorProvider(provider: ModelProvider, jouleUnlocked: boolean): boolean {
  if (!provider.models.length || (provider.id === 'joule' && !jouleUnlocked)) return false
  try {
    const { protocol } = new URL(provider.baseUrl)
    return (protocol === 'https:' || protocol === 'http:') &&
      (Boolean(provider.apiKey.trim()) || !requiresApiKey(provider.baseUrl, provider.presetId))
  } catch {
    return false
  }
}

export function createAdvisorModelPort(
  providers: readonly ModelProvider[],
  selection: AdvisorSelection | undefined,
  jouleUnlocked: boolean,
  stream: (provider: ModelProvider, body: unknown, signal: AbortSignal) => Promise<AsyncIterable<string>>,
  enableThinking = false,
): AdvisorModelPort | undefined {
  if (!selection) return undefined
  const provider = providers.find(({ id }) => id === selection.providerId)
  if (!provider || !canUseAdvisorProvider(provider, jouleUnlocked)) return undefined
  const model = provider.models.find(({ id }) => id === selection.modelId)
  if (!model) return undefined
  const thinking = model.thinkingAlwaysOn === true || (enableThinking && model.supportsThinking !== false)
  const reasoningEffort = model.reasoningEffort && model.reasoningEfforts?.includes(model.reasoningEffort)
    ? model.reasoningEffort
    : model.reasoningEfforts?.[0]
  return {
    providerId: provider.id,
    model: model.id,
    apiCompat: provider.apiCompat,
    maxInputTokens: model.maxInputTokens,
    maxOutputTokens: model.maxTokens,
    thinkingStyle: model.thinkingStyle,
    thinking,
    reasoningEffort: thinking ? reasoningEffort : undefined,
    temperature: model.temperature,
    stream: (body, signal) => stream(provider, body, signal),
  }
}
