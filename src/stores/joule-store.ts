import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { ipc, isWebUIMode } from '../lib/ipc-client'
import { isCloudRemoteMode } from '../remote/browser'
import { sharedStorage } from '../lib/shared-storage'
import { canSelectJouleModel, defaultJouleModelId, mergeJouleModels } from '../lib/joule-models'
import { pendingProviderApiKeyHydration, useSettingsStore } from './settings-store'
import type { ModelProvider, ProviderModel } from '../types/agent'
import type {
  JouleDesktop,
  JouleExpired,
  JouleModel,
  JoulePlan,
  JoulePromo,
  JouleQuotas,
  JouleStateSnapshot,
  JouleStatus,
  JouleSubscription,
  JouleUser,
} from '../types/joule'

/**
 * Joule 账号的渲染层状态。
 *
 * - Key 永不进入本 store / 持久化 / localStorage：只有 settings-store 的 Joule Provider
 *   内存字段持有它，落盘由 safeStorage 唯一负责。
 * - 主进程是账号状态的唯一事实来源（设备码轮询、额度刷新都在主进程），
 *   这里只订阅快照并处理两件事：模型目录合并、订阅过期时回落到自定义模型。
 */

const JOULE_PROVIDER_ID = 'joule'
const JOULE_BASE_URL = 'https://joule.xmzf.space/v1'

interface JouleStoreState {
  status: JouleStatus
  user: JouleUser | null
  subscription: JouleSubscription | null
  expired: JouleExpired | null
  plan: JoulePlan | null
  quotas: JouleQuotas | null
  desktop: JouleDesktop | null
  promo: JoulePromo | null
  lastSyncAt: number | null
  stale: boolean
  error: string | null
  /** 订阅过期自动回落时的一次性提示（i18n key） */
  notice: string | null
  /** 设备码登录进行中（瞬时） */
  loggingIn: boolean
  userCode: string | null
  loginExpiresAt: number | null
  verificationUri: string | null
  initialized: boolean

  /** 启动订阅主进程快照；返回退订函数 */
  init: () => () => void
  login: () => Promise<void>
  cancelLogin: () => Promise<void>
  logout: () => Promise<void>
  refresh: () => Promise<void>
  dismissNotice: () => void
}

const emptyAccount = {
  status: 'unlinked' as JouleStatus,
  user: null,
  subscription: null,
  expired: null,
  plan: null,
  quotas: null,
  desktop: null,
  promo: null,
  lastSyncAt: null,
  stale: false,
  error: null,
}

const errMsg = (error: unknown): string => (error instanceof Error ? error.message : String(error))

let unsubscribeState: (() => void) | null = null
let activateWhenReady = false
let syncingModels = false

function jouleProviderFrom(models: ProviderModel[], key: string): ModelProvider {
  return {
    id: JOULE_PROVIDER_ID,
    name: 'Joule',
    presetId: JOULE_PROVIDER_ID,
    apiCompat: 'openai',
    baseUrl: JOULE_BASE_URL,
    apiKey: key,
    models,
  }
}

/** 目录刷新：按 id 合并，保留用户对已有模型的参数覆盖；新增/删除以服务端为准。 */
function syncModelsFromSnapshot(models: JouleModel[] | undefined): void {
  if (!models || syncingModels) return
  syncingModels = true
  try {
    const settings = useSettingsStore.getState()
    const provider = settings.providers.find((item) => item.id === JOULE_PROVIDER_ID)
    if (!provider) {
      // 首次启动时 Provider 可能被清空：Key 在 safeStorage，取回来重建，避免账号已连接却没有模型菜单
      void ipc
        .loadApiKeys()
        .then((keys) => {
          const key = keys[JOULE_PROVIDER_ID]
          if (!key) return
          const current = useSettingsStore.getState()
          const latest = current.providers.find((item) => item.id === JOULE_PROVIDER_ID)
          if (latest) return
          if (!current.model) activateWhenReady = true
          current.upsertProvider(jouleProviderFrom(mergeJouleModels([], models), key))
          maybeActivateJoule()
        })
        .catch(() => {
          // 凭据不可读时保持现状；下次快照会再试
        })
      return
    }
    const merged = mergeJouleModels(provider.models, models)
    if (!settings.model) activateWhenReady = true
    if (JSON.stringify(merged) !== JSON.stringify(provider.models)) {
      settings.setProviderModels(JOULE_PROVIDER_ID, merged)
    }
    maybeActivateJoule()
  } finally {
    syncingModels = false
  }
}

function maybeActivateJoule(): void {
  const settings = useSettingsStore.getState()
  // A refreshed catalog or another login must never replace an existing user choice.
  if (settings.model && (!activateWhenReady || settings.activeProviderId !== JOULE_PROVIDER_ID)) {
    activateWhenReady = false
    return
  }
  const account = useJouleStore.getState()
  if (!canSelectJouleModel(account)) return
  const provider = settings.providers.find((item) => item.id === JOULE_PROVIDER_ID)
  const modelId = defaultJouleModelId(provider?.models ?? [])
  if (!modelId) return
  settings.activateModel(JOULE_PROVIDER_ID, modelId)
  activateWhenReady = false
}

