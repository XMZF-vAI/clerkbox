import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProvider } from '../src/types/agent'
import type { JouleModel, JouleStateSnapshot } from '../src/types/joule'

const h = vi.hoisted(() => ({
  login: vi.fn(), refresh: vi.fn(), loadKeys: vi.fn(),
}))

vi.mock('../src/lib/shared-storage', () => ({
  sharedStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}))
vi.mock('../src/lib/ipc-client', () => ({
  isWebUIMode: false,
  ipc: {
    jouleStartLogin: h.login,
    jouleRefresh: h.refresh,
    loadApiKeys: h.loadKeys,
    jouleLogout: async () => {},
    saveApiKey: async () => {},
    removeApiKey: async () => {},
    pushAgentSettings: async () => {},
  },
}))

import { useJouleStore } from '../src/stores/joule-store'
import { hydrateProviderApiKeys, useSettingsStore } from '../src/stores/settings-store'
import { computeContextUsage, resolveInputBudget } from '../src/lib/context-usage'

const DEEPSEEK_FLASH = 'deepseek-v4.1-flash'
const catalog: JouleModel[] = ['other-model', DEEPSEEK_FLASH].map((id) => ({
  id, displayName: id, contextLength: null, est5h: 100, cap: 100, used: 0, remaining: 100,
}))
function account(overrides: Partial<JouleStateSnapshot> = {}): JouleStateSnapshot {
  return {
    status: 'connected', user: { username: 'test-user' },
    plan: { tier: 'pro', label: 'Pro', monthly: 100, w5h: 100, week: 100, conc: 1, concFree: 1, freeDaily: 0 },
    subscription: { tier: 'pro', label: 'Pro', expiresAt: Date.now() + 60_000 },
    expired: null, quotas: null, desktop: null, login: null,
    lastSyncAt: Date.now(), stale: false, error: null, serverNow: Date.now(),
    models: catalog, ...overrides,
  }
}
function provider(id = 'joule'): ModelProvider {
  return { id, name: id, apiCompat: 'openai', apiKey: 'test-key', baseUrl: 'https://example.test/v1', models: [{ id: 'other-model', temperature: 0.2 }, { id: DEEPSEEK_FLASH }] }
}

beforeEach(async () => {
  await useJouleStore.getState().logout()
  useSettingsStore.getState().resetSettings()
  vi.clearAllMocks()
  h.login.mockResolvedValue({ key: 'test-key', models: catalog, account: account() })
  h.loadKeys.mockResolvedValue({ joule: 'test-key' })
})

