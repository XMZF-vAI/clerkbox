import { useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { ChevronRight, Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { SETTINGS_TABS, type SettingsTab } from './settings-navigation'
type SettingsLocation = SettingsTab | 'root'

interface SettingEntry {
  tab: SettingsLocation
  target: string
  labelKey: string
  keywordKeys?: string[]
  aliases?: string
  only?: 'desktop' | 'mobile' | 'electron' | 'electron-desktop' | 'signed-in'
}

const SETTING_ENTRIES: SettingEntry[] = [
  ...SETTINGS_TABS.map((tab): SettingEntry => ({
    tab,
    target: 'section',
    labelKey: `settings.tabs.${tab}`,
    keywordKeys: [`settings.sectionDescriptions.${tab}`],
    aliases: tab === 'about' ? 'ClerkBox version 版本' : undefined,
    ...(tab === 'hooks' ? { only: 'electron' } : {}),
  })),
  { tab: 'api', target: 'providers', labelKey: 'settings.providers.title', aliases: 'API Key Base URL provider 模型供应商 密钥' },
  { tab: 'api', target: 'api-connection', labelKey: 'settings.api.testConnection', aliases: 'connection connectivity 测试 API' },
  { tab: 'mcp', target: 'mcp-add', labelKey: 'settings.mcp.addServer', aliases: 'server tool 工具' },
  { tab: 'mcp', target: 'mcp-import', labelKey: 'settings.mcp.importButton', aliases: 'JSON 导入' },
  { tab: 'general', target: 'language', labelKey: 'settings.general.languageTitle', aliases: 'locale English 中文' },
  { tab: 'agent', target: 'project-instructions', labelKey: 'settings.general.agentsMdTitle', aliases: 'AGENTS.md CLAUDE.md rules 规则' },
  { tab: 'agent', target: 'browser-control', labelKey: 'settings.general.browserUseTitle', only: 'electron' },
  { tab: 'agent', target: 'computer-control', labelKey: 'settings.general.computerUseTitle', only: 'electron' },
  { tab: 'agent', target: 'send-shortcut', labelKey: 'settings.conversation.sendShortcut', aliases: 'enter keyboard 快捷键 回车' },
  { tab: 'agent', target: 'response-detail', labelKey: 'settings.conversation.generalResponseDetail', aliases: 'verbosity detail length concise detailed 简洁 详细 回复长度' },
  { tab: 'agent', target: 'reasoning-display', labelKey: 'settings.conversation.reasoningDisplay', aliases: 'thinking 思考' },
  { tab: 'agent', target: 'execution-mascot', labelKey: 'settings.conversation.executionMascot', aliases: 'box mascot 纸箱 吉祥物' },
  { tab: 'general', target: 'tray', labelKey: 'settings.general.trayTitle', keywordKeys: ['settings.general.trayCloseToTray', 'settings.general.trayCloseToQuit'], only: 'electron' },
  { tab: 'usage', target: 'token-usage', labelKey: 'settings.general.tokenTitle', aliases: 'token statistics 用量 统计' },
  { tab: 'appearance', target: 'theme', labelKey: 'settings.appearance.themeMode', keywordKeys: ['settings.appearance.dark', 'settings.appearance.light', 'settings.appearance.system'] },
  { tab: 'appearance', target: 'font', labelKey: 'settings.appearance.fontTitle', aliases: 'typeface 字体' },
  { tab: 'appearance', target: 'ui-scale', labelKey: 'settings.appearance.uiScaleTitle', aliases: 'zoom scale 缩放 大小 字号' },
  { tab: 'appearance', target: 'colors', labelKey: 'settings.appearance.macaronTitle', keywordKeys: ['settings.appearance.customColor'], aliases: 'palette 配色' },
  { tab: 'account', target: 'joule', labelKey: 'joule.accountTitle', aliases: 'Joule login 登录' },
  { tab: 'account', target: 'account-sync', labelKey: 'account.sync.title', only: 'signed-in' },
  { tab: 'account', target: 'account-encryption', labelKey: 'account.enc.title', only: 'signed-in' },
  { tab: 'about', target: 'onboarding', labelKey: 'settings.about.reshowOnboarding', only: 'desktop' },
  { tab: 'about', target: 'diagnostics', labelKey: 'settings.about.exportDiagnostics', aliases: 'logs 日志', only: 'electron-desktop' },
  { tab: 'about', target: 'reset', labelKey: 'settings.resetSettings', only: 'desktop' },
  { tab: 'root', target: 'reset', labelKey: 'settings.resetSettings', only: 'mobile' },
]

interface SettingsSearchProps {
  mobile?: boolean
  electron: boolean
  signedIn?: boolean
  onSelect: (entry: SettingsSearchDestination) => void
  ref: Ref<SettingsSearchHandle>
}

export type SettingsSearchDestination = Pick<SettingEntry, 'tab' | 'target'>
export interface SettingsSearchHandle {
  dismiss: () => boolean
}

const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase()

export const SETTINGS_SEARCH_HIGHLIGHT_CLASS = '[&_[data-settings-search-highlight]]:outline [&_[data-settings-search-highlight]]:outline-2 [&_[data-settings-search-highlight]]:outline-md-primary/50 [&_[data-settings-search-highlight]]:outline-offset-2'

export function useSettingsSearchNavigation(location: SettingsLocation) {
  const contentRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<SettingsSearchHandle>(null)
  const [destination, setDestination] = useState<SettingsSearchDestination | null>(null)

  useLayoutEffect(() => {
    contentRef.current?.scrollTo({ top: 0 })
  }, [location])

  useLayoutEffect(() => {
    if (!destination || location !== destination.tab) return
    const content = contentRef.current
    const target = content?.querySelector<HTMLElement>(`[data-settings-search-target="${destination.target}"]`)
    if (!target) return

    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const focusable = 'button:not(:disabled), input:not(:disabled), select:not(:disabled)'
    const control = target.matches(focusable) ? target : target.querySelector<HTMLElement>(focusable)
    const focusTarget = control ?? target
    focusTarget.focus({ preventScroll: true })
    target.dataset.settingsSearchHighlight = ''
    const clearHighlight = () => { delete target.dataset.settingsSearchHighlight }
    const timer = window.setTimeout(clearHighlight, 1600)
    return () => {
      window.clearTimeout(timer)
      clearHighlight()
    }
  }, [destination, location])

  return { contentRef, searchRef, setDestination }
}

export default function SettingsSearch({ mobile = false, electron, signedIn = false, onSelect, ref }: SettingsSearchProps) {
  const { t, i18n } = useTranslation()
  const [query, setQuery] = useState('')
  const [focused, setFocused] = useState(false)
  const [selected, setSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const id = useId()
  const items = useMemo(() => {
    const terms = normalize(query).split(/\s+/).filter(Boolean)
    if (!terms.length) return []
    const otherTranslation = i18n.getFixedT(i18n.resolvedLanguage === 'zh-CN' ? 'en' : 'zh-CN')
    return SETTING_ENTRIES.flatMap((entry) => {
      switch (entry.only) {
        case 'desktop': if (mobile) return []; break
        case 'mobile': if (!mobile) return []; break
        case 'electron': if (!electron) return []; break
        case 'electron-desktop': if (!electron || mobile) return []; break
        case 'signed-in': if (mobile || !signedIn) return []; break
      }
      const label = t(entry.labelKey)
      const keywords = (entry.keywordKeys ?? []).flatMap((key) => [t(key), otherTranslation(key)])
      const translatedLabels = normalize(`${label} ${otherTranslation(entry.labelKey)}`)
      const index = normalize(`${translatedLabels} ${keywords.join(' ')} ${entry.aliases ?? ''}`)
      if (!terms.every((term) => index.includes(term))) return []
      const rank = terms.every((term) => normalize(label).startsWith(term)) ? 0
        : terms.every((term) => translatedLabels.includes(term)) ? 1 : 2
      return [{ entry, label, rank }]
    }).sort((a, b) => a.rank - b.rank)
  }, [electron, i18n, mobile, query, signedIn, t])

  const expanded = focused && Boolean(query.trim())
  const activeIndex = Math.min(selected, items.length - 1)
  const optionId = (index: number) => `${id}-option-${index}`

  useImperativeHandle(ref, () => ({
    dismiss() {
      if (!expanded) return false
      setQuery('')
      setSelected(0)
      return true
    },
  }), [expanded])

  useLayoutEffect(() => {
    if (expanded && activeIndex >= 0) {
      document.getElementById(`${id}-option-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex, expanded, id])

  const select = (entry: SettingEntry) => {
    setQuery('')
    setSelected(0)
    setFocused(false)
    onSelect({ tab: entry.tab, target: entry.target })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || !expanded || activeIndex < 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setSelected((activeIndex + delta + items.length) % items.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      select(items[activeIndex].entry)
    }
  }

  const label = t('settings.search.label')
  return (
    <div
      role="search"
      aria-label={label}
      className="relative min-w-0"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}
    >
      <div className="flex min-h-10 items-center gap-2 rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surface px-3 focus-within:border-md-primary/60 max-md:min-h-11">
        <Search size={16} className="shrink-0 text-dark-onSurfaceVariant" aria-hidden />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label={label}
          aria-expanded={expanded}
          aria-controls={expanded ? `${id}-results` : undefined}
          aria-autocomplete="list"
          aria-activedescendant={expanded && activeIndex >= 0 ? optionId(activeIndex) : undefined}
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 appearance-none bg-transparent py-2 text-ui-sm text-dark-onSurface outline-none placeholder:text-dark-onSurfaceVariant [&::-webkit-search-cancel-button]:hidden"
          placeholder={label}
          value={query}
          onFocus={() => setFocused(true)}
          onChange={(event) => { setQuery(event.target.value); setSelected(0); setFocused(true) }}
          onKeyDown={handleKeyDown}
        />
        {query && (
          <button
            type="button"
            className="md-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-xs text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh max-md:h-11 max-md:w-11"
            aria-label={t('settings.search.clear')}
            onClick={() => { setQuery(''); setSelected(0); inputRef.current?.focus() }}
          >
            <X size={15} aria-hidden />
          </button>
        )}
      </div>
      {expanded && (
        <div className="absolute inset-x-0 top-full z-30 mt-1.5 overflow-hidden rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainerHighest shadow-elevation-3">
          <ul id={`${id}-results`} role="listbox" aria-label={label} className="max-h-[min(21rem,45dvh)] overflow-y-auto overscroll-contain px-1 py-1 empty:hidden">
            {items.map(({ entry, label }, index) => (
              <li
                key={entry.labelKey}
                id={optionId(index)}
                role="option"
                aria-selected={index === activeIndex}
                className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md3-xs px-3 py-2 text-ui-sm ${index === activeIndex ? 'bg-md-primary/10' : 'hover:bg-dark-surfaceContainerHigh'}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => select(entry)}
              >
                <div className="min-w-0 flex-1 break-words">
                  <div className="font-medium text-dark-onSurface">{label}</div>
                  {entry.target !== 'section' && entry.tab !== 'root' && (
                    <div className="text-ui-xs text-dark-onSurfaceVariant">{t(`settings.tabs.${entry.tab}`)}</div>
                  )}
                </div>
                <ChevronRight size={15} className="shrink-0 text-dark-onSurfaceVariant" aria-hidden />
              </li>
            ))}
          </ul>
          {items.length === 0 && <p role="status" className="px-4 py-3 text-ui-sm text-dark-onSurfaceVariant">{t('settings.search.empty')}</p>}
        </div>
      )}
    </div>
  )
}