function reconcileModelSelection(models?: JouleModel[]): void {
  const account = useJouleStore.getState()
  const now = Date.now()
  const unlocked = canSelectJouleModel(account, now)
  const settings = useSettingsStore.getState()
  const expired = account.status === 'expired' || (account.subscription != null && account.subscription.expiresAt <= now)
  // A stale startup snapshot can arrive before the signed-in account details.
  const confirmedUnavailable = expired || !account.stale || account.status === 'needs_reauth' || account.status === 'unlinked'
  if (!unlocked && confirmedUnavailable && settings.activeProviderId === JOULE_PROVIDER_ID) {
    const pendingKeys = pendingProviderApiKeyHydration()
    if (pendingKeys) {
      void pendingKeys.then(() => reconcileModelSelection(useJouleStore.getState() === account ? models : undefined))
      return
    }
    const restored = settings.restoreCustomModel()
    if (expired) useJouleStore.setState({ notice: restored ? 'joule.noticeExpiredFallback' : 'joule.noticeNoModel' })
  }

  if (models) syncModelsFromSnapshot(models)
  if (unlocked && account.notice) useJouleStore.setState({ notice: null })
  maybeActivateJoule()
}

function applySnapshot(snapshot: JouleStateSnapshot | null | undefined): void {
  if (!snapshot) return
  const login = snapshot.login
  useJouleStore.setState({
    status: snapshot.status,
    user: snapshot.user,
    subscription: snapshot.subscription,
    expired: snapshot.expired,
    plan: snapshot.plan,
    quotas: snapshot.quotas,
    desktop: snapshot.desktop,
    promo: snapshot.promo ?? null,
    lastSyncAt: snapshot.lastSyncAt,
    stale: snapshot.stale,
    error: snapshot.error,
    userCode: login ? login.userCode : null,
    loginExpiresAt: login ? login.expiresAt : null,
    verificationUri: login ? login.verificationUri : null,
  })
  reconcileModelSelection(snapshot.models)
}

export const useJouleStore = create<JouleStoreState>()(
  persist(
    (set, get) => ({
      ...emptyAccount,
      notice: null,
      loggingIn: false,
      userCode: null,
      loginExpiresAt: null,
      verificationUri: null,
      initialized: false,

      init: () => {
        set({ initialized: true })
        if (isWebUIMode && !isCloudRemoteMode()) return () => {}
        // StrictMode 开发模式会「挂载 → 清理 → 再挂载」：不因 initialized 提前返回，
        // 否则第一次清理退订后第二次不会再订阅。
        if (!unsubscribeState) {
          unsubscribeState = ipc.onJouleState((snapshot) => applySnapshot(snapshot))
        }
        void ipc
          .jouleGetState()
          .then((snapshot) => applySnapshot(snapshot))
          .catch(() => {
            // 主进程尚未就绪：保留持久化的旧快照，后续推送会修正
          })
        return () => {
          unsubscribeState?.()
          unsubscribeState = null
        }
      },

      login: async () => {
        if (get().loggingIn) return
        set({ loggingIn: true, error: null, notice: null })
        try {
          const result = await ipc.jouleStartLogin()
          if (result.cancelled) return
          if (result.error || (!result.key && !isCloudRemoteMode())) {
            set({ error: result.error || '登录失败，请重试' })
            return
          }
          const settings = useSettingsStore.getState()
          const existingModels = settings.providers.find((item) => item.id === JOULE_PROVIDER_ID)?.models ?? []
          const models = !result.account && result.models ? mergeJouleModels(existingModels, result.models) : existingModels
          if (!settings.model) activateWhenReady = true
          settings.upsertProvider({ ...jouleProviderFrom(models, result.key || ''), ...(isCloudRemoteMode() ? { apiKeyConfigured: true } : {}) })
          if (result.account) {
            applySnapshot({ ...result.account, models: result.account.models ?? result.models })
          } else {
            set({ status: 'connected', stale: true })
          }
          maybeActivateJoule()
        } catch (error) {
          set({ error: errMsg(error) })
        } finally {
          set({ loggingIn: false, userCode: null, loginExpiresAt: null, verificationUri: null })
        }
      },

      cancelLogin: async () => {
        try {
          await ipc.jouleCancelLogin()
        } catch (error) {
          set({ error: errMsg(error) })
        }
      },

      logout: async () => {
        try {
          await ipc.jouleLogout()
        } catch (error) {
          console.error('[joule-store] logout failed:', error)
        }
        await pendingProviderApiKeyHydration()
        const settings = useSettingsStore.getState()
        if (settings.activeProviderId === JOULE_PROVIDER_ID) settings.restoreCustomModel()
        settings.removeProvider(JOULE_PROVIDER_ID)
        activateWhenReady = false
        set({ ...emptyAccount, notice: null, loggingIn: false, userCode: null, loginExpiresAt: null, verificationUri: null })
      },

      refresh: async () => {
        if (isWebUIMode && !isCloudRemoteMode()) return
        try {
          const snapshot = await ipc.jouleRefresh()
          applySnapshot(snapshot)
        } catch (error) {
          set({ error: errMsg(error) })
        }
      },

      dismissNotice: () => set({ notice: null }),
    }),
    {
      name: 'clerkbox-joule',
      storage: sharedStorage,
      partialize: (state) => {
        const {
          loggingIn: _l,
          userCode: _c,
          loginExpiresAt: _e,
          verificationUri: _u,
          initialized: _i,
          notice: _n,
          ...rest
        } = state
        return rest
      },
    },
  ),
)
