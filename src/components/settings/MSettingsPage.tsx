import { useState, useEffect, useId, useRef } from 'react'
import {
  Cpu, Palette, RotateCcw, Check, AlertCircle, ChevronRight, Settings, X,
  User, Languages, ArrowLeft, Monitor, LogIn, ExternalLink,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '../../stores/settings-store'
import { useJouleStore } from '../../stores/joule-store'
import { useVibeStore } from '../../stores/vibe-store'
import { MACARON_PRESETS, schemeSwatches, UI_SCALE_OPTIONS } from '../../lib/theme-engine'
import { SUPPORTED_LANGUAGES } from '../../i18n'
import ProvidersSection from './ProvidersSection'
import McpSection from './McpSection'
import PluginBundlesSection from './PluginBundlesSection'
import SessionHooksSection from './SessionHooksSection'
import DocumentToolsSection from './DocumentToolsSection'
import WorkspaceTargetsSection from './WorkspaceTargetsSection'
import TokenUsageStats from './TokenUsageStats'
import SettingsSearch, { SETTINGS_SEARCH_HIGHLIGHT_CLASS, useSettingsSearchNavigation, type SettingsSearchDestination } from './SettingsSearch'
import { SETTINGS_GROUPS, SETTINGS_ICONS, type SettingsTab as Tab } from './settings-navigation'
import AgentSettingsSection from './AgentSettingsSection'
import ShortcutsSection from './ShortcutsSection'
import ConfirmDialog from '../ui/ConfirmDialog'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { ipc } from '../../lib/ipc-client'

import APP_ICON from '../../assets/icon.png'
import JOULE_MARK from '../../assets/joule-mark.png'

const THEME_LABEL_KEY: Record<string, string> = {
  light: 'settings.appearance.light',
  dark: 'settings.appearance.dark',
  system: 'settings.appearance.system',
}

const FONT_LABEL_KEY: Record<string, string> = {
  default: 'settings.appearance.fontDefault',
  serif: 'settings.appearance.fontSerif',
}

/**
 * 移动端 WebUI 设置页：仿 Android 设置的「列表 → 详情」双层结构。
 *
 *  - 根页：分组卡片列表，点击进入详情。
 *  - 详情页：复用桌面设置页的内容，左上角「←」返回根页。
 *  - 账户在移动端刻意禁用（登录/同步涉及 OAuth 与覆盖本地，云端流程需要桌面），
 *    详情内仅展示「请在电脑上操作」占位说明。
 */
export default function MSettingsPage({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<Tab>(
    () => useSettingsStore.getState().pendingSettingsTab ?? 'api'
  )
  // 从模型/账户入口直达时保留详情意图，不能消费 pendingSettingsTab 后仍停在目录。
  const [tabStack, setTabStack] = useState<Tab[]>(() => {
    const pending = useSettingsStore.getState().pendingSettingsTab
    return pending ? [pending] : []
  })
  const settings = useSettingsStore()
  // Joule 账号：移动端只做状态展示与仪表盘入口；设备码登录仍走桌面端（WebUI 远程不接触本机凭据）
  const jouleStatus = useJouleStore((s) => s.status)
  const jouleUser = useJouleStore((s) => s.user)
  const joulePlan = useJouleStore((s) => s.plan)
  const jouleLoggingIn = useJouleStore((s) => s.loggingIn)
  const jouleError = useJouleStore((s) => s.error)
  const jouleLogin = useJouleStore((s) => s.login)
  const isVibeMode = useVibeStore((s) => s.isVibeMode)
  // 托盘是桌面端专属：本页可能同时服务窄屏桌面窗口（有托盘）与 WebUI 浏览器（无托盘）
  const isElectronMode = typeof window !== 'undefined' && !!window.clerkbox
  // mac 走系统原生"关窗不退出"，不提供关闭行为选择（见 trayMacNote）
  const isMacPlatform = window.clerkbox?.platform === 'darwin'
  const sessionLimitOptions = [3, 5, 8]
  const uiScaleValue = settings.uiScale ?? 1
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle')
  const [testError, setTestError] = useState('')
  const [showResetConfirmation, setShowResetConfirmation] = useState(false)
  const titleId = useId()
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const inDetail = tabStack.length > 0
  const { contentRef, searchRef, setDestination } = useSettingsSearchNavigation(inDetail ? activeTab : 'root')
  const dialogRef = useModalAccessibility(() => {
    if (searchRef.current?.dismiss()) return
    if (inDetail) {
      setDestination(null)
      setTabStack([])
    }
    else onClose()
  }, closeButtonRef)

  useEffect(() => {
    if (useSettingsStore.getState().pendingSettingsTab) {
      useSettingsStore.getState().updateSettings({ pendingSettingsTab: undefined })
    }
  }, [])

  const activeProvider = settings.providers.find((p) => p.id === settings.activeProviderId)
  const activeLabel =
    activeProvider?.models.find((m) => m.id === settings.activeModelId)?.label ||
    settings.model ||
    t('settings.api.noActive')

  const handleTestConnection = async () => {
    setTestStatus('testing')
    setTestError('')
    try {
      const res = await ipc.apiTestConnection({
        providerId: settings.activeProviderId,
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        apiCompat: settings.apiCompat || 'openai',
      })
      if ('error' in res) {
        setTestError(res.error)
        setTestStatus('error')
      } else {
        setTestStatus('success')
      }
    } catch (error) {
      setTestError(error instanceof Error ? error.message : String(error))
      setTestStatus('error')
    }
  }

  const openTab = (tab: Tab) => {
    setDestination(null)
    setActiveTab(tab)
    setTabStack((prev) => [...prev, tab])
  }

  const goBack = () => {
    setDestination(null)
    setTabStack((prev) => prev.slice(0, -1))
  }

  const goToSearchResult = (destination: SettingsSearchDestination) => {
    if (destination.tab !== 'root') openTab(destination.tab)
    setDestination(destination)
  }

  const listDetails: Partial<Record<Tab, string>> = {
    api: activeLabel,
    appearance: t(THEME_LABEL_KEY[settings.theme] ?? THEME_LABEL_KEY.system),
    account: t('settings.accountMobileOnlyHint'),
    about: `v${__APP_VERSION__}`,
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className={`fixed ${isVibeMode ? 'inset-0' : 'inset-x-0 bottom-0 top-11 max-md:top-14'} z-50 flex flex-col bg-dark-surfaceDim text-dark-onSurface`}
    >
      {/* 顶部导航栏：详情态显示返回 + 标题；列表态只显示标题 + 关闭 */}
      <div className="flex shrink-0 items-center gap-2 px-2 min-h-14 border-b border-dark-onSurfaceVariant/10 bg-dark-surfaceDim sticky top-0 z-10">
        {inDetail ? (
          <button
            type="button"
            onClick={goBack}
            aria-label={t('common.back')}
            title={t('common.back')}
            className="w-11 h-11 flex items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh active:bg-dark-surfaceContainer transition-colors text-dark-onSurface"
          >
            <ArrowLeft size={20} />
          </button>
        ) : (
          <div className="w-11 h-11 flex items-center justify-center text-md-primary">
            <Settings size={20} aria-hidden />
          </div>
        )}
        <h2 id={titleId} className="flex-1 text-ui-base font-semibold truncate">
          {inDetail ? t(`settings.tabs.${activeTab}`) : t('settings.title')}
        </h2>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          title={t('common.close')}
          className="w-11 h-11 flex items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh transition-colors text-dark-onSurfaceVariant"
        >
          <X size={20} aria-hidden />
        </button>
      </div>

      {!inDetail && (
        <div className="relative z-10 shrink-0 bg-dark-surface px-3 pt-3">
          <SettingsSearch ref={searchRef} mobile electron={isElectronMode} onSelect={goToSearchResult} />
        </div>
      )}

      {/* 内容区：根列表 / 详情 二选一 */}
      <div ref={contentRef} className={`flex-1 min-h-0 overflow-y-auto overscroll-contain bg-dark-surface ${SETTINGS_SEARCH_HIGHLIGHT_CLASS}`}>
        {!inDetail ? (
          <div className="mx-auto max-w-screen-md space-y-6 px-4 py-5">
            {SETTINGS_GROUPS.map((group) => (
              <section key={group.key} className="space-y-1.5">
                <h3 className="px-2 text-ui-xs font-semibold text-dark-onSurfaceVariant">{t(`settings.navigationGroups.${group.key}`)}</h3>
                <div className="divide-y divide-dark-onSurfaceVariant/10 rounded-md3-sm border border-dark-onSurfaceVariant/15">
                {group.tabs.map((tab) => {
                  const Icon = SETTINGS_ICONS[tab]
                  return (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => openTab(tab)}
                    className="md-focus flex min-h-14 w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-dark-surfaceContainer active:bg-dark-surfaceContainerHigh"
                  >
                    <Icon size={18} className="shrink-0 text-md-primary" aria-hidden />
                    <div className="flex-1 min-w-0">
                      <div className="text-ui-sm font-medium text-dark-onSurface">{t(`settings.tabs.${tab}`)}</div>
                      <div className="mt-0.5 break-words text-ui-xs text-dark-onSurfaceVariant">{listDetails[tab] ?? t(`settings.sectionDescriptions.${tab}`)}</div>
                    </div>
                    <ChevronRight size={16} className="shrink-0 text-dark-onSurfaceVariant" aria-hidden />
                  </button>
                  )
                })}
                </div>
              </section>
            ))}
            {/* 重置按钮：作为单独一项卡片 */}
            <section>
              <button
                data-settings-search-target="reset"
                type="button"
                onClick={() => setShowResetConfirmation(true)}
                className="w-full flex items-center gap-3 px-4 py-3.5 bg-dark-surfaceContainer rounded-md3-md transition-colors active:bg-dark-surfaceContainerHigh text-left"
              >
                <RotateCcw size={20} className="text-md-error flex-shrink-0" />
                <span className="text-ui-sm font-medium text-md-error">{t('settings.resetSettings')}</span>
              </button>
            </section>
          </div>
        ) : (
          <div className="px-4 py-5 max-w-screen-md mx-auto">
            <p data-settings-search-target="section" tabIndex={-1} className="mb-5 border-b border-dark-onSurfaceVariant/10 pb-4 text-ui-sm leading-relaxed text-dark-onSurfaceVariant">{t(`settings.sectionDescriptions.${activeTab}`)}</p>
            {/* 详情：与桌面 SettingsPage 完全一致，只是放在滚动容器内 */}
            {activeTab === 'api' && (
              <div className="space-y-5">
                <div data-settings-search-target="api-connection" tabIndex={-1} className="flex flex-wrap items-center gap-3 px-4 py-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                  <Cpu size={16} className="text-md-primary flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-ui-sm font-medium text-dark-onSurface truncate">{activeLabel}</span>
                      {activeProvider && (
                        <span className="text-ui-xs px-1.5 py-0.5 rounded bg-dark-surfaceContainerHighest text-dark-onSurfaceVariant flex-shrink-0">
                          {settings.apiCompat === 'anthropic' ? 'Anthropic' : 'OpenAI'}
                        </span>
                      )}
                    </div>
                    <div className="text-ui-xs text-dark-onSurfaceVariant truncate">
                      {activeProvider ? `${activeProvider.name} · ${settings.model || t('settings.api.noActive')}` : t('settings.api.noActive')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleTestConnection}
                    disabled={testStatus === 'testing' || !settings.baseUrl}
                    className="px-3 py-1.5 bg-md-primary text-md-onPrimary rounded-md3-sm text-ui-xs font-medium hover:bg-md-primary/90 transition-colors disabled:opacity-50 flex-shrink-0"
                  >
                    {testStatus === 'testing' ? t('settings.api.testing') : t('settings.api.testConnection')}
                  </button>
                </div>
                {testStatus === 'success' && (
                  <span role="status" className="flex items-center gap-1 text-ui-sm text-md-success"><Check size={14} /> {t('settings.api.testSuccess')}</span>
                )}
                {testStatus === 'error' && (
                  <span role="alert" className="flex items-center gap-1 text-ui-sm text-md-error max-w-full truncate"><AlertCircle size={14} /> {testError}</span>
                )}
                <div data-settings-search-target="providers" tabIndex={-1}><ProvidersSection /></div>
              </div>
            )}

            {activeTab === 'mcp' && <McpSection />}
            {activeTab === 'plugins' && (
              <div className="space-y-6">
                <PluginBundlesSection />
                <SessionHooksSection />
              </div>
            )}

            {activeTab === 'general' && (
              <div className="space-y-5">
                <div data-settings-search-target="language">
                  <label className="flex items-center gap-2 text-ui-sm font-medium mb-2">
                    <Languages size={14} />
                    {t('settings.general.languageTitle')}
                  </label>
                  <div className="flex gap-2">
                    {SUPPORTED_LANGUAGES.map((lang) => (
                      <button
                        key={lang.code}
                        type="button"
                        onClick={() => settings.updateSettings({ language: lang.code })}
                        className={`flex-1 px-3 py-2 rounded-md3-sm text-ui-sm transition-colors border ${
                          settings.language === lang.code
                            ? 'border-md-primary/40 bg-md-primary/10 text-md-primary'
                            : 'border-dark-onSurfaceVariant/10 hover:bg-dark-surfaceContainer text-dark-onSurfaceVariant'
                        }`}
                        aria-pressed={settings.language === lang.code}
                      >
                        <div className="font-medium">{lang.label}</div>
                        <div className="text-ui-xs opacity-60 mt-0.5">{lang.englishLabel}</div>
                      </button>
                    ))}
                  </div>
                </div>

                {/* 窗口与托盘（窄屏桌面窗口可见；WebUI 浏览器模式隐藏） */}
                {isElectronMode && (
                  <div data-settings-search-target="tray" tabIndex={-1} className="space-y-3 p-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                    <div className="flex items-center gap-2">
                      <Monitor size={14} className="text-md-primary flex-shrink-0" />
                      <span className="text-ui-sm font-medium text-dark-onSurface">{t('settings.general.trayTitle')}</span>
                    </div>
                    <p className="text-ui-xs text-dark-onSurfaceVariant/70 leading-relaxed">
                      {t('settings.general.trayDesc')}
                    </p>
                    {isMacPlatform ? (
                      <p className="text-ui-xs text-dark-onSurfaceVariant/60 leading-relaxed">
                        {t('settings.general.trayMacNote')}
                      </p>
                    ) : (
                      <>
                        <div>
                          <label className="text-ui-xs text-dark-onSurfaceVariant mb-2 block">
                            {t('settings.general.trayCloseToTray')} / {t('settings.general.trayCloseToQuit')}
                          </label>
                          <div className="flex gap-2">
                            {(['tray', 'quit'] as const).map((behavior) => (
                              <button
                                key={behavior}
                                type="button"
                                onClick={() => settings.updateSettings({ closeBehavior: behavior })}
                                className={`flex-1 px-3 py-2.5 rounded-md3-sm text-ui-sm transition-colors border ${
                                  settings.closeBehavior === behavior
                                    ? 'border-md-primary/40 bg-md-primary/10 text-md-primary'
                                    : 'border-dark-onSurfaceVariant/10 hover:bg-dark-surfaceContainer text-dark-onSurfaceVariant'
                                }`}
                                aria-pressed={settings.closeBehavior === behavior}
                              >
                                {t(`settings.general.trayCloseTo${behavior === 'tray' ? 'Tray' : 'Quit'}`)}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div>
                          <label className="text-ui-xs text-dark-onSurfaceVariant mb-2 block">
                            {t('settings.general.traySessionsLimit')}
                          </label>
                          <div className="flex gap-2">
                            {sessionLimitOptions.map((limit) => (
                              <button
                                key={limit}
                                type="button"
                                onClick={() => settings.updateSettings({ recentSessionsLimit: limit })}
                                className={`flex-1 px-3 py-2.5 rounded-md3-sm text-ui-sm transition-colors border ${
                                  settings.recentSessionsLimit === limit
                                    ? 'border-md-primary/40 bg-md-primary/10 text-md-primary'
                                    : 'border-dark-onSurfaceVariant/10 hover:bg-dark-surfaceContainer text-dark-onSurfaceVariant'
                                }`}
                                aria-pressed={settings.recentSessionsLimit === limit}
                              >
                                {limit}
                              </button>
                            ))}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )}

              </div>
            )}

            {activeTab === 'agent' && <AgentSettingsSection desktop={isElectronMode} />}
            {activeTab === 'documentTools' && <DocumentToolsSection />}
            {activeTab === 'workspaceTargets' && <WorkspaceTargetsSection />}
            {activeTab === 'shortcuts' && <ShortcutsSection />}
            {activeTab === 'usage' && (
              <div data-settings-search-target="token-usage" tabIndex={-1}><TokenUsageStats /></div>
            )}

            {activeTab === 'appearance' && (
              <div className="space-y-6">
                <div data-settings-search-target="theme">
                  <label className="text-ui-sm font-medium mb-2 block">{t('settings.appearance.themeMode')}</label>
                  <div className="flex gap-2">
                    {(['light', 'dark', 'system'] as const).map((theme) => (
                      <button
                        key={theme}
                        type="button"
                        onClick={() => settings.updateSettings({ theme })}
                        className={`flex-1 py-2 rounded-md3-sm text-ui-sm border transition-colors ${
                          settings.theme === theme
                            ? 'border-md-primary/40 bg-md-primary/10 text-md-primary'
                            : 'border-dark-onSurfaceVariant/10 hover:bg-dark-surfaceContainer'
                        }`}
                      >
                        {t(THEME_LABEL_KEY[theme])}
                      </button>
                    ))}
                  </div>
                </div>

                <div data-settings-search-target="font">
                  <label className="text-ui-sm font-medium mb-2 block">{t('settings.appearance.fontTitle')}</label>
                  <div className="flex gap-2">
                    {(['default', 'serif'] as const).map((font) => (
                      <button
                        key={font}
                        type="button"
                        onClick={() => settings.updateSettings({ appFont: font })}
                        className={`flex-1 py-2 rounded-md3-sm text-ui-sm border transition-colors ${
                          settings.appFont === font
                            ? 'border-md-primary/40 bg-md-primary/10 text-md-primary'
                            : 'border-dark-onSurfaceVariant/10 hover:bg-dark-surfaceContainer'
                        }`}
                      >
                        {t(FONT_LABEL_KEY[font])}
                      </button>
                    ))}
                  </div>
                </div>

                <div data-settings-search-target="ui-scale">
                  <label className="text-ui-sm font-medium mb-2 block">{t('settings.appearance.uiScaleTitle')}</label>
                  <p className="text-ui-xs text-dark-onSurfaceVariant/60 mt-0.5 mb-2">
                    {t('settings.appearance.uiScaleDesc')}
                  </p>
                  <div className="flex gap-2">
                    {UI_SCALE_OPTIONS.map((scale) => (
                      <button
                        key={scale}
                        type="button"
                        onClick={() => settings.updateSettings({ uiScale: scale })}
                        aria-pressed={uiScaleValue === scale}
                        className={`flex-1 py-2.5 rounded-md3-sm text-ui-sm border transition-colors ${
                          uiScaleValue === scale
                            ? 'border-md-primary/40 bg-md-primary/10 text-md-primary'
                            : 'border-dark-onSurfaceVariant/10 hover:bg-dark-surfaceContainer'
                        }`}
                      >
                        {Math.round(scale * 100)}%
                      </button>
                    ))}
                  </div>
                </div>

                <div data-settings-search-target="colors">
                  <label className="text-ui-sm font-medium block">{t('settings.appearance.macaronTitle')}</label>
                  <p className="text-ui-xs text-dark-onSurfaceVariant/60 mt-0.5 mb-3">
                    {t('settings.appearance.macaronDesc')}
                  </p>
                  <div className="grid grid-cols-4 gap-y-4">
                    {MACARON_PRESETS.map((p) => {
                      const sw = schemeSwatches(p.seed)
                      const selected = settings.colorScheme === p.id
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => settings.updateSettings({ colorScheme: p.id })}
                          className="flex flex-col items-center gap-1.5 group"
                          aria-pressed={selected}
                        >
                          <span
                            className={`w-10 h-10 rounded-full flex items-center justify-center transition-shadow ${
                              selected
                                ? 'ring-2 ring-md-primary ring-offset-2 ring-offset-dark-surface'
                                : 'group-hover:ring-2 group-hover:ring-md-primary/30 group-hover:ring-offset-2 group-hover:ring-offset-dark-surface'
                            }`}
                            style={{
                              background: `conic-gradient(${sw.primary} 0 33%, ${sw.secondary} 33% 66%, ${sw.tertiary} 66% 100%)`,
                            }}
                          >
                            {selected && <Check size={16} className="text-white drop-shadow" />}
                          </span>
                          <span className={`text-ui-xs ${selected ? 'text-md-primary font-medium' : 'text-dark-onSurfaceVariant'}`}>
                            {t(`macaron.${p.id}`)}
                          </span>
                        </button>
                      )
                    })}

                    {(() => {
                      const sw = schemeSwatches(settings.customSeedColor)
                      const selected = settings.colorScheme === 'custom'
                      return (
                        <label
                          className="flex flex-col items-center gap-1.5 group cursor-pointer focus-within:outline focus-within:outline-2 focus-within:outline-md-primary focus-within:outline-offset-2 rounded-md3-sm"
                          title={t('settings.appearance.customColor')}
                        >
                          <span
                            className={`w-10 h-10 rounded-full flex items-center justify-center transition-shadow border-2 border-dashed ${
                              selected
                                ? 'ring-2 ring-md-primary ring-offset-2 ring-offset-dark-surface border-transparent'
                                : 'border-dark-onSurfaceVariant/30 group-hover:border-md-primary/40'
                            }`}
                            style={{
                              background: `conic-gradient(${sw.primary} 0 33%, ${sw.secondary} 33% 66%, ${sw.tertiary} 66% 100%)`,
                            }}
                          >
                            {selected ? (
                              <Check size={16} className="text-white drop-shadow" />
                            ) : (
                              <Palette size={14} className="text-white drop-shadow" />
                            )}
                          </span>
                          <span className={`text-ui-xs ${selected ? 'text-md-primary font-medium' : 'text-dark-onSurfaceVariant'}`}>
                            {t('settings.appearance.custom')}
                          </span>
                          <input
                            type="color"
                            value={settings.customSeedColor}
                            onChange={(e) =>
                              settings.updateSettings({ customSeedColor: e.target.value, colorScheme: 'custom' })
                            }
                            className="sr-only"
                            aria-label={t('settings.appearance.customSeedAriaLabel')}
                          />
                        </label>
                      )
                    })()}
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'account' && (
              <div className="space-y-4">
                {/* Joule 账号：紧凑状态卡 + 仪表盘入口 */}
                <div data-settings-search-target="joule" tabIndex={-1} className="space-y-3 p-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                  <div className="flex items-center gap-2">
                    <img src={JOULE_MARK} alt="" className="w-[15px] h-[15px] rounded-[4px] flex-shrink-0" />
                    <span className="text-ui-sm font-medium text-dark-onSurface">{t('joule.accountTitle')}</span>
                    <span className="px-1.5 py-0.5 rounded-md3-xs bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant text-ui-xs font-medium whitespace-nowrap">
                      {t(
                        jouleStatus === 'connected' ? 'joule.statusConnected'
                          : jouleStatus === 'expired' ? 'joule.statusExpired'
                            : jouleStatus === 'needs_reauth' ? 'joule.statusNeedsReauth'
                              : jouleStatus === 'error' ? 'joule.statusError'
                                : 'joule.statusUnlinked'
                      )}
                    </span>
                  </div>
                  <p className="text-ui-xs text-dark-onSurfaceVariant/70 leading-relaxed">
                    {jouleUser
                      ? `${jouleUser.username || jouleUser.email || ''}${joulePlan ? ` · ${joulePlan.label}` : ''}`
                      : t('joule.accountDesc')}
                  </p>
                  {jouleLoggingIn && (
                    <p className="text-ui-xs text-md-primary">{t('joule.loggingIn')}</p>
                  )}
                  {jouleError && !jouleLoggingIn && (
                    <p role="alert" className="text-ui-xs text-md-error break-all">{jouleError}</p>
                  )}
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => void ipc.jouleOpenDashboard()}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-md3-sm bg-md-primary text-md-onPrimary hover:bg-md-primary/90 transition-colors text-ui-xs font-medium"
                    >
                      <ExternalLink size={12} /> {t('joule.openDashboard')}
                    </button>
                    {isElectronMode && !jouleLoggingIn && (jouleStatus === 'unlinked' || jouleStatus === 'needs_reauth') && (
                      <button
                        type="button"
                        onClick={() => void jouleLogin()}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md3-sm bg-dark-surfaceContainerHigh hover:bg-dark-surfaceContainer transition-colors text-ui-xs font-medium text-dark-onSurfaceVariant"
                      >
                        <LogIn size={12} /> {t('joule.login')}
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex flex-col items-center justify-center text-center py-8 px-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                  <div className="w-14 h-14 rounded-full bg-dark-surfaceContainerHigh flex items-center justify-center mb-4">
                    <User size={26} className="text-md-primary" />
                  </div>
                  <p className="text-ui-base font-medium text-dark-onSurface mb-1">
                    {t('settings.accountMobileOnlyTitle')}
                  </p>
                  <p className="text-ui-sm text-dark-onSurfaceVariant/70 leading-relaxed max-w-xs">
                    {t('settings.accountMobileOnlyDesc')}
                  </p>
                </div>
              </div>
            )}

            {activeTab === 'about' && (
              <div className="flex flex-col items-center justify-center py-8">
                <img src={APP_ICON} alt="ClerkBox" className="w-16 h-16 rounded-xl mb-4" />
                <h3 className="text-ui-xl font-semibold mb-1">ClerkBox</h3>
                <p className="text-ui-sm text-dark-onSurfaceVariant mb-1">{`v${__APP_VERSION__}`}</p>
                <p className="text-ui-xs text-dark-onSurfaceVariant/50 mb-6">{t('settings.about.tagline')}</p>
                <div className="w-full max-w-[280px] space-y-3 text-ui-sm">
                  <div className="flex justify-between py-2 border-b border-dark-onSurfaceVariant/10">
                    <span className="text-dark-onSurfaceVariant/60">{t('settings.about.developer')}</span>
                    <span className="font-medium">XMZF vAI</span>
                  </div>
                  <div className="flex justify-between py-2 border-b border-dark-onSurfaceVariant/10">
                    <span className="text-dark-onSurfaceVariant/60">{t('settings.about.framework')}</span>
                    <span>Electron + React</span>
                  </div>
                  <div className="flex justify-between py-2">
                    <span className="text-dark-onSurfaceVariant/60">{t('settings.about.license')}</span>
                    <span>Apache-2.0</span>
                  </div>
                </div>
                <p className="mt-8 text-ui-xs text-dark-onSurfaceVariant/30 text-center">
                  {t('settings.about.copyright')}
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      {showResetConfirmation && (
        <ConfirmDialog
          title={t('settings.resetSettings')}
          message={t('settings.resetConfirm')}
          confirmText={t('settings.resetSettings')}
          variant="danger"
          onConfirm={() => {
            settings.resetSettings()
            setTestStatus('idle')
            setShowResetConfirmation(false)
          }}
          onCancel={() => setShowResetConfirmation(false)}
        />
      )}
    </div>
  )
}