describe('Joule default activation', () => {
  it('selects DeepSeek V4.1 Flash on first login even when the catalog starts with another model', async () => {
    await useJouleStore.getState().login()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'joule', activeModelId: DEEPSEEK_FLASH, model: DEEPSEEK_FLASH, maxInputTokens: 200_000 })
  })

  it('hydrates the active Joule budget offline and preserves other saved model limits', () => {
    const saved = provider()
    saved.models = [
      { id: DEEPSEEK_FLASH, maxInputTokens: 120_000, maxTokens: 16_000 },
      { id: 'custom-limit', maxInputTokens: 205_824, maxTokens: 16_000 },
      { id: 'manual-120k', maxInputTokens: 120_000, maxTokens: 16_000, maxInputTokensAuto: false },
    ]
    const restored = useSettingsStore.persist.getOptions().merge!({
      providers: [saved], activeProviderId: 'joule', activeModelId: DEEPSEEK_FLASH, maxInputTokens: 120_000,
    }, useSettingsStore.getState())
    expect(restored.maxInputTokens).toBe(200_000)
    expect(restored.providers[0]!.models.map((model) => model.maxInputTokens)).toEqual([200_000, 205_824, 120_000])
    expect(computeContextUsage([], 0, resolveInputBudget(restored), 0)).toMatchObject({ budget: 200_000, autoCompactThreshold: 180_000 })
  })

  it('uses 200K for unconfigured models without changing explicit non-Joule budgets', () => {
    const saved = provider('custom')
    saved.models = [{ id: 'new' }, { id: 'manual', maxInputTokens: 120_000, maxTokens: 16_000 }]
    const restored = useSettingsStore.persist.getOptions().merge!({
      providers: [saved], activeProviderId: 'custom', activeModelId: 'new', maxInputTokens: 184_000,
    }, useSettingsStore.getState())
    expect(restored.maxInputTokens).toBe(200_000)
    expect(resolveInputBudget({ ...restored, activeModelId: 'manual' })).toBe(120_000)
    expect(resolveInputBudget({ providers: [] })).toBe(200_000)
  })

  it('preserves a selected Joule model and its user parameters on relogin', async () => {
    useSettingsStore.getState().upsertProvider(provider())
    useSettingsStore.getState().activateModel('joule', 'other-model')
    await useJouleStore.getState().login()
    expect(useSettingsStore.getState()).toMatchObject({ model: 'other-model', temperature: 0.2 })
  })

  it('preserves a selected custom provider on login and catalog refresh', async () => {
    useSettingsStore.getState().upsertProvider(provider('custom'))
    useSettingsStore.getState().activateModel('custom', 'other-model')
    await useJouleStore.getState().login()
    h.refresh.mockResolvedValue(account())
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'custom', model: 'other-model' })
  })

  it('selects the default after a subscription arrives without another model catalog', async () => {
    h.login.mockResolvedValue({ key: 'test-key', models: catalog, account: account({ plan: null, subscription: null }) })
    await useJouleStore.getState().login()
    expect(useSettingsStore.getState().model).toBe('')
    h.refresh.mockResolvedValue(account({ models: undefined }))
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState().model).toBe(DEEPSEEK_FLASH)
  })

  it('keeps a custom model chosen while waiting for a subscription', async () => {
    h.login.mockResolvedValue({ key: 'test-key', models: catalog, account: account({ plan: null, subscription: null }) })
    await useJouleStore.getState().login()
    useSettingsStore.getState().upsertProvider(provider('custom'))
    useSettingsStore.getState().activateModel('custom', 'other-model')
    h.refresh.mockResolvedValue(account())
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'custom', model: 'other-model' })
  })

  it('restores an existing account with no selected model using the available default', async () => {
    h.refresh.mockResolvedValue(account())
    await useJouleStore.getState().refresh()
    await vi.waitFor(() => expect(useSettingsStore.getState().model).toBe(DEEPSEEK_FLASH))
  })

  it('uses an available fallback when DeepSeek V4.1 Flash is absent and never selects an unavailable model', async () => {
    const models = [catalog[0]!]
    h.login.mockResolvedValue({ key: 'test-key', models, account: account({ models }) })
    await useJouleStore.getState().login()
    expect(useSettingsStore.getState().model).toBe('other-model')
  })

  it('keeps the custom fallback selected when the Joule subscription renews', async () => {
    useSettingsStore.getState().upsertProvider(provider())
    useSettingsStore.getState().upsertProvider(provider('custom'))
    useSettingsStore.getState().activateModel('joule', 'other-model')
    h.refresh.mockResolvedValue(account({ status: 'expired', plan: null }))
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState().activeProviderId).toBe('custom')
    h.refresh.mockResolvedValue(account())
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'custom', model: 'other-model' })
  })

  it.each([
    { status: 'expired', plan: null, subscription: null, models: [] },
    { status: 'connected', plan: null, subscription: null, models: [] },
    { subscription: { tier: 'pro', label: 'Pro', expiresAt: 0 } },
  ] satisfies Partial<JouleStateSnapshot>[])('restores the previously selected custom model when Joule becomes unavailable (%j)', async (overrides) => {
    const settings = useSettingsStore.getState()
    settings.upsertProvider(provider('first-custom'))
    settings.upsertProvider(provider('preferred-custom'))
    settings.upsertProvider(provider())
    settings.activateModel('preferred-custom', DEEPSEEK_FLASH)
    settings.activateModel('joule', 'other-model')
    h.refresh.mockResolvedValue(account(overrides))
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'preferred-custom', model: DEEPSEEK_FLASH })
  })

  it('chooses the first usable custom model if the previous custom model was removed', async () => {
    const settings = useSettingsStore.getState()
    settings.upsertProvider({ ...provider('missing-key'), apiKey: '' })
    settings.upsertProvider({ ...provider('local'), baseUrl: 'http://localhost:11434/v1', apiKey: '' })
    settings.upsertProvider(provider('previous-custom'))
    settings.upsertProvider(provider())
    settings.activateModel('previous-custom', DEEPSEEK_FLASH)
    settings.activateModel('joule', 'other-model')
    settings.removeProviderModel('previous-custom', DEEPSEEK_FLASH)
    h.refresh.mockResolvedValue(account({ status: 'expired', plan: null, subscription: null }))
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'local', model: 'other-model' })
  })

  it('waits for stored custom credentials before falling back on startup', async () => {
    const settings = useSettingsStore.getState()
    settings.upsertProvider({ ...provider('custom'), apiKey: '' })
    settings.upsertProvider(provider())
    settings.activateModel('joule', 'other-model')
    let completeKeyLoad!: (keys: Record<string, string>) => void
    h.loadKeys.mockReturnValueOnce(new Promise((resolve) => { completeKeyLoad = resolve }))
    const hydrate = hydrateProviderApiKeys()
    h.refresh.mockResolvedValue(account({ status: 'expired', plan: null, subscription: null }))
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState().activeProviderId).toBe('joule')
    completeKeyLoad({ custom: 'stored-key', joule: 'test-key' })
    await hydrate
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'custom', apiKey: 'stored-key' })
  })

  it('clears the active model when an expired Joule subscription has no usable alternative', async () => {
    const settings = useSettingsStore.getState()
    settings.upsertProvider({ ...provider('missing-key'), apiKey: '' })
    settings.upsertProvider(provider())
    settings.activateModel('joule', 'other-model')
    h.refresh.mockResolvedValue(account({ status: 'expired', plan: null, subscription: null }))
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: undefined, model: '', baseUrl: '', apiKey: '' })
    expect(useJouleStore.getState().notice).toBe('joule.noticeNoModel')
  })

  it('preserves a different model explicitly chosen before renewal', async () => {
    const settings = useSettingsStore.getState()
    settings.upsertProvider(provider('custom'))
    settings.upsertProvider(provider())
    settings.activateModel('joule', 'other-model')
    h.refresh.mockResolvedValue(account({ status: 'expired', plan: null, subscription: null }))
    await useJouleStore.getState().refresh()
    settings.activateModel('custom', DEEPSEEK_FLASH)
    h.refresh.mockResolvedValue(account())
    await useJouleStore.getState().refresh()
    expect(useSettingsStore.getState()).toMatchObject({ activeProviderId: 'custom', model: DEEPSEEK_FLASH })
  })
})
