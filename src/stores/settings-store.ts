import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AppSettings, ApiCompat, CustomModel, ModelProvider, ProviderModel } from '../types/agent'
import { normalizeEffort } from '../types/agent'
import { DEFAULT_MAX_INPUT_TOKENS, resolveInputBudget } from '../lib/context-usage'
import { migrateJouleInputBudget } from '../lib/joule-models'
import { guessApiCompat, guessPresetByBaseUrl, fallbackNameFromBaseUrl, isUsableCustomProvider } from '../lib/provider-catalog'
import { ipc } from '../lib/ipc-client'
import { sharedStorage } from '../lib/shared-storage'
import { sanitizeShortcutOverrides } from '../lib/shortcuts'
import { normalizeResponseDetail, DEFAULT_RESPONSE_DETAIL } from '../lib/response-detail'
import { isCloudRemoteMode } from '../remote/browser'
import {
  upsertPermissionRule as upsertRule,
  removePermissionRule as removeRule,
  type PermissionRule,
} from '../lib/permission-rules'

interface ModelSelection {
  providerId: string
  modelId: string
}

interface SettingsState extends AppSettings {
  lastCustomModel?: ModelSelection
  showSettings: boolean
  /** 一次性 transient 标记：侧边栏账户入口等点击后，SettingsPage 挂载时定位到指定 tab（不持久化，消费即清空） */
  pendingSettingsTab?: 'account' | 'mcp' | 'api' | 'agent' | 'projects'
  updateSettings: (partial: Partial<AppSettings & { showSettings?: boolean; pendingSettingsTab?: 'account' | 'mcp' | 'api' | 'agent' | 'projects' }>) => void
  resetSettings: () => void
  /** 添加/更新提供商 */
  upsertProvider: (provider: ModelProvider) => void
  /** 删除提供商；若删除的是当前生效项，回落到剩余第一个可用模型 */
  removeProvider: (id: string) => void
  /** 覆盖某提供商的已启用模型列表 */
  setProviderModels: (providerId: string, models: ProviderModel[]) => void
  /** 从提供商移除单个模型 */
  removeProviderModel: (providerId: string, modelId: string) => void
  /** 设为当前生效：把该提供商的连接信息 + 模型写入派生字段 */
  activateModel: (providerId: string, modelId: string, options?: { temporary?: boolean }) => void
  restoreCustomModel: () => boolean
  /** 新增/覆盖一条项目级权限规则（纯函数 upsert，不 mutate 原数组） */
  upsertPermissionRule: (rule: PermissionRule) => void
  /** 删除一条项目级权限规则 */
  removePermissionRule: (id: string) => void
}

const defaultSettings: AppSettings = {
  apiKey: '',
  baseUrl: '',
  model: '',
  temperature: 0.7,
  maxInputTokens: DEFAULT_MAX_INPUT_TOKENS,
  maxTokens: 16000,
  theme: 'dark',
  appFont: 'default',
  uiScale: 1,
  colorScheme: 'classic',
  customSeedColor: '#F4A7B9',
  language: 'zh-CN',
  interfaceMode: 'coding',
  generalResponseDetail: 'concise',
  codingResponseDetail: 'balanced',
  sendShortcut: 'enter',
  expandReasoningByDefault: false,
  showExecutionMascot: true,
  approvalMode: 'auto',
  enableThinking: false,
  thinkingBudget: undefined,
  providers: [],
  activeProviderId: undefined,
  activeModelId: undefined,
  apiCompat: 'openai',
  directFetch: false,
  customModels: [],
  activeCustomModelId: undefined,
  providersMigratedAt: undefined,
  hasCompletedOnboarding: false,
  agentsMdEnabled: true,
  claudeMdCompat: true,
  webuiLanAccess: false,
  webuiFileAccess: false,
  browserUseEnabled: true,
  computerUseEnabled: true,
  // 默认"关闭到托盘"：agent loop 与定时任务调度都在渲染进程，收进托盘才能继续后台工作
  closeBehavior: 'tray',
  recentSessionsLimit: 5,
  mcpServers: [],
  permissionRules: [],
  shortcutOverrides: {},
}

