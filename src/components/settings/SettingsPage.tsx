import { useState, useEffect, useId, useRef } from 'react'
import { Cpu, Palette, RotateCcw, Check, AlertCircle, X, Plus, Pencil, Trash2, Sparkles, Languages, FileText, Settings, User, LogOut, Upload, Download, Loader2, RefreshCw, KeyRound, Monitor } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '../../stores/settings-store'
import { useAccountStore, avatarColorFor, initialOf } from '../../stores/account-store'
import JouleAccountCard from './JouleAccountCard'
import { useVibeStore } from '../../stores/vibe-store'
import { VibeMaterial } from '../vibe/VibeSurface'
import { MACARON_PRESETS, schemeSwatches, UI_SCALE_OPTIONS } from '../../lib/theme-engine'
import { SUPPORTED_LANGUAGES } from '../../i18n'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import ProvidersSection from './ProvidersSection'
import McpSection from './McpSection'
import PluginBundlesSection from './PluginBundlesSection'
import SessionHooksSection from './SessionHooksSection'
import DocumentToolsSection from './DocumentToolsSection'
import WorkspaceTargetsSection from './WorkspaceTargetsSection'
import TokenUsageStats from './TokenUsageStats'
import SettingsSearch, { SETTINGS_SEARCH_HIGHLIGHT_CLASS, useSettingsSearchNavigation, type SettingsSearchDestination } from './SettingsSearch'
import { SETTINGS_GROUPS, SETTINGS_ICONS, SETTINGS_TABS, type SettingsTab as Tab } from './settings-navigation'
import AgentSettingsSection from './AgentSettingsSection'
import ShortcutsSection from './ShortcutsSection'
import ConfirmDialog from '../ui/ConfirmDialog'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { useIsMobile } from '../../hooks/use-mobile'

import APP_ICON from '../../assets/icon.png'

const THEME_LABEL_KEY: Record<string, string> = {
  light: 'settings.appearance.light',
  dark: 'settings.appearance.dark',
  system: 'settings.appearance.system',
}

const FONT_LABEL_KEY: Record<string, string> = {
  default: 'settings.appearance.fontDefault',
  serif: 'settings.appearance.fontSerif',
}

