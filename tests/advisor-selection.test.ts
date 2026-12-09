import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { canSelectJouleModel } from '../src/lib/joule-models'
import type { ModelProvider } from '../src/types/agent'

const state = vi.hoisted(() => ({
  providers: [] as ModelProvider[],
  joule: { plan: null, subscription: null, status: 'connected' } as Parameters<typeof canSelectJouleModel>[0],
}))

vi.mock('../src/stores/settings-store', () => ({ useSettingsStore: { getState: () => state } }))
vi.mock('../src/stores/joule-store', () => ({ useJouleStore: { getState: () => state.joule } }))

const sharedModel = 'review-model'
const localStorageValues = new Map<string, string>()

function provider(id: string, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: id,
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-credential',
    apiCompat: 'anthropic',
    models: [{ id: sharedModel }],
    ...overrides,
  }
}

function installWindow(desktop: boolean) {
  vi.stubGlobal('window', {
    ...(desktop ? { clerkbox: {} } : {}),
    localStorage: {
      getItem: (key: string) => localStorageValues.get(key) ?? null,
      setItem: (key: string, value: string) => { localStorageValues.set(key, value) },
      removeItem: (key: string) => { localStorageValues.delete(key) },
    },
  })
}

beforeEach(() => {
  vi.resetModules()
  localStorageValues.clear()
  state.providers = [provider('first'), provider('second')]
  state.joule = { plan: null, subscription: null, status: 'connected' }
  installWindow(true)
})

afterEach(() => { vi.unstubAllGlobals() })

describe('desktop advisor model selection', () => {
  it('persists provider and model identifiers by chat independently', async () => {
    const { setAdvisorSelection, getAdvisorSelection } = await import('../src/lib/advisor-selection')
    expect(getAdvisorSelection('one')).toBeUndefined()
    setAdvisorSelection('one', { providerId: 'first', modelId: sharedModel })
    setAdvisorSelection('two', { providerId: 'second', modelId: sharedModel })
    expect(getAdvisorSelection('one')).toEqual({ providerId: 'first', modelId: sharedModel })
    expect(getAdvisorSelection('two')).toEqual({ providerId: 'second', modelId: sharedModel })

    const saved = [...localStorageValues.values()].join('')
    expect(saved).toContain('second')
    expect(saved).not.toContain('test-credential')

    vi.resetModules()
    const restored = await import('../src/lib/advisor-selection')
    expect(restored.getAdvisorSelection('two')).toEqual({ providerId: 'second', modelId: sharedModel })
    restored.setAdvisorSelection('two', undefined)
    expect(restored.getAdvisorSelection('two')).toBeUndefined()
    expect(restored.getAdvisorSelection('one')?.providerId).toBe('first')
  })

  it('leaves the advisor unavailable when the selected model or provider is removed', async () => {
    const { setAdvisorSelection, getAdvisorSelection } = await import('../src/lib/advisor-selection')
    setAdvisorSelection('chat', { providerId: 'first', modelId: sharedModel })
    state.providers = [provider('first', { models: [] }), provider('second')]
    expect(getAdvisorSelection('chat')).toBeUndefined()
    state.providers = [provider('second')]
    expect(getAdvisorSelection('chat')).toBeUndefined()
  })

  it('ignores an unavailable Joule account and permits a local provider without a key', async () => {
    const { setAdvisorSelection, getAdvisorSelection } = await import('../src/lib/advisor-selection')
    state.providers = [provider('joule'), provider('local', { baseUrl: 'http://127.0.0.1:1234/v1', apiKey: '' })]
    setAdvisorSelection('chat', { providerId: 'joule', modelId: sharedModel })
    expect(getAdvisorSelection('chat')).toBeUndefined()
    state.joule = {
      plan: { tier: 'pro', label: 'Pro', monthly: 100, w5h: 100, week: 100, conc: 1, concFree: 1, freeDaily: 0 },
      subscription: { tier: 'pro', label: 'Pro', expiresAt: Date.now() + 60_000 },
      status: 'connected',
    }
    expect(getAdvisorSelection('chat')?.providerId).toBe('joule')
    setAdvisorSelection('chat', { providerId: 'local', modelId: sharedModel })
    expect(getAdvisorSelection('chat')?.providerId).toBe('local')
  })

  it('ignores desktop preferences in WebUI', async () => {
    const desktop = await import('../src/lib/advisor-selection')
    desktop.setAdvisorSelection('chat', { providerId: 'first', modelId: sharedModel })
    vi.resetModules()
    installWindow(false)
    const web = await import('../src/lib/advisor-selection')
    expect(web.getAdvisorSelection('chat')).toBeUndefined()
    web.setAdvisorSelection('chat', undefined)
    expect([...localStorageValues.values()].join('')).toContain('first')
  })
})