const apiKeyWriteQueues = new Map<string, Promise<void>>()
const apiKeyRevisions = new Map<string, number>()
export async function flushProviderApiKeyWrites(): Promise<void> {
  while (apiKeyWriteQueues.size) await Promise.all([...apiKeyWriteQueues.values()])
}
let credentialStorageReady = false
let credentialHydrationEpoch = 0
let credentialHydration: Promise<void> | undefined

export function pendingProviderApiKeyHydration(): Promise<void> | undefined {
  return credentialHydration
}

/** Serialize credential writes per provider so rapid input cannot persist out of order. */
function queueApiKeyWrite(providerId: string, apiKey: string): Promise<void> {
  const previous = apiKeyWriteQueues.get(providerId) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(() => (apiKey ? ipc.saveApiKey(providerId, apiKey) : ipc.removeApiKey(providerId)))
  apiKeyWriteQueues.set(providerId, next)
  void next.then(
    () => { if (apiKeyWriteQueues.get(providerId) === next) apiKeyWriteQueues.delete(providerId) },
    () => { if (apiKeyWriteQueues.get(providerId) === next) apiKeyWriteQueues.delete(providerId) },
  )
  return next
}

/** 把提供商 + 模型的连接信息写入生效（派生）字段 */
const applyActive = (p: ModelProvider, modelId: string, temporary = false) => {
  const model = p.models.find((m) => m.id === modelId)
  const base = {
    model: modelId,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    apiCompat: p.apiCompat,
    directFetch: p.directFetch ?? false,
    activeProviderId: p.id,
    activeModelId: modelId,
    ...(!temporary && p.id !== 'joule' && model ? { lastCustomModel: { providerId: p.id, modelId } } : {}),
    // 模型级高级参数 → 同步到全局生效字段（未配置则保留全局默认）
    temperature: model?.temperature ?? defaultSettings.temperature,
    maxInputTokens: model?.maxInputTokens ?? defaultSettings.maxInputTokens,
    maxTokens: model?.maxTokens ?? defaultSettings.maxTokens,
    thinkingBudget: defaultSettings.thinkingBudget,
    reasoningEffort: model?.reasoningEfforts?.length
      ? normalizeEffort(model.reasoningEffort ?? model.reasoningEfforts[0])
      : undefined,
  }
  // 思考开关是「用户偏好」，不应被模型能力覆盖自动开启。
  // 仅当模型明确不支持思考时才强制关闭，避免用户切到支持模型后思考被意外打开。
  return model?.supportsThinking === false
    ? { ...base, enableThinking: false as boolean }
    : base
}

/** 清空所有生效（派生）字段 —— 避免删光 provider 后残留 baseUrl/apiKey，继续发请求给已删除端点 */
const clearActive = () => ({
  model: '',
  baseUrl: '',
  apiKey: '',
  apiCompat: 'openai' as ApiCompat,
  directFetch: false,
  activeProviderId: undefined,
  activeModelId: undefined,
  reasoningEffort: undefined,
})

