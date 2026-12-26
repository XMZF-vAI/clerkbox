import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, SearchField } from 'glisse'
import {
  Folder,
  GitBranch,
  Globe,
  ListTree,
  Loader2,
  MessageSquareQuote,
  MousePointerClick,
  PanelRight,
  Plus,
  Search,
  SquareTerminal,
  Workflow,
  X,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { isWebUIMode } from '../../lib/ipc-client'
import { DEFAULT_WORKBENCH_WIDTH, MAX_WORKBENCH_WIDTH, MIN_WORKBENCH_WIDTH, useWorkbench, useWorkbenchStore, type WorkbenchTabKind } from '../../stores/workbench-store'
import { useChatStore } from '../../stores/chat-store'
import { useSettingsStore } from '../../stores/settings-store'
import { getRemoteBootstrap, isCloudRemoteMode } from '../../remote/browser'
import SubAgentDirectory from '../chat/SubAgentDirectory'
import { ClerkBoxIcon } from '../ui/ClerkBoxMascot'
import { VibeMaterial, VibeSurface } from '../vibe/VibeSurface'

// 文件预览包含 PDF/Office/3D 等重依赖，只在用户打开对应标签时下载。
const FilesPanel = lazy(() => import('./FilesPanel'))
const TerminalPanel = lazy(() => import('./TerminalPanel'))
const BrowserPanel = lazy(() => import('./BrowserPanel'))
const AgentBrowserPanel = lazy(() => import('./AgentBrowserPanel'))
const SubAgentDetailContent = lazy(() => import('../chat/SubAgentDetailPanel').then((module) => ({ default: module.SubAgentDetailContent })))
const GitPanel = lazy(() => import('./GitPanel'))
const WorkflowPanel = lazy(() => import('./WorkflowPanel'))
const OutlinePanel = lazy(() => import('./OutlinePanel'))
const SideChatPanel = lazy(() => import('./SideChatPanel'))

/** 「+」菜单与空态引导只列工具面板。子 Agent 入口在会话内。 */
type MenuEntry = {
  kind: Exclude<WorkbenchTabKind, 'subagent' | 'subagent-directory' | 'side-chat'>
  icon: typeof Folder
  nameKey: string
  descKey: string
  desktopOnly: boolean
}

/**
 * 「+」菜单只列**用户能自己用的**面板。
 *
 * Agent 浏览器**刻意不在这里**：它不是用户面板，而是「AI 正在操控浏览器」这件事的
 * 视觉载体，由工具层在 AI 真的发出浏览器命令时打开（见 browser-tools 的 ensurePanel）。
 * 给用户一个手动入口等于在宣称「这是个可以自己开的浏览器」，但它的权限模型是反的 ——
 * 页面由模型驱动、用户只能看，手动打开只会得到一个永远停不下来的空面板。
 */
const MENU_ENTRIES: MenuEntry[] = [
  { kind: 'files', icon: Folder, nameKey: 'workbench.tabFiles', descKey: 'workbench.filesDesc', desktopOnly: false },
  { kind: 'outline', icon: ListTree, nameKey: 'workbench.tabOutline', descKey: 'workbench.outlineDesc', desktopOnly: false },
  { kind: 'git', icon: GitBranch, nameKey: 'workbench.tabGit', descKey: 'workbench.gitDesc', desktopOnly: true },
  { kind: 'terminal', icon: SquareTerminal, nameKey: 'workbench.tabTerminal', descKey: 'workbench.terminalDesc', desktopOnly: true },
  { kind: 'browser', icon: Globe, nameKey: 'workbench.tabBrowser', descKey: 'workbench.browserDesc', desktopOnly: true },
  { kind: 'workflow', icon: Workflow, nameKey: 'workbench.tabWorkflow', descKey: 'workbench.workflowDesc', desktopOnly: true },
]

const KIND_ICON: Partial<Record<WorkbenchTabKind, typeof Folder>> = {
  files: Folder,
  outline: ListTree,
  git: GitBranch,
  terminal: SquareTerminal,
  browser: Globe,
  'agent-browser': MousePointerClick,
  workflow: Workflow,
  'side-chat': MessageSquareQuote,
}

/**
 * Trae 式右侧工作台面板坞。
 * - 顶部标签栏 +「+」下拉（带搜索过滤）+ 整体收起按钮
 * - 左缘可拖拽调宽；窄屏（max-md）退化为覆盖式抽屉，不做拖拽
 * - 空标签时展示「从这里开始」三入口引导
 */
export default function WorkbenchPanel({ vibe, suspended = false }: { vibe?: boolean; suspended?: boolean }) {
  const { t } = useTranslation()
  const cloudRemote = isCloudRemoteMode()
  const cloudFiles = !cloudRemote || getRemoteBootstrap()?.capabilities.files === true
  const workflowAvailable = !isWebUIMode
  const {
    visible, width, tabs: storedTabs, activeTabId: storedActiveTabId,
    setWidth, openFiles, openOutline, openGit, openTerminal, openBrowser, openWorkflow, activateTab, closeTab, toggleVisible,
  } = useWorkbench()
  // Git and terminal operate on the paired host. Electron webviews remain native-only.
  const tabs = storedTabs.filter(tab => !isWebUIMode || (
    tab.kind === 'subagent' || tab.kind === 'subagent-directory' || tab.kind === 'side-chat' || (cloudFiles && tab.kind === 'files') ||
    (cloudRemote && (tab.kind === 'git' || tab.kind === 'terminal'))
  ))
  const activeTabId = tabs.some(tab => tab.id === storedActiveTabId) ? storedActiveTabId : tabs[0]?.id ?? null

  // 当前会话工作目录：作为新建终端的起始路径（用户未选过则用自动生成的默认目录）
  const sessions = useChatStore((s) => s.sessions)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  // 标签 id 仅在各自分片内唯一；普通面板的 React/PTY 身份也必须包含分片归属。
  const boundSessionId = useWorkbenchStore((s) => s.boundSessionId)
  const contentSessionKey = boundSessionId ?? activeSessionId ?? 'unbound'
  const activeWorkingDir = useMemo(() => {
    const s = sessions.find((s) => s.id === activeSessionId)
    return s?.workingDir || s?.defaultWorkDir || undefined
  }, [sessions, activeSessionId])

  const [menuOpen, setMenuOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [dragging, setDragging] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const tabListRef = useRef<HTMLDivElement>(null)
  const panelId = useId()

  // 持有 Agent 浏览器标签的所有会话。当前会话的面板在下面的 tabs 里渲染，
  // 其余的走保活挂载点 —— 见那里的注释。
  const slices = useWorkbenchStore((s) => s.slices)
  const foreignAgentBrowserSessions = useMemo(
    () =>
      Object.entries(slices)
        .filter(([, slice]) => !cloudRemote && slice.tabs.some((t) => t.kind === 'agent-browser'))
        .map(([id]) => id),
    [slices, cloudRemote],
  )

  // Paired cloud clients can use host Git and terminal; embedded webviews need Electron.
  // Git 审查只在编程模式提供入口（通用模式隐藏整个 Git 能力面，对齐界面模式分工）。
  const isCodingMode = useSettingsStore((s) => s.interfaceMode === 'coding')
  const availableEntries = useMemo(
    () =>
      MENU_ENTRIES.filter(
        (e) => e.kind === 'workflow'
          ? workflowAvailable && activeSessionId !== null
          : (!isWebUIMode || !e.desktopOnly || (cloudRemote && (e.kind === 'git' || e.kind === 'terminal'))) && (e.kind !== 'files' || cloudFiles) && (e.kind !== 'git' || isCodingMode),
      ),
    [activeSessionId, isCodingMode, cloudFiles, cloudRemote, workflowAvailable],
  )

  const openByKind = (kind: MenuEntry['kind']) => {
    if (kind === 'files') openFiles()
    else if (kind === 'outline') openOutline()
    else if (kind === 'git') openGit()
    else if (kind === 'terminal') openTerminal()
    else if (kind === 'workflow') {
      if (activeSessionId) openWorkflow(activeSessionId)
    }
    else openBrowser()
  }

  useEffect(() => {
    if (!menuOpen) return
    setFilter('')
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', handler)
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      menuTriggerRef.current?.focus()
    }
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('keydown', onEscape)
    }
  }, [menuOpen])

  // 拖拽调宽：监听一次性 move/up；拖拽期间盖全屏 shield，防止 webview/xterm 吞掉指针事件
  useEffect(() => {
    if (!dragging) return
    const onMove = (e: MouseEvent) => {
      // 面板贴窗口右缘：宽度 = 视口宽 - 指针 x
      setWidth(window.innerWidth - e.clientX)
    }
    const onUp = () => setDragging(false)
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragging, setWidth])

  // Agent 浏览器是「不可见也要活着」的：主进程对该 guest 持有 CDP 附着，
  // 组件卸载即销毁页面，正在进行的任务会直接失败。
  // 所以面板收起时不能 return null —— 改为把整个 aside 挪到视口外的 1px 挂载点，
  // 组件树保持同一份，guest 不重建。代价是收起后文件树/终端也仍在后台挂着，
  // 这与它们在本就「多标签共存」时的行为一致，不引入新的生命周期问题。
  //
  // foreignAgentBrowserSessions 也要算进来：别的会话里可能正跑着浏览器任务，
  // 收起本面板不该顺手把那个 guest 也摘掉。
  const keepAlive = tabs.some((t) => t.kind === 'agent-browser' || t.kind === 'workflow') || foreignAgentBrowserSessions.length > 0
  if (!visible && !keepAlive) return null

  const filteredEntries = availableEntries.filter((e) =>
    `${t(e.nameKey)} ${t(e.descKey)}`.toLowerCase().includes(filter.trim().toLowerCase())
  )
  const menuSearch = {
    autoFocus: true,
    value: filter,
    placeholder: t('workbench.menuSearch'),
    'aria-label': t('workbench.menuSearch'),
    onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && filteredEntries[0]) {
        openByKind(filteredEntries[0].kind)
        setMenuOpen(false)
      }
    },
  }
  const PanelButton = vibe ? Button : 'button'

  const closePanelTab = (id: string) => {
    const index = tabs.findIndex((tab) => tab.id === id)
    const next = tabs[index + 1] ?? tabs[index - 1]
    closeTab(id)
    requestAnimationFrame(() => {
      if (next) {
        tabListRef.current?.querySelector<HTMLButtonElement>(`[data-panel-tab="${next.id}"]`)?.focus()
      } else menuTriggerRef.current?.focus()
    })
  }

  const panelLoading = (
    <div role="status" className={`flex h-full items-center justify-center gap-2 px-5 text-ui-sm ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant'}`}>
      <Loader2 size={16} className="animate-spin" aria-hidden />
      {t('common.loading')}
    </div>
  )

  return (
    <>
      {/* 移动端遮罩：点击面板外空白关闭（与左侧会话抽屉行为一致） */}
      {visible && !suspended && (
        <div
          className={`workbench-backdrop ${vibe ? 'vibe-workbench-backdrop' : 'md:hidden'} fixed inset-0 z-30 bg-black/55 animate-fade-in`}
          onClick={toggleVisible}
          aria-hidden
        />
      )}
      <aside
      aria-hidden={!visible || suspended}
      inert={!visible || suspended}
      className={`workbench-panel ${vibe ? 'vibe-workbench-panel' : ''} flex flex-col ${
        !visible || suspended
          ? 'pointer-events-none fixed left-0 top-0 -z-10 h-px w-px overflow-hidden opacity-[0.001]'
          : `max-md:fixed max-md:inset-y-0 max-md:right-0 max-md:z-40 max-md:w-[min(92vw,430px)] max-md:flex-col max-md:shadow-elevation-3 md:relative md:h-full md:max-h-full md:w-[var(--wb-width)] md:min-w-[300px] md:shrink-0 ${
              vibe
                ? 'isolate text-white'
                : 'border-l border-dark-onSurfaceVariant/10 bg-dark-surfaceDim'
            }`
      }`}
      style={{ ['--wb-width']: `${width}px` } as React.CSSProperties}
      role="complementary"
      aria-label={t('workbench.panelAria')}
    >
      {/* Switch only the backdrop. The terminal and webviews must retain their DOM instances. */}
      {vibe && visible && !suspended && <VibeMaterial tone="panel" />}
      {/* 左缘拖拽把手（桌面端） */}
      <div
        onMouseDown={(event) => { event.preventDefault(); setDragging(true) }}
        onDoubleClick={() => setWidth(DEFAULT_WORKBENCH_WIDTH)}
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={width}
        aria-valuemin={MIN_WORKBENCH_WIDTH}
        aria-valuemax={MAX_WORKBENCH_WIDTH}
        tabIndex={visible && !suspended ? 0 : -1}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          setWidth(width + (event.key === 'ArrowLeft' ? 32 : -32))
        }}
        className={`workbench-resizer absolute inset-y-0 left-0 z-20 hidden w-1.5 cursor-col-resize items-stretch md:flex ${
          dragging ? 'bg-md-primary/60' : 'hover:bg-md-primary/40'
        } transition-colors`}
        title={t('sidebar.resizeAria')}
        aria-label={t('workbench.resizeHandleAria')}
        data-testid="workbench-resizer"
      />

      {/* 标签栏 */}
      <div className={`relative z-10 flex min-h-12 shrink-0 items-center gap-1 px-2 py-1.5 ${vibe ? '' : 'bg-dark-surfaceContainer/40'}`}>
        <div ref={tabListRef} role="tablist" aria-label={t('workbench.panelAria')} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-x-contain">
          {tabs.map((tab) => {
            const Icon = KIND_ICON[tab.kind]
            const label =
              tab.kind === 'subagent'
                ? tab.title || t('workbench.subAgentGone')
                : tab.kind === 'subagent-directory'
                  ? t('chat.subAgentDirectoryTitle')
                  : tab.kind === 'side-chat'
                    ? t('workbench.tabSideChat')
                    : t(`workbench.tab${tab.kind.charAt(0).toUpperCase()}${tab.kind.slice(1)}` as const)
            const isActive = tab.id === activeTabId
            return (
              <div
                key={tab.id}
                data-active={isActive}
                className={`workbench-panel-tab flex h-9 min-w-0 shrink-0 items-center rounded-md3-sm border text-ui-xs transition-colors ${
                  isActive
                    ? vibe
                      ? 'border-white/15 bg-white/15 text-white'
                      : 'border-dark-onSurfaceVariant/10 bg-dark-surface text-dark-onSurface'
                    : vibe
                      ? 'border-transparent text-white/60 hover:bg-white/10 hover:text-white/85'
                      : 'border-transparent text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  id={`${panelId}-tab-${tab.id}`}
                  data-panel-tab={tab.id}
                  aria-controls={`${panelId}-panel-${tab.id}`}
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => activateTab(tab.id)}
                  onKeyDown={(event) => {
                    const index = tabs.findIndex((item) => item.id === tab.id)
                    const nextIndex = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                      : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length
                        : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1
                    if (event.key === 'Delete') { event.preventDefault(); closePanelTab(tab.id); return }
                    if (nextIndex < 0) return
                    event.preventDefault()
                    activateTab(tabs[nextIndex].id)
                    tabListRef.current?.querySelector<HTMLButtonElement>(`[data-panel-tab="${tabs[nextIndex].id}"]`)?.focus()
                  }}
                  className="md-focus flex h-full min-w-0 items-center gap-2 rounded-md3-sm px-2.5 text-left"
                  title={label}
                >
                  {Icon ? <Icon size={14} className="shrink-0" aria-hidden /> : <ClerkBoxIcon className="h-4 w-4 shrink-0" />}
                  <span className="max-w-32 truncate">{label}</span>
                </button>
                {/* 标签与关闭是同级按钮，避免嵌套 button 导致事件与焦点归属不一致。 */}
                <button
                  type="button"
                  aria-label={t('common.close')}
                  title={t('common.close')}
                  onClick={(e) => {
                    e.stopPropagation()
                    closePanelTab(tab.id)
                  }}
                  className={`workbench-panel-tab-close md-focus mr-1 flex h-6 w-6 items-center justify-center rounded-md3-xs transition-opacity ${vibe ? 'hover:bg-white/15' : 'hover:bg-dark-surfaceContainerHighest'}`}
                >
                  <X size={11} />
                </button>
              </div>
            )
          })}
        </div>

        {/* 「+」菜单 */}
        {availableEntries.length > 0 && <div className="relative shrink-0" ref={menuRef}>
          <PanelButton
            ref={menuTriggerRef}
            type="button"
            onClick={() => setMenuOpen(!menuOpen)}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            {...(vibe ? { icon: <Plus aria-hidden /> } : {})}
            className={vibe ? undefined : 'md-focus flex h-9 w-9 max-md:h-11 max-md:w-11 items-center justify-center rounded-md3-sm transition-colors text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh'}
            aria-label={t('workbench.addMenu')}
            title={t('workbench.addMenu')}
          >
            {vibe ? null : <Plus size={15} />}
          </PanelButton>

          {menuOpen && (
            <VibeSurface
              vibe={vibe}
              tone="panel"
              role="menu"
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.target instanceof HTMLInputElement && (event.key === 'Home' || event.key === 'End')) return
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
                const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
                if (!items.length) return
                const index = items.indexOf(document.activeElement as HTMLButtonElement)
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                  : event.key === 'ArrowDown' ? (index + 1) % items.length : index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length
                event.preventDefault()
                items[next].focus()
              }}
              className={`absolute top-11 z-30 flex max-h-[calc(100dvh-9rem)] w-72 flex-col overflow-hidden rounded-md3-lg shadow-elevation-3 ${
                vibe
                  ? '-right-10 max-w-[calc(100vw-3rem)] text-white'
                  : 'right-0 max-w-[calc(100vw-2rem)] border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainerHigh'
              }`}
            >
              {vibe ? (
                <div className="shrink-0 p-2 pb-1">
                  <SearchField {...menuSearch} onValueChange={setFilter} />
                </div>
              ) : (
                <div className="flex shrink-0 items-center gap-2 border-b border-dark-onSurfaceVariant/10 px-3 py-2">
                  <Search size={13} className="text-dark-onSurfaceVariant/50" />
                  <input
                    {...menuSearch}
                    onChange={(event) => setFilter(event.target.value)}
                    className="md-focus min-h-8 w-full rounded-md3-xs bg-transparent text-ui-sm outline-none text-dark-onSurface placeholder:text-dark-onSurfaceVariant/40"
                  />
                </div>
              )}
              <div className="min-h-0 overflow-y-auto overscroll-contain p-1">
                {filteredEntries.length === 0 ? (
                  <p className={`px-3 py-3 text-center text-ui-xs ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/50'}`}>
                    {t('workbench.menuNoResults')}
                  </p>
                ) : (
                  filteredEntries.map((entry) => {
                    const Icon = entry.icon
                    return (
                      <button
                        key={entry.kind}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          openByKind(entry.kind)
                          setMenuOpen(false)
                        }}
                        className={`md-focus flex w-full items-center gap-2.5 rounded-md3-sm px-3 py-2 text-left text-ui-sm transition-colors ${
                          vibe ? 'text-white/85 hover:bg-white/12' : 'text-dark-onSurface hover:bg-dark-surfaceContainerHighest'
                        }`}
                      >
                        <Icon size={15} className={`shrink-0 ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant/70'}`} />
                        <span className="min-w-0"><span className="block text-ui-sm">{t(entry.nameKey)}</span><span className={`mt-0.5 block text-ui-xs ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant'}`}>{t(entry.descKey)}</span></span>
                      </button>
                    )
                  })
                )}
              </div>
            </VibeSurface>
          )}
        </div>}

        {/* 窄屏抽屉始终提供收起按钮；桌面普通模式沿用标题栏开关。 */}
        <PanelButton
          type="button"
          onClick={toggleVisible}
          {...(vibe ? { icon: <PanelRight aria-hidden /> } : {})}
          className={vibe ? 'shrink-0' : 'md-focus flex h-9 w-9 max-md:h-11 max-md:w-11 shrink-0 items-center justify-center rounded-md3-sm transition-colors md:hidden text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh'}
          aria-label={t('titlebar.toggleWorkbench')}
          title={t('titlebar.toggleWorkbench')}
          data-testid="workbench-collapse"
        >
          {vibe ? null : <PanelRight size={15} />}
        </PanelButton>

      </div>

      {/* 内容区 */}
      <div className={`min-h-0 flex-1 ${vibe ? 'border-t border-white/10' : 'border-t border-dark-onSurfaceVariant/10'}`}>
        {tabs.length === 0 || !activeTabId ? (
          /* 空态：「从这里开始」引导 */
          <div className="flex h-full flex-col justify-center gap-2 overflow-y-auto px-5 py-6">
            <span className={`mb-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-md3-md border ${vibe ? 'border-white/15 text-white/70' : 'border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer text-dark-onSurfaceVariant'}`} aria-hidden><PanelRight size={20} /></span>
            <p className={`mb-3 text-ui-lg font-semibold ${vibe ? 'text-white/85' : 'text-dark-onSurface'}`}>
              {t(cloudRemote ? 'workbench.startHereCloud' : isWebUIMode ? 'workbench.startHereWebUI' : 'workbench.startHere')}
            </p>
            {availableEntries.map((entry) => {
              const Icon = entry.icon
              return (
                <button
                  key={entry.kind}
                  type="button"
                  onClick={() => openByKind(entry.kind)}
                  className={`md-focus group flex items-start gap-3 rounded-md3-md border p-3 text-left transition-colors ${vibe ? 'border-white/10 text-white/70 hover:bg-white/10 hover:text-white/90' : 'border-dark-onSurfaceVariant/10 bg-dark-surface/50 text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'}`}
                >
                  <Icon size={17} className="shrink-0" />
                  <span className="min-w-0"><span className="block text-ui-sm font-medium">{t(entry.nameKey)}</span><span className={`mt-1 block text-ui-xs leading-relaxed ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant'}`}>{t(entry.descKey)}</span></span>
                </button>
              )
            })}
            {cloudRemote && <p className={`mt-3 text-ui-xs leading-relaxed ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/70'}`}>{t('workbench.remoteHostNote')}</p>}
          </div>
        ) : (
          tabs.map((tab) => {
            const isActive = tab.id === activeTabId
            return (
              <div key={tab.kind === 'agent-browser' ? tab.id : `${contentSessionKey}:${tab.id}`} id={`${panelId}-panel-${tab.id}`} role="tabpanel" aria-labelledby={`${panelId}-tab-${tab.id}`} className={`h-full ${isActive ? '' : 'hidden'}`}>
                {tab.kind === 'files' && <Suspense fallback={panelLoading}><FilesPanel vibe={vibe} rootDir={activeWorkingDir} /></Suspense>}
                {tab.kind === 'outline' && <Suspense fallback={panelLoading}><OutlinePanel vibe={vibe} /></Suspense>}
                {tab.kind === 'git' && <Suspense fallback={panelLoading}><GitPanel active={isActive && visible && !suspended} vibe={vibe} workDir={activeWorkingDir} onClose={() => closeTab(tab.id)} /></Suspense>}
                {tab.kind === 'terminal' && <Suspense fallback={panelLoading}><TerminalPanel termId={`${contentSessionKey}:${tab.id}`} active={isActive && visible && !suspended} vibe={vibe} cwd={activeWorkingDir} /></Suspense>}
                {tab.kind === 'browser' && <Suspense fallback={panelLoading}><BrowserPanel vibe={vibe} active={isActive && visible && !suspended} initialUrl={tab.url} onOpenNewTab={openBrowser} sessionId={boundSessionId ?? activeSessionId ?? undefined} /></Suspense>}
                {tab.kind === 'agent-browser' && <Suspense fallback={panelLoading}><AgentBrowserPanel vibe={vibe} /></Suspense>}
                {tab.kind === 'workflow' && tab.sessionId && (
                  <Suspense fallback={panelLoading}>
                    <WorkflowPanel
                      key={tab.workflowOpenCount}
                      sessionId={tab.sessionId}
                      initialRunId={tab.runId}
                      active={isActive && visible && !suspended}
                      vibe={vibe}
                    />
                  </Suspense>
                )}
                {tab.kind === 'subagent-directory' && tab.sessionId && <SubAgentDirectory sessionId={tab.sessionId} vibe={vibe} />}
                {tab.kind === 'side-chat' && tab.sessionId && (
                  <Suspense fallback={panelLoading}>
                    <SideChatPanel sideSessionId={tab.sessionId} vibe={vibe} />
                  </Suspense>
                )}
                {tab.kind === 'subagent' && (
                  <Suspense fallback={panelLoading}>
                    <SubAgentDetailContent
                      sessionId={tab.sessionId!}
                      runId={tab.runId!}
                      titleSnapshot={tab.title}
                      active={isActive && visible && !suspended}
                      vibe={vibe}
                      onClose={() => closeTab(tab.id)}
                    />
                  </Suspense>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* 非当前会话的 Agent 浏览器保活挂载点。
          工具层请面板时开的是**正在跑任务的那个会话**，用户可能正看着别的对话。
          这些面板不在视野里，但 webview 必须真的挂载 —— 卸载即销毁页面，
          而主进程对该 guest 持有 CDP 附着，正在进行的浏览器任务会直接失败。
          所以「不显示」用移到视口外 + aria-hidden 实现，绝不用条件渲染摘掉。 */}
      {foreignAgentBrowserSessions
        .filter((id) => id !== activeSessionId)
        .map((sessionId) => (
          <div
            key={`foreign-agent-browser-${sessionId}`}
            aria-hidden
            inert
            className="pointer-events-none fixed left-0 top-0 -z-10 h-px w-px overflow-hidden opacity-[0.001]"
          >
            <Suspense fallback={panelLoading}>
              <AgentBrowserPanel vibe={vibe} />
            </Suspense>
          </div>
        ))}

      {/* 拖拽 shield：覆盖视口吸收鼠标事件，避免 webview/xterm 拖穿 */}
      {dragging && <div className="fixed inset-0 z-40 cursor-col-resize" />}
    </aside>
    </>
  )
}
