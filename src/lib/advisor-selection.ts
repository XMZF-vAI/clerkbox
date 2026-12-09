import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { useJouleStore } from '../stores/joule-store'
import { useSettingsStore } from '../stores/settings-store'
import { canUseAdvisorProvider, type AdvisorSelection } from './advisor-provider'
import { canSelectJouleModel } from './joule-models'

export type { AdvisorSelection } from './advisor-provider'

interface AdvisorSelectionState {
  bySession: Partial<Record<string, AdvisorSelection>>
}

const isDesktop = typeof window !== 'undefined' && Boolean(window.clerkbox)

const useAdvisorSelectionStore = create<AdvisorSelectionState>()(persist(
  () => ({ bySession: {} }),
  {
    name: 'clerkbox-advisor-selection',
    storage: createJSONStorage(() => window.localStorage),
    skipHydration: !isDesktop,
  },
))

function readSelection(state: AdvisorSelectionState, sessionId: string): AdvisorSelection | undefined {
  if (!isDesktop || !state.bySession || !Object.hasOwn(state.bySession, sessionId)) return undefined
  const selection = state.bySession[sessionId]
  if (!selection || typeof selection.providerId !== 'string' || typeof selection.modelId !== 'string') return undefined
  return selection
}

export function useAdvisorSelection(sessionId: string): AdvisorSelection | undefined {
  return useAdvisorSelectionStore((state) => readSelection(state, sessionId))
}

export function getAdvisorSelection(sessionId: string): AdvisorSelection | undefined {
  const selection = readSelection(useAdvisorSelectionStore.getState(), sessionId)
  if (!selection) return undefined
  const provider = useSettingsStore.getState().providers.find((item) => item.id === selection.providerId)
  if (!provider?.models.some((model) => model.id === selection.modelId)) return undefined
  return canUseAdvisorProvider(provider, canSelectJouleModel(useJouleStore.getState())) ? selection : undefined
}

export function setAdvisorSelection(sessionId: string, selection: AdvisorSelection | undefined): void {
  if (!isDesktop) return
  if (!selection && !readSelection(useAdvisorSelectionStore.getState(), sessionId)) return
  useAdvisorSelectionStore.setState(({ bySession }) => {
    if (selection) {
      const { providerId, modelId } = selection
      return { bySession: { ...bySession, [sessionId]: { providerId, modelId } } }
    }
    const next = { ...bySession }
    delete next[sessionId]
    return { bySession: next }
  })
}