/** 在提供商列表里找第一个「有模型」的组合，用于删除后回落 */
const firstAvailable = (providers: ModelProvider[]): { provider: ModelProvider; modelId: string } | null => {
  for (const p of providers) {
    if (p.models.length > 0) return { provider: p, modelId: p.models[0].id }
  }
  return null
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      ...defaultSettings,
      lastCustomModel: undefined,
      showSettings: false,
      pendingSettingsTab: undefined,
      updateSettings: (partial) => set((state) => ({ ...state, ...partial })),
      resetSettings: () => {
        credentialHydrationEpoch += 1
        const providerIds = get().providers.map((provider) => provider.id)
        set({ ...defaultSettings, lastCustomModel: undefined, showSettings: false })
        for (const id of providerIds) {
          void queueApiKeyWrite(id, '').catch((error) => console.error('[settings-store] remove API key failed:', error))
        }
      },

      upsertProvider: (provider) => {
        const previous = get().providers.find((item) => item.id === provider.id)
        if (previous?.apiKey !== provider.apiKey) {
          // 竞态防御：密钥注入（hydrateProviderApiKeys）完成前，内存里的 apiKey
          // 可能为空——真密钥还在 safeStorage 加密存储里。此时若组件闭包里的
          // stale provider（apiKey=''）触发写入，会把加密存储里的真密钥删掉。
          // 注入完成（credentialStorageReady=true）后才放行空值写入。
          // 新 Provider + 空 Key：没有已存凭据可删，跳过写入（Joule 登录即属这类：
          // 先由主进程写 safeStorage，再带 Key 调 upsertProvider）。
          const isBlankDuringHydration = provider.apiKey === '' && !credentialStorageReady
          const isNewBlankProvider = !previous && provider.apiKey === ''
          if (!isBlankDuringHydration && !isNewBlankProvider) {
            apiKeyRevisions.set(provider.id, (apiKeyRevisions.get(provider.id) ?? 0) + 1)
            void queueApiKeyWrite(provider.id, provider.apiKey)
              .catch((error) => console.error('[settings-store] save API key failed:', error))
          }
        }
        set((state) => {
        const exists = state.providers.some((p) => p.id === provider.id)
        const providers = exists
          ? state.providers.map((p) => (p.id === provider.id ? provider : p))
          : [...state.providers, provider]
        // 若编辑的正是当前生效提供商，同步刷新派生字段
        if (state.activeProviderId !== provider.id) return { providers }
        // 当前生效模型可能已被移除 → 回落到该提供商第一个模型
        const stillThere = provider.models.some((m) => m.id === state.activeModelId)
        const modelId = stillThere ? state.activeModelId! : provider.models[0]?.id
        if (!modelId) {
          const next = firstAvailable(providers)
          return next
            ? { providers, ...applyActive(next.provider, next.modelId) }
            : { providers, ...clearActive() }
        }
          return { providers, ...applyActive(provider, modelId) }
        })
      },

      removeProvider: (id) => {
        if (get().providers.some((provider) => provider.id === id)) {
          apiKeyRevisions.set(id, (apiKeyRevisions.get(id) ?? 0) + 1)
          void queueApiKeyWrite(id, '').catch((error) => console.error('[settings-store] remove API key failed:', error))
        }
        set((state) => {
        const providers = state.providers.filter((p) => p.id !== id)
        if (state.activeProviderId !== id) return { providers }
        const next = firstAvailable(providers)
        return next
          ? { providers, ...applyActive(next.provider, next.modelId) }
            : { providers, ...clearActive() }
        })
      },

      setProviderModels: (providerId, models) => {
        const p = get().providers.find((x) => x.id === providerId)
        if (p) get().upsertProvider({ ...p, models })
      },

      removeProviderModel: (providerId, modelId) => {
        const p = get().providers.find((x) => x.id === providerId)
        if (p) get().upsertProvider({ ...p, models: p.models.filter((m) => m.id !== modelId) })
      },

      activateModel: (providerId, modelId, { temporary } = {}) => {
        const state = get()
        const p = state.providers.find((x) => x.id === providerId)
        if (!p) return
        const previous = state.providers.find((x) => x.id === state.activeProviderId && x.id !== 'joule')
        const previousModelId = state.activeModelId
        const rememberPrevious = !state.lastCustomModel && !temporary && p.id === 'joule' && previousModelId
          && previous?.models.some((model) => model.id === previousModelId)
        set({
          ...(rememberPrevious && previous ? { lastCustomModel: { providerId: previous.id, modelId: previousModelId } } : {}),
          ...applyActive(p, modelId, temporary),
        })
      },

      restoreCustomModel: () => {
        const state = get()
        const providers = state.providers.filter(isUsableCustomProvider)
        const preferred = state.lastCustomModel
        const provider = providers.find((item) => item.id === preferred?.providerId)
        const next = provider && preferred && provider.models.some((model) => model.id === preferred.modelId)
          ? { provider, modelId: preferred.modelId }
          : firstAvailable(providers)
        set(next ? applyActive(next.provider, next.modelId) : clearActive())
        return next !== null
      },

      upsertPermissionRule: (rule) => set((state) => ({
        permissionRules: upsertRule(state.permissionRules ?? [], rule),
      })),

      removePermissionRule: (id) => set((state) => ({
        permissionRules: removeRule(state.permissionRules ?? [], id),
      })),
    }),
    {
      name: 'clerkbox-settings',
      storage: sharedStorage,
      partialize: (state) => {
        // Keep credentials only in Electron's OS-backed safeStorage.
        const { showSettings: _, pendingSettingsTab: _pst, apiKey: _apiKey, providers, customModels, ...rest } = state
        const keepBrowserCredentials = !credentialStorageReady && !isCloudRemoteMode()
        return {
          ...rest,
          apiKey: keepBrowserCredentials ? state.apiKey : '',
          providers: providers.map((provider) => ({
            ...provider,
            apiKey: keepBrowserCredentials ? provider.apiKey : '',
          })),
          customModels: customModels.map((model) => ({
            ...model,
            apiKey: keepBrowserCredentials ? model.apiKey : '',
          })),
        }
      },
      merge: (persisted, current) => {
        const { permissionMode: _legacyMode, ...p } = (persisted ?? {}) as Partial<AppSettings & Pick<SettingsState, 'lastCustomModel'>> & { permissionMode?: string }
        // 离线启动也立即迁移旧默认。显式模型参数优先于旧的全局派生值。
        const providers = (p.providers ?? current.providers).map((provider) => provider.id === 'joule'
          ? { ...provider, models: provider.models.map(migrateJouleInputBudget) }
          : provider)
        return {
          ...current,
          ...p,
          providers,
          lastCustomModel: p.lastCustomModel,
          maxInputTokens: resolveInputBudget({
            providers,
            activeProviderId: p.activeProviderId,
            activeModelId: p.activeModelId,
            maxInputTokens: p.maxInputTokens === 184_000 ? undefined : p.maxInputTokens,
          }),
          maxTokens: p.maxTokens ?? defaultSettings.maxTokens,
          temperature: p.temperature ?? defaultSettings.temperature,
          // 迁移：旧版 permissionMode（craft/ask/plan）没有对应新审批档位时，
          // 一律回落到 manual（与旧 craft「危险操作需确认」行为最接近，不惊扰老用户）
          approvalMode: p.approvalMode ?? (_legacyMode ? 'manual' : current.approvalMode),
          // 旧版本持久化数据没有 appFont 字段，回落出厂黑体系
          appFont: p.appFont ?? defaultSettings.appFont,
          // 旧版本没有界面模式字段，回落编程模式
          interfaceMode: p.interfaceMode ?? defaultSettings.interfaceMode,
          generalResponseDetail: normalizeResponseDetail(p.generalResponseDetail, DEFAULT_RESPONSE_DETAIL.general),
          codingResponseDetail: normalizeResponseDetail(p.codingResponseDetail, DEFAULT_RESPONSE_DETAIL.coding),
          sendShortcut: p.sendShortcut === 'modifier-enter' ? 'modifier-enter' : defaultSettings.sendShortcut,
          expandReasoningByDefault: p.expandReasoningByDefault === true,
          showExecutionMascot: p.showExecutionMascot !== false,
          // 旧版本没有持久权限规则：回落空数组（宁可重新问，也不让脏数据变成放行）
          permissionRules: Array.isArray(p.permissionRules) ? p.permissionRules : [],
          // 改键表逐条清洗：形状不对或键不可绑定的条目直接丢弃（回落默认键位），
          // 免得一份手改过的持久化数据让某个命令永远绑不上键
          shortcutOverrides: sanitizeShortcutOverrides(p.shortcutOverrides),
          // Older profiles may lack these fields. Keep saved choices, including false.
          browserUseEnabled: p.browserUseEnabled ?? defaultSettings.browserUseEnabled,
          computerUseEnabled: p.computerUseEnabled ?? defaultSettings.computerUseEnabled,
        }
      },
    }
  )
)