export default function SettingsPage({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  // 初始 tab 消费侧边栏账户入口留下的 transient 标记（useState 初始值只取一次）
  const [activeTab, setActiveTab] = useState<Tab>(() => useSettingsStore.getState().pendingSettingsTab ?? 'general')
  const settings = useSettingsStore()
  const account = useAccountStore()
  const isVibeMode = useVibeStore((s) => s.isVibeMode)
  // mac 走系统原生"关窗不退出"，不提供关闭行为选择（见 trayMacNote）
  const isMacPlatform = window.clerkbox?.platform === 'darwin'
  const sessionLimitOptions = [3, 5, 8]
  const uiScaleValue = settings.uiScale ?? 1
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle')
  const [testError, setTestError] = useState('')
  const [showResetConfirmation, setShowResetConfirmation] = useState(false)
  const [confirmDownload, setConfirmDownload] = useState(false)
  // 诊断日志导出状态（关于页，仅桌面端展示入口）
  const [diagExportState, setDiagExportState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle')
  // 同步加密密码编辑区（设置/修改共用）
  const [encEditing, setEncEditing] = useState(false)
  const [encPass, setEncPass] = useState('')
  const [encPass2, setEncPass2] = useState('')
  const [encError, setEncError] = useState('')
  const titleId = useId()
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const { contentRef, searchRef, setDestination } = useSettingsSearchNavigation(activeTab)
  const dialogRef = useModalAccessibility(() => {
    if (!searchRef.current?.dismiss()) onClose()
  }, closeButtonRef)
  const isMobile = useIsMobile()

  const goToSearchResult = (destination: SettingsSearchDestination) => {
    if (destination.tab === 'root') return
    setActiveTab(destination.tab)
    setDestination(destination)
  }

  const changeTab = (tab: Tab) => {
    setDestination(null)
    setActiveTab(tab)
  }

  // 消费后立即清空标记，下次打开设置页回到默认 tab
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

  // 走主进程代理，两种协议共用一条路径（直连由 provider.directFetch 单独控制）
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

  const SectionIcon = SETTINGS_ICONS[activeTab]

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentTab: Tab) => {
    const tabs = SETTINGS_TABS.filter((tab) => tab !== 'hooks' || !isWebUIMode)
    const currentIndex = tabs.indexOf(currentTab)
    const nextIndex = event.key === (isMobile ? 'ArrowRight' : 'ArrowDown')
      ? (currentIndex + 1) % tabs.length
      : event.key === (isMobile ? 'ArrowLeft' : 'ArrowUp')
        ? (currentIndex - 1 + tabs.length) % tabs.length
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? tabs.length - 1
            : -1
    if (nextIndex === -1) return

    event.preventDefault()
    const nextTab = tabs[nextIndex]
    changeTab(nextTab)
    document.getElementById(`settings-tab-${nextTab}`)?.focus()
  }

  return (
    <div className={`fixed ${isVibeMode ? 'inset-0 bg-black/35' : 'inset-x-0 bottom-0 top-11 max-md:top-14 bg-black/60'} z-50 flex items-center justify-center`}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`w-[1080px] max-w-[calc(100vw-2.5rem)] h-[790px] max-h-[calc(100dvh-6rem)] text-dark-onSurface rounded-md3-xl flex flex-col md-focus outline-none overflow-hidden
          max-md:w-screen max-md:h-full max-md:max-w-none max-md:max-h-none max-md:rounded-none max-md:border-0 ${isVibeMode ? 'vibe-content relative isolate' : 'bg-dark-surface border border-dark-onSurfaceVariant/15 shadow-elevation-3'}`}
      >
        {isVibeMode && <VibeMaterial />}
        <div className="relative z-10 flex shrink-0 items-center justify-between gap-3 px-6 py-3 border-b border-dark-onSurfaceVariant/10 max-md:px-3">
          <div className="flex min-w-0 items-center gap-3">
            <Settings size={17} className="shrink-0 text-dark-onSurfaceVariant max-md:hidden" aria-hidden />
            <h2 id={titleId} className="text-ui-lg font-semibold">{t('settings.title')}</h2>
          </div>
          <div className="ml-auto min-w-0 w-80">
            <SettingsSearch ref={searchRef} electron={!isWebUIMode} signedIn={Boolean(account.loggedIn && account.user)} onSelect={goToSearchResult} />
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="md-focus w-9 h-9 max-md:w-11 max-md:h-11 flex items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh transition-colors text-dark-onSurfaceVariant"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex flex-1 min-h-0 max-md:flex-col">
          <div role="tablist" aria-label={t('settings.title')} aria-orientation={isMobile ? 'horizontal' : 'vertical'} className="w-56 lg:w-60 shrink-0 space-y-5 overflow-y-auto overscroll-contain border-r border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/45 px-3 py-5
            max-md:w-full max-md:flex max-md:items-center max-md:gap-3 max-md:space-y-0 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:p-2 max-md:border-r-0 max-md:border-b">
            {SETTINGS_GROUPS.map((group) => (
              <div key={group.key} role="group" aria-label={t(`settings.navigationGroups.${group.key}`)} className="space-y-0.5 max-md:flex max-md:gap-1 max-md:space-y-0">
                <div aria-hidden="true" className="px-3 pb-1 text-ui-xs font-medium text-dark-onSurfaceVariant max-md:hidden">{t(`settings.navigationGroups.${group.key}`)}</div>
                {group.tabs.filter((tab) => tab !== 'hooks' || !isWebUIMode).map((tab) => {
                  const Icon = SETTINGS_ICONS[tab]
                  return (
              <button
                key={tab}
                type="button"
                id={`settings-tab-${tab}`}
                role="tab"
                aria-selected={activeTab === tab}
                tabIndex={activeTab === tab ? 0 : -1}
                aria-controls="settings-tabpanel"
                onClick={() => changeTab(tab)}
                onKeyDown={(event) => handleTabKeyDown(event, tab)}
                className={`md-focus flex min-h-10 w-full items-center gap-3 px-3 py-2 max-md:min-h-11 max-md:w-auto max-md:shrink-0 max-md:whitespace-nowrap rounded-md3-sm text-ui-sm transition-colors text-left ${
                  activeTab === tab
                    ? 'bg-md-primary/12 text-md-primary font-semibold'
                    : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'
                }`}
              >
                <Icon size={17} className="shrink-0" aria-hidden />
                <span>{t(`settings.tabs.${tab}`)}</span>
              </button>
                  )
                })}
              </div>
            ))}
          </div>

          <div
            ref={contentRef}
            id="settings-tabpanel"
            role="tabpanel"
            aria-labelledby={`settings-tab-${activeTab}`}
            className={`min-w-0 flex-1 overflow-y-auto overscroll-contain ${SETTINGS_SEARCH_HIGHLIGHT_CLASS}`}
          >
            <div className="mx-auto w-full max-w-3xl px-7 py-6 max-md:px-4">
            <div data-settings-search-target="section" tabIndex={-1} className="mb-6 flex items-start gap-3 border-b border-dark-onSurfaceVariant/10 pb-5">
              <SectionIcon size={20} className="mt-1 shrink-0 text-md-primary" aria-hidden />
              <div className="min-w-0">
                <h3 className="text-ui-xl font-semibold text-dark-onSurface">{t(`settings.tabs.${activeTab}`)}</h3>
                <p className="mt-1 text-ui-sm leading-relaxed text-dark-onSurfaceVariant">{t(`settings.sectionDescriptions.${activeTab}`)}</p>
              </div>
            </div>
            {activeTab === 'api' && (
              <div className="space-y-5">
                {/* 当前生效 */}
                <div data-settings-search-target="api-connection" tabIndex={-1} className="flex flex-wrap items-center gap-3 px-4 py-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                  <Cpu size={16} className="text-md-primary flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-ui-sm font-medium text-dark-onSurface truncate">
                        {activeLabel}
                      </span>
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
                  <span role="alert" className="flex items-start gap-2 rounded-md3-sm border border-md-error/20 bg-md-error/10 px-3 py-2 text-ui-sm text-md-error break-words"><AlertCircle size={14} className="mt-0.5 shrink-0" /> {testError}</span>
                )}

                <div data-settings-search-target="providers" tabIndex={-1}><ProvidersSection /></div>
              </div>
            )}

            {activeTab === 'mcp' && (
              <McpSection />
            )}

            {activeTab === 'plugins' && <PluginBundlesSection />}
            {activeTab === 'hooks' && !isWebUIMode && <SessionHooksSection />}

            {activeTab === 'general' && (
              <div className="space-y-5">
                {/* 语言 */}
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

                {/* 窗口与托盘（桌面端专属；WebUI 浏览器模式无托盘概念） */}
                {!isWebUIMode && (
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
                                className={`flex-1 px-3 py-2 rounded-md3-sm text-ui-sm transition-colors border ${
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
                                className={`flex-1 px-3 py-2 rounded-md3-sm text-ui-sm transition-colors border ${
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

            {activeTab === 'agent' && <AgentSettingsSection desktop={!isWebUIMode} />}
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
                        className={`flex-1 py-2 rounded-md3-sm text-ui-sm border transition-colors ${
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
                                ? 'ring-2 ring-md-primary ring-offset-2 ring-offset-dark-surfaceDim'
                                : 'group-hover:ring-2 group-hover:ring-md-primary/30 group-hover:ring-offset-2 group-hover:ring-offset-dark-surfaceDim'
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

                    {/* 自定义种子色 */}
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
                                ? 'ring-2 ring-md-primary ring-offset-2 ring-offset-dark-surfaceDim border-transparent'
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
              <div className="space-y-5">
                {!account.loggedIn || !account.user ? (
                  <>
                    {/* 未登录：说明 + 登录入口 */}
                    <div className="flex items-start gap-3 p-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                      <User size={16} className="text-md-primary flex-shrink-0 mt-0.5" />
                      <p className="text-ui-xs text-dark-onSurfaceVariant/70 leading-relaxed">
                        {t('account.desc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void account.login()}
                      disabled={account.loggingIn}
                      className="flex items-center justify-center gap-1.5 px-4 py-2 rounded-md3-md bg-md-primary text-md-onPrimary hover:bg-md-primary/90 transition-colors text-ui-sm font-medium disabled:opacity-60"
                    >
                      {account.loggingIn
                        ? <Loader2 size={15} className="animate-spin" />
                        : <User size={15} />}
                      <span>{account.loggingIn ? t('account.loginPending') : t('account.login')}</span>
                    </button>
                    {account.lastError && (
                      <p role="alert" className="flex items-center gap-1 text-ui-sm text-md-error">
                        <AlertCircle size={14} className="flex-shrink-0" />
                        <span className="break-all">{account.lastError}</span>
                      </p>
                    )}

                    {/* Joule 账号（与热土账号独立） */}
                    <div data-settings-search-target="joule" tabIndex={-1}><JouleAccountCard /></div>
                  </>
                ) : (
                  <>
                    {/* 用户信息卡 */}
                    <div className="flex items-center gap-3 p-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                      <span
                        className="w-10 h-10 rounded-full flex items-center justify-center text-white text-ui-base font-semibold flex-shrink-0"
                        style={{ backgroundColor: avatarColorFor(account.user.username) }}
                        aria-hidden
                      >
                        {initialOf(account.user.username)}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-ui-sm font-medium text-dark-onSurface truncate">
                            {account.user.username}
                          </span>
                          {account.user.isBetaUser && (
                            <span className="px-1.5 py-0.5 rounded-md3-xs bg-md-tertiary/15 text-md-tertiary text-ui-xs font-medium whitespace-nowrap flex-shrink-0">
                              {t('account.beta')}
                            </span>
                          )}
                        </div>
                        {account.user.email && (
                          <div className="text-ui-xs text-dark-onSurfaceVariant truncate mt-0.5">
                            {account.user.email}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void account.logout()}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md3-sm text-ui-xs text-dark-onSurfaceVariant hover:bg-md-error/15 hover:text-md-error transition-colors flex-shrink-0"
                      >
                        <LogOut size={13} />
                        <span>{t('account.logout')}</span>
                      </button>
                    </div>

                    {/* Joule 账号（与热土账号独立，位于热土卡与同步卡之间） */}
                    <div data-settings-search-target="joule" tabIndex={-1}><JouleAccountCard /></div>

                    {/* 同步设置卡 */}
                    <div data-settings-search-target="account-sync" className="space-y-3 p-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                      <div className="flex items-center gap-2">
                        <RefreshCw size={14} className="text-md-primary flex-shrink-0" />
                        <span className="text-ui-sm font-medium text-dark-onSurface">
                          {t('account.sync.title')}
                        </span>
                      </div>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={account.syncMemory}
                          onChange={(e) => account.setSyncMemory(e.target.checked)}
                          className="accent-md-primary"
                        />
                        <span className="text-ui-xs text-dark-onSurfaceVariant">{t('account.sync.memory')}</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={account.syncModels}
                          onChange={(e) => account.setSyncModels(e.target.checked)}
                          className="accent-md-primary"
                        />
                        <span className="text-ui-xs text-dark-onSurfaceVariant">{t('account.sync.models')}</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={account.syncMcp}
                          onChange={(e) => account.setSyncMcp(e.target.checked)}
                          className="accent-md-primary"
                        />
                        <span className="text-ui-xs text-dark-onSurfaceVariant">{t('account.sync.mcp')}</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={account.autoSync}
                          onChange={(e) => account.setAutoSync(e.target.checked)}
                          className="accent-md-primary"
                        />
                        <span className="text-ui-xs text-dark-onSurfaceVariant">{t('account.sync.auto')}</span>
                      </label>
                      <p className="text-ui-xs text-dark-onSurfaceVariant/60 leading-relaxed">
                        {t('account.sync.autoDesc')}
                      </p>
                    </div>

                    {/* 同步加密卡：models/mcp 段端到端加密 */}
                    <div data-settings-search-target="account-encryption" className="space-y-3 p-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10">
                      <div className="flex items-center gap-2">
                        <KeyRound size={14} className="text-md-primary flex-shrink-0" />
                        <span className="text-ui-sm font-medium text-dark-onSurface">
                          {t('account.enc.title')}
                        </span>
                        {account.passphraseSet && (
                          <span className="px-1.5 py-0.5 rounded-md3-xs bg-md-tertiary/15 text-md-tertiary text-ui-xs font-medium whitespace-nowrap">
                            {t('account.enc.enabled')}
                          </span>
                        )}
                      </div>
                      <p className="text-ui-xs text-dark-onSurfaceVariant/60 leading-relaxed">
                        {t('account.enc.desc')}
                      </p>
                      {!account.passphraseSet && (
                        <p className="text-ui-xs text-md-error/80 leading-relaxed">
                          {t('account.enc.notSetWarn')}
                        </p>
                      )}
                      {encEditing ? (
                        <div className="space-y-2">
                          <input
                            type="password"
                            value={encPass}
                            onChange={(e) => { setEncPass(e.target.value); setEncError('') }}
                            placeholder={t('account.enc.passPlaceholder')}
                            autoComplete="new-password"
                            className="w-full px-3 py-1.5 rounded-md3-sm bg-dark-surfaceContainerHigh text-ui-xs text-dark-onSurface border border-dark-onSurfaceVariant/15 focus:outline-none focus:border-md-primary/60"
                          />
                          <input
                            type="password"
                            value={encPass2}
                            onChange={(e) => { setEncPass2(e.target.value); setEncError('') }}
                            placeholder={t('account.enc.passConfirmPlaceholder')}
                            autoComplete="new-password"
                            className="w-full px-3 py-1.5 rounded-md3-sm bg-dark-surfaceContainerHigh text-ui-xs text-dark-onSurface border border-dark-onSurfaceVariant/15 focus:outline-none focus:border-md-primary/60"
                          />
                          {encError && (
                            <p role="alert" className="text-ui-xs text-md-error">{encError}</p>
                          )}
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={account.passphraseSaving}
                              onClick={() => {
                                if (encPass.length < 8) { setEncError(t('account.enc.tooShort')); return }
                                if (encPass !== encPass2) { setEncError(t('account.enc.mismatch')); return }
                                void account.setPassphrase(encPass).then(() => {
                                  // 保存成功（密码已生效）才收起编辑区；失败保留输入，错误显示在底部
                                  if (useAccountStore.getState().passphraseSet) {
                                    setEncEditing(false)
                                    setEncPass('')
                                    setEncPass2('')
                                  }
                                })
                              }}
                              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md3-sm bg-md-primary text-md-onPrimary hover:bg-md-primary/90 transition-colors text-ui-xs font-medium disabled:opacity-50"
                            >
                              {account.passphraseSaving && <Loader2 size={12} className="animate-spin" />}
                              <span>{t('account.enc.save')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEncEditing(false)
                                setEncPass('')
                                setEncPass2('')
                                setEncError('')
                              }}
                              className="px-3 py-1.5 rounded-md3-sm bg-dark-surfaceContainerHigh hover:bg-dark-surfaceContainer transition-colors text-ui-xs font-medium text-dark-onSurfaceVariant"
                            >
                              {t('account.enc.cancel')}
                            </button>
                          </div>
                          {account.passphraseSet && (
                            <p className="text-ui-xs text-dark-onSurfaceVariant/50 leading-relaxed">
                              {t('account.enc.changeNote')}
                            </p>
                          )}
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setEncEditing(true)}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md3-sm bg-dark-surfaceContainerHigh hover:bg-dark-surfaceContainer transition-colors text-ui-xs font-medium text-dark-onSurfaceVariant"
                        >
                          <KeyRound size={12} />
                          <span>{account.passphraseSet ? t('account.enc.change') : t('account.enc.set')}</span>
                        </button>
                      )}
                      <p className="text-ui-xs text-dark-onSurfaceVariant/50 leading-relaxed">
                        {t('account.enc.warn')}
                      </p>
                    </div>

                    {/* 操作行：上传 / 下载 */}
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void account.upload()}
                        disabled={account.syncing !== 'idle'}
                        className="flex items-center gap-1.5 px-3 py-2 rounded-md3-sm bg-md-primary text-md-onPrimary hover:bg-md-primary/90 transition-colors text-ui-xs font-medium disabled:opacity-50"
                      >
                        {account.syncing === 'uploading'
                          ? <Loader2 size={14} className="animate-spin" />
                          : <Upload size={14} />}
                        <span>
                          {account.syncing === 'uploading' ? t('account.sync.uploading') : t('account.sync.upload')}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDownload(true)}
                        disabled={account.syncing !== 'idle'}
                        className="flex items-center gap-1.5 px-3 py-2 rounded-md3-sm bg-dark-surfaceContainerHigh hover:bg-dark-surfaceContainer transition-colors text-ui-xs font-medium text-dark-onSurfaceVariant disabled:opacity-50"
                      >
                        {account.syncing === 'downloading'
                          ? <Loader2 size={14} className="animate-spin" />
                          : <Download size={14} />}
                        <span>
                          {account.syncing === 'downloading' ? t('account.sync.downloading') : t('account.sync.download')}
                        </span>
                      </button>
                    </div>

                    {/* 上次同步时间 */}
                    <div className="space-y-1.5 p-4 rounded-md3-md bg-dark-surfaceContainer/50 border border-dark-onSurfaceVariant/10 text-ui-xs">
                      <div className="text-dark-onSurfaceVariant/60 mb-1">{t('account.sync.lastSyncAt')}</div>
                      <div className="flex items-center justify-between">
                        <span className="text-dark-onSurfaceVariant">{t('account.sync.memory')}</span>
                        <span className="text-dark-onSurfaceVariant/70">
                          {account.lastSyncAt?.memory
                            ? new Date(account.lastSyncAt.memory).toLocaleString()
                            : t('account.sync.never')}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-dark-onSurfaceVariant">{t('account.sync.models')}</span>
                        <span className="text-dark-onSurfaceVariant/70">
                          {account.lastSyncAt?.models
                            ? new Date(account.lastSyncAt.models).toLocaleString()
                            : t('account.sync.never')}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-dark-onSurfaceVariant">{t('account.sync.mcp')}</span>
                        <span className="text-dark-onSurfaceVariant/70">
                          {account.lastSyncAt?.mcp
                            ? new Date(account.lastSyncAt.mcp).toLocaleString()
                            : t('account.sync.never')}
                        </span>
                      </div>
                    </div>

                    {account.lastError && (
                      <p role="alert" className="flex items-center gap-1 text-ui-sm text-md-error">
                        <AlertCircle size={14} className="flex-shrink-0" />
                        <span className="break-all">{account.lastError}</span>
                      </p>
                    )}
                  </>
                )}
              </div>
            )}

            {activeTab === 'about' && (
              <div className="flex flex-col items-center justify-center py-8">
                <img src={APP_ICON} alt="ClerkBox" className="w-16 h-16 rounded-xl mb-4" />
                <h3 className="text-ui-xl font-semibold mb-1">ClerkBox</h3>
                <p className="text-ui-sm text-dark-onSurfaceVariant mb-1">{`v${__APP_VERSION__}`}</p>
                <p className="text-ui-xs text-dark-onSurfaceVariant/50 mb-6">{t('settings.about.tagline')}</p>
                <div className="w-full max-w-[240px] space-y-3 text-ui-sm">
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
                <button
                  data-settings-search-target="onboarding"
                  type="button"
                  onClick={() => settings.updateSettings({ hasCompletedOnboarding: false, showSettings: false })}
                  className="mt-4 flex items-center gap-1.5 text-ui-xs text-md-primary/80 hover:text-md-primary transition-colors"
                >
                  <Sparkles size={13} />
                  {t('settings.about.reshowOnboarding')}
                </button>
                {!isWebUIMode && (
                  <button
                    data-settings-search-target="diagnostics"
                    type="button"
                    disabled={diagExportState === 'busy'}
                    onClick={() => {
                      if (diagExportState === 'busy') return
                      setDiagExportState('busy')
                      ipc.diagExport()
                        .then((res) => {
                          setDiagExportState('error' in res ? 'error' : 'ok' in res ? 'done' : 'idle')
                        })
                        .catch(() => setDiagExportState('error'))
                    }}
                    className="mt-2 flex items-center gap-1.5 text-ui-xs text-md-primary/80 hover:text-md-primary transition-colors disabled:opacity-50"
                  >
                    {diagExportState === 'busy' ? <Loader2 size={13} className="animate-spin" /> : <FileText size={13} />}
                    {diagExportState === 'done'
                      ? t('settings.about.exportDiagnosticsDone')
                      : diagExportState === 'error'
                        ? t('settings.about.exportDiagnosticsFailed')
                        : t('settings.about.exportDiagnostics')}
                  </button>
                )}
              </div>
            )}

            {activeTab === 'about' && <div className="mt-8 pt-4 border-t border-dark-onSurfaceVariant/10">
              <button
                data-settings-search-target="reset"
                type="button"
                  onClick={() => setShowResetConfirmation(true)}
                className="flex items-center gap-2 text-ui-sm text-dark-onSurfaceVariant hover:text-md-error transition-colors"
              >
                <RotateCcw size={14} />
                {t('settings.resetSettings')}
              </button>
            </div>}
            </div>
          </div>
        </div>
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
      {/* 从云端下载：覆盖本地确认 */}
      {confirmDownload && (
        <ConfirmDialog
          title={t('account.sync.confirmTitle')}
          message={t('account.sync.confirmMsg')}
          confirmText={t('account.sync.download')}
          variant="danger"
          onConfirm={() => {
            setConfirmDownload(false)
            void account.download(true)
          }}
          onCancel={() => setConfirmDownload(false)}
        />
      )}
    </div>
  )
}