/**
 * 老用户迁移：把扁平的 customModels 按 baseUrl 归并成 providers。
 *
 * - 只跑一次（providersMigratedAt 作标记）
 * - **不删除** customModels，万一有问题旧数据还在
 * - 若连 customModels 都没有，但已有生效的 model/baseUrl，则种子化成一个提供商
 */
export function migrateProvidersIfNeeded() {
  const s = useSettingsStore.getState()
  if (s.providersMigratedAt) return
  if (s.providers.length > 0) {
    useSettingsStore.setState({ providersMigratedAt: Date.now() })
    return
  }

  // 数据源：优先用 customModels；为空则用当前生效字段种子化一条
  const source: CustomModel[] = s.customModels.length > 0
    ? s.customModels
    : s.model.trim() && s.baseUrl.trim()
      ? [{ id: `seed-${Date.now()}`, label: s.model, model: s.model, baseUrl: s.baseUrl, apiKey: s.apiKey }]
      : []

  if (source.length === 0) {
    useSettingsStore.setState({ providersMigratedAt: Date.now() })
    return
  }

  // 按 baseUrl 分组（同一平台的多个模型归到一个提供商下）
  const byBaseUrl = new Map<string, CustomModel[]>()
  for (const m of source) {
    const key = m.baseUrl.trim().replace(/\/+$/, '')
    const list = byBaseUrl.get(key)
    if (list) list.push(m)
    else byBaseUrl.set(key, [m])
  }

  const providers: ModelProvider[] = []
  let activeProviderId: string | undefined
  let activeModelId: string | undefined

  let i = 0
  for (const [baseUrl, models] of byBaseUrl) {
    const preset = guessPresetByBaseUrl(baseUrl)
    // 协议判定：预设匹配上就用预设的（altCompat 命中则用 alt 的协议），否则从 URL 猜
    let apiCompat: ApiCompat
    if (preset) {
      const altHit = preset.altCompat && baseUrl.replace(/\/+$/, '') === preset.altCompat.baseUrl.replace(/\/+$/, '')
      apiCompat = altHit ? preset.altCompat!.apiCompat : preset.apiCompat
    } else {
      apiCompat = guessApiCompat(baseUrl)
    }

    const providerId = `p-${Date.now()}-${i++}`
    // apiKey 取组内第一个非空的
    const apiKey = models.find((m) => m.apiKey.trim())?.apiKey || ''

    // 模型去重：同一个 model id 只保留一条，别名取第一个跟 id 不同的 label
    const seen = new Map<string, ProviderModel>()
    for (const m of models) {
      if (seen.has(m.model)) continue
      const label = m.label.trim() && m.label.trim() !== m.model ? m.label.trim() : undefined
      seen.set(m.model, { id: m.model, label })
    }

    providers.push({
      id: providerId,
      name: preset?.name || fallbackNameFromBaseUrl(baseUrl),
      presetId: preset && preset.group !== 'custom' ? preset.id : undefined,
      apiCompat,
      baseUrl,
      apiKey,
      models: [...seen.values()],
    })

    // 保持原来的生效项
    const wasActive = models.find((m) => m.id === s.activeCustomModelId)
    if (wasActive) {
      activeProviderId = providerId
      activeModelId = wasActive.model
    }
  }

  // 原来没有生效标记（或没匹配上）→ 回落到第一个
  if (!activeProviderId) {
    const first = firstAvailable(providers)
    if (first) {
      activeProviderId = first.provider.id
      activeModelId = first.modelId
    }
  }

  const active = providers.find((p) => p.id === activeProviderId)
  useSettingsStore.setState({
    providers,
    providersMigratedAt: Date.now(),
    ...(active && activeModelId ? applyActive(active, activeModelId) : {}),
  })
}

/** Restore encrypted provider credentials after Zustand hydrates non-secret settings. */
export function hydrateProviderApiKeys(): Promise<void> {
  const pending = loadProviderApiKeys().finally(() => {
    if (credentialHydration === pending) credentialHydration = undefined
  })
  credentialHydration = pending
  return pending
}

async function loadProviderApiKeys(): Promise<void> {
  const state = useSettingsStore.getState()
  const revisionSnapshot = new Map(apiKeyRevisions)
  const hydrationEpoch = credentialHydrationEpoch
  let encryptedKeys: Record<string, string>
  try {
    encryptedKeys = await ipc.loadApiKeys()
  } catch (error) {
    console.error('[settings-store] load API keys failed:', error)
    return
  }

  const keysToMigrate: Array<[string, string]> = []
  const providers = state.providers.map((provider) => {
    const legacyKey = provider.apiKey || (provider.id === state.activeProviderId ? state.apiKey : '')
    const apiKey = encryptedKeys[provider.id] ?? legacyKey
    if (!encryptedKeys[provider.id] && legacyKey) keysToMigrate.push([provider.id, legacyKey])
    return { ...provider, apiKey }
  })

  try {
    if (hydrationEpoch !== credentialHydrationEpoch) return
    await Promise.all(keysToMigrate.map(([id, apiKey]) => queueApiKeyWrite(id, apiKey)))
  } catch (error) {
    // Preserve the legacy browser copy until the OS-backed migration succeeds.
    console.error('[settings-store] migrate API keys failed:', error)
    return
  }

  if (hydrationEpoch !== credentialHydrationEpoch) return

  const latest = useSettingsStore.getState()
  const latestProviders = latest.providers.map((provider) => {
    const initial = state.providers.find((item) => item.id === provider.id)
    const keyChangedDuringHydration = (apiKeyRevisions.get(provider.id) ?? 0) !== (revisionSnapshot.get(provider.id) ?? 0)
    if (keyChangedDuringHydration) return provider
    const legacyKey = provider.apiKey || (provider.id === latest.activeProviderId ? latest.apiKey : '')
    return { ...provider, apiKey: encryptedKeys[provider.id] ?? legacyKey }
  })
  const activeProvider = latestProviders.find((provider) => provider.id === latest.activeProviderId)
  for (const provider of latestProviders) {
    if ((apiKeyRevisions.get(provider.id) ?? 0) !== (revisionSnapshot.get(provider.id) ?? 0)) {
      void queueApiKeyWrite(provider.id, provider.apiKey)
        .catch((error) => console.error('[settings-store] save API key failed:', error))
    }
  }
  credentialStorageReady = true
  useSettingsStore.setState({
    providers: latestProviders,
    apiKey: activeProvider?.apiKey ?? '',
    customModels: latest.customModels.map((model) => ({ ...model, apiKey: '' })),
  })
}

// ── IM bot 的设置快照推送 ────────────────────────────────────────────────────
// 渲染层宿主模式（P6 前的默认）下，桌面端本地 run 不经过主进程，IM bot 桥在主进程里
// 永远看不到模型配置——渲染层在设置加载/变更时主动推一份快照过去
// （agent:push-settings，仅本地窗口可推；远程推送会被黑名单与 handler 双重拒收）。

/** AgentSettings 子集（src/agent-core/ports.ts 的 Pick）在本店的取值，与 use-agent.ts 的挑选同口径 */
function agentSettingsSnapshot(state: ReturnType<typeof useSettingsStore.getState>): Record<string, unknown> {
  return {
    model: state.model,
    apiCompat: state.apiCompat,
    activeProviderId: state.activeProviderId,
    activeModelId: state.activeModelId,
    providers: state.providers,
    temperature: state.temperature,
    maxTokens: state.maxTokens,
    reasoningEffort: state.reasoningEffort,
    enableThinking: state.enableThinking,
    thinkingBudget: state.thinkingBudget,
    approvalMode: state.approvalMode,
    baseUrl: state.baseUrl,
    apiKey: state.apiKey,
    directFetch: state.directFetch,
    maxInputTokens: state.maxInputTokens,
    agentsMdEnabled: state.agentsMdEnabled,
    claudeMdCompat: state.claudeMdCompat,
    browserUseEnabled: state.browserUseEnabled,
    computerUseEnabled: state.computerUseEnabled,
    interfaceMode: state.interfaceMode,
    generalResponseDetail: state.generalResponseDetail,
    codingResponseDetail: state.codingResponseDetail,
  }
}

let lastPushedSettingsSignature = ''

/** 把当前设置快照推给主进程；内容没变的重复变更不推（设置页里翻主题这类高频无关变更） */
export function pushAgentSettingsSnapshot(): void {
  const snapshot = agentSettingsSnapshot(useSettingsStore.getState())
  // 只把 model 当作「值得推」的下限。activeProviderId 是按 baseUrl 分组派生的字段，
  // 单供应商老配置（只有 model/baseUrl/apiKey）里它是 undefined——拿它当门槛会把
  // 恰恰是这批用户的快照拦在门外，bot 侧表现为「明明配好了却说没有模型配置」
  if (!snapshot.model) return
  const signature = JSON.stringify(snapshot)
  if (signature === lastPushedSettingsSignature) return
  lastPushedSettingsSignature = signature
  void ipc
    .pushAgentSettings(snapshot)
    .catch(() => {
      // 推送失败只影响 IM bot 拿配置，本地对话不受影响；允许下次变更重试
      lastPushedSettingsSignature = ''
    })
}

// 任何设置变更（含凭据水合完成的那次 setState）都触发一次重推
useSettingsStore.subscribe(() => pushAgentSettingsSnapshot())
