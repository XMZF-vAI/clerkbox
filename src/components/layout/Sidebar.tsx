import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SearchField, Toolbar } from 'glisse'
import {
  Settings,
  Trash2,
  FolderOpen,
  Globe,
  X,
  User,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Search,
  Bot,
  Archive,
  ArchiveRestore,
  Plus,
  Pin,
  MoreHorizontal,
  FolderInput,
  MessageCirclePlus,
  Sparkles,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chat-store'
import ConfirmDialog from '../ui/ConfirmDialog'
import ModeToggle from './ModeToggle'
import SidebarNavigation from './SidebarNavigation'
import SessionDetailsCard from './SessionDetailsCard'
import { isWebUIMode } from '../../lib/ipc-client'
import { isCloudRemoteMode } from '../../remote/browser'

import APP_ICON from '../../assets/icon.png'
import { useShallow } from 'zustand/react/shallow'
import { useSettingsStore } from '../../stores/settings-store'
import { useUIStore } from '../../stores/ui-store'
import { useAccountStore, avatarColorFor, initialOf } from '../../stores/account-store'
import { useIsMobile } from '../../hooks/use-mobile'
import { formatShortcut } from '../../lib/commands'
import { filterArchivedSessions } from '../../lib/session-archive'
import { usePermissionStore } from '../../stores/permission-store'
import { useInteractiveStore } from '../../stores/interactive-store'
import { useVibeStore } from '../../stores/vibe-store'
import { DEFAULT_SIDEBAR_WIDTH } from '../../lib/sidebar-width'
import { useProjectStore, sortProjectsForSidebar } from '../../stores/project-store'
import type { ClerkBoxProject } from '../../types/project'
import type { Session } from '../../types/agent'
import ProjectEditor from '../project/ProjectEditor'
import AnchorMenu from '../ui/AnchorMenu'
import { ProjectFolderIcon } from '../ui/ProjectFolderIcon'

const RemoteAccessDialog = lazy(() => import('../remote/RemoteAccessDialog'))
const BotsDialog = lazy(() => import('../bots/BotsDialog'))

interface SidebarProps {
  collapsed: boolean
  vibe?: boolean
  onToggle: () => void
  /** 导航类操作后回调（新建会话/切换会话/技能商店/设置），移动端抽屉用于自动关闭 */
  onNavigate?: () => void
}

export default function Sidebar({ collapsed, vibe, onToggle, onNavigate }: SidebarProps) {
  const { t } = useTranslation()
  const cloudRemote = isCloudRemoteMode()
  const { sessions, activeSessionId, setActiveSession, deleteSession, archiveSession, restoreSession } = useChatStore(
    useShallow((s) => ({
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      setActiveSession: s.setActiveSession,
      deleteSession: s.deleteSession,
      archiveSession: s.archiveSession,
      restoreSession: s.restoreSession,
    }))
  )
  // 状态用会话标题下方的文字显示，所有标题保持左对齐。
  const sessionStatus = useChatStore((s) => s.sessionStatus)
  const hostPermissions = usePermissionStore((s) => s.bySession)
  const localPermissions = usePermissionStore((s) => s.localBySession)
  const pendingQuestions = useInteractiveStore((s) => s.pendingQuestions)
  const { showSkillStore, showScheduledTasks, showKnowledge, closeAuxiliaryPages } = useUIStore()
  const chatVisible = !showSkillStore && !showScheduledTasks && !showKnowledge
  // 账户入口：登录态与用户信息（用于头像/文案切换）
  const accountLoggedIn = useAccountStore((s) => s.loggedIn)
  const accountUser = useAccountStore((s) => s.user)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const projects = useProjectStore((s) => s.projects)
  const [editorState, setEditorState] = useState<{ open: boolean; project: ClerkBoxProject | null }>({ open: false, project: null })
  const [confirmRemoveProject, setConfirmRemoveProject] = useState<ClerkBoxProject | null>(null)
  const [projectMenu, setProjectMenu] = useState<{ project: ClerkBoxProject; anchor: HTMLElement } | null>(null)
  const [sessionMenu, setSessionMenu] = useState<{ sessionId: string; projectId: string | null; anchor: HTMLElement } | null>(null)
  const [projectNotice, setProjectNotice] = useState<{ text: string; undoId?: string } | null>(null)

  useEffect(() => {
    void useProjectStore.getState().init().catch(() => undefined)
  }, [])
  // ── 归档列表：默认收起，展开后可搜索并逐条恢复 ──
  const [showArchived, setShowArchived] = useState(false)
  const [archiveQuery, setArchiveQuery] = useState('')
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null)
  // ── 任务列表分组：每个 workingDir 一组；null/空 workingDir 归到「默认」组 ──
  // 每组独立折叠状态：Set 里存的是"已折叠"的分组 key，不在 Set 内 = 展开（默认）
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  // 手机端布局开关：账户入口据此禁用（Hook 必须在组件顶层调用，不能放进事件回调）
  const isMobile = useIsMobile()
  const sessionDetailsEnabled = !isMobile && !collapsed
  const sessionDetailsId = useId()
  const [sessionDetails, setSessionDetails] = useState<{ id: string; anchor: HTMLButtonElement } | null>(null)
  const detailsTimer = useRef<number | undefined>(undefined)
  const detailsCardHovered = useRef(false)
  const cancelDetailsTimer = useCallback(() => window.clearTimeout(detailsTimer.current), [])
  const dismissSessionDetails = useCallback(() => {
    cancelDetailsTimer()
    detailsCardHovered.current = false
    setSessionDetails(null)
  }, [cancelDetailsTimer])
  const showSessionDetails = (id: string, anchor: HTMLButtonElement) => {
    if (!sessionDetailsEnabled) return
    cancelDetailsTimer()
    setSessionDetails((current) => current?.id === id ? current : null)
    detailsTimer.current = window.setTimeout(() => {
      if (anchor.isConnected) setSessionDetails({ id, anchor })
    }, 300)
  }
  const scheduleDetailsDismissal = () => {
    cancelDetailsTimer()
    detailsTimer.current = window.setTimeout(dismissSessionDetails, 150)
  }

  useEffect(() => cancelDetailsTimer, [cancelDetailsTimer])
  useEffect(() => {
    if (!sessionDetailsEnabled) {
      dismissSessionDetails()
      return
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismissSessionDetails()
    }
    window.addEventListener('keydown', handleEscape)
    window.addEventListener('resize', dismissSessionDetails)
    return () => {
      window.removeEventListener('keydown', handleEscape)
      window.removeEventListener('resize', dismissSessionDetails)
    }
  }, [sessionDetailsEnabled, dismissSessionDetails])

  // ── 远程访问弹窗（WebUI 与 IM 机器人的入口都搬进了弹窗，侧栏只管开关）──
  const [remoteAccessOpen, setRemoteAccessOpen] = useState(false)
  const [botsOpen, setBotsOpen] = useState(false)
  const [avatarMenuOpen, setAvatarMenuOpen] = useState(false)
  const [avatarMenuPos, setAvatarMenuPos] = useState({ left: 0, bottom: 0 })
  const avatarButtonRef = useRef<HTMLButtonElement>(null)
  const vibeMode = useVibeStore((s) => s.isVibeMode)
  const toggleVibeMode = useVibeStore((s) => s.toggleVibeMode)
  const sidebarWidth = useUIStore((s) => s.sidebarWidth)
  const setSidebarWidth = useUIStore((s) => s.setSidebarWidth)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const sidebarResizeRef = useRef<{ startX: number; startWidth: number } | null>(null)

  const stopSidebarResize = useCallback(() => {
    sidebarResizeRef.current = null
    setSidebarResizing(false)
    document.body.style.userSelect = ''
    document.body.style.cursor = ''
  }, [])

  useEffect(() => () => {
    if (sidebarResizeRef.current) {
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
  }, [])

  useEffect(() => {
    if (!avatarMenuOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setAvatarMenuOpen(false)
      }
    }
    const onResize = () => setAvatarMenuOpen(false)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [avatarMenuOpen])

  // 任务列表分组：从 sessions 派生
  //   - 分组键只用 workingDir（用户主动选过的工作目录）
  //   - defaultWorkDir（自动生成的时间戳目录）不作为分组键，全部归入「默认」组，
  //     否则每个默认会话会各自成一个时间戳命名的垃圾分组
  //   - 组内按 updatedAt 降序；分组按组内最近活跃时间戳降序
  // 排除空会话：未发过消息的不算"任务"（与历史行为一致）
  const visibleSessions = useMemo(
    () => sessions.filter((s) => s.kind !== 'side' && s.messages.length > 0 && typeof s.archivedAt !== 'number'),
    [sessions],
  )
  const activeProjects = useMemo(() => sortProjectsForSidebar(projects.filter((p) => !p.deleted)), [projects])
  const activeProjectIds = useMemo(() => new Set(activeProjects.map((p) => p.id)), [activeProjects])
  const projectGroups = useMemo(
    () => activeProjects.map((project) => ({
      key: `project:${project.id}`,
      project: project as ClerkBoxProject | null,
      label: project.name,
      title: project.roots.map((r) => r.path).join('\n') || project.name,
      sessions: visibleSessions.filter((s) => s.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt),
    })),
    [activeProjects, visibleSessions],
  )
  // 未归类 = 无 projectId，或所属项目已被软删/不存在（保证会话始终可见可访问）
  const ungroupedSessions = useMemo(
    () => visibleSessions.filter((s) => !s.projectId || !activeProjectIds.has(s.projectId)).sort((a, b) => b.updatedAt - a.updatedAt),
    [visibleSessions, activeProjectIds],
  )
  const groups = useMemo(() => [
    ...projectGroups,
    {
      key: 'ungrouped',
      project: null as ClerkBoxProject | null,
      label: t('project.unclassifiedGroup'),
      title: t('project.unclassifiedGroup'),
      sessions: ungroupedSessions,
    },
  ], [projectGroups, ungroupedSessions, t])

  const activeSession = sessions.find((session) => session.id === activeSessionId)
  const activeGroupKey = activeSession?.projectId && activeProjectIds.has(activeSession.projectId) ? `project:${activeSession.projectId}` : 'ungrouped'
  const archivedCount = useMemo(() => sessions.filter((s) => s.kind !== 'side' && typeof s.archivedAt === 'number').length, [sessions])
  const archivedSessions = useMemo(() => filterArchivedSessions(sessions.filter((s) => s.kind !== 'side'), archiveQuery), [sessions, archiveQuery])

  const handleArchive = async (id: string) => {
    dismissSessionDetails()
    const result = await archiveSession(id)
    // 运行中的会话拒绝归档：任务入口不能突然从列表里消失，用户会失去停止它的入口
    setArchiveNotice(result.ok ? null : result.error === 'session-busy' ? t('sidebar.archiveBusy') : t('sidebar.archiveFailed'))
  }

  const handleRestore = async (id: string) => {
    const result = await restoreSession(id)
    setArchiveNotice(result.ok ? null : t('sidebar.archiveFailed'))
    if (result.ok) onNavigate?.()
  }  // 仅在切换任务/工作目录时自动展开；流式消息更新不能反复展开用户刚折叠的分组。
  useEffect(() => {
    if (!activeSessionId) return
    setCollapsedGroups((prev) => (prev.has(activeGroupKey) ? new Set([...prev].filter((key) => key !== activeGroupKey)) : prev))
  }, [activeSessionId, activeGroupKey])

  const openSearch = () => {
    useUIStore.getState().setCommandPaletteOpen(true)
    onNavigate?.()
  }

  /** 折叠/展开单个分组 */
  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // 账户入口点击：打开设置页并定位到"账户"标签（一次性 transient 标记）
  const handleOpenAccountSettings = () => {
    // 配对浏览器通过主机完成账户操作；普通移动 WebUI 仍保留原限制。
    if (isMobile && !cloudRemote) {
      alert(t('sidebar.account.mobileOnlyAlert'))
      return
    }
    useSettingsStore.getState().updateSettings({ showSettings: true, pendingSettingsTab: 'account' })
  }

  const handleMoveSession = async (targetSessionId: string, targetProjectId: string | null) => {
    const res = await useProjectStore.getState().moveSessionToProject(targetSessionId, targetProjectId)
    if (!res.ok && res.error !== '尚未落库') {
      setProjectNotice({ text: `${t('project.moveFailed')}${res.error ? `: ${res.error}` : ''}` })
    }
  }

  const handleNewTaskInProject = (projectId: string | null) => {
    dismissSessionDetails()
    if (projectId) useProjectStore.getState().createSessionInProject(projectId)
    else useChatStore.getState().createSession()
    closeAuxiliaryPages()
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      next.delete(projectId ? `project:${projectId}` : 'ungrouped')
      return next
    })
    onNavigate?.()
  }

  const renderSessionRow = (s: Session, groupKey: string, groupExpanded: boolean) => {
    const waitingApproval = !!hostPermissions[s.id]?.length || !!localPermissions[s.id]?.length || sessionStatus[s.id] === 'confirm-danger'
    const waitingAnswer = !!pendingQuestions[s.id]
    const statusLabel = waitingApproval ? t('shell.waitingApproval')
      : waitingAnswer ? t('shell.waitingAnswer')
        : sessionStatus[s.id] === 'working' ? t('sidebar.statusWorking')
          : sessionStatus[s.id] === 'error' ? t('sidebar.statusError') : undefined
    const statusColor = waitingApproval ? 'text-md-askForeground'
      : !waitingAnswer && sessionStatus[s.id] === 'error' ? 'text-md-error' : 'text-md-primary'
    const showDetails = sessionDetailsEnabled && groupExpanded && sessionDetails?.id === s.id
    const title = s.title || t('commandPalette.untitled')
    return (
      <div
        key={s.id}
        draggable={!isWebUIMode}
        onDragStart={!isWebUIMode ? (e) => { e.dataTransfer.setData('text/plain', s.id); e.dataTransfer.effectAllowed = 'move' } : undefined}
        className={`sidebar-session-row relative flex items-center gap-1 rounded-md3-sm border transition-colors ${
          activeSessionId === s.id && chatVisible
            ? 'border-dark-onSurfaceVariant/10 bg-dark-surfaceBright text-dark-onSurface'
            : 'border-transparent text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer'
        }`}
      >
        <button
          type="button"
          onClick={() => { dismissSessionDetails(); closeAuxiliaryPages(); setActiveSession(s.id); onNavigate?.() }}
          aria-current={activeSessionId === s.id && chatVisible ? 'page' : undefined}
          aria-describedby={showDetails ? sessionDetailsId : undefined}
          title={sessionDetailsEnabled ? undefined : statusLabel ? `${title} · ${statusLabel}` : title}
          onPointerEnter={(event) => { if (event.pointerType === 'mouse') showSessionDetails(s.id, event.currentTarget) }}
          onPointerLeave={(event) => { if (sessionDetailsEnabled && event.pointerType === 'mouse') scheduleDetailsDismissal() }}
          onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) showSessionDetails(s.id, event.currentTarget) }}
          onBlur={() => { if (!detailsCardHovered.current) dismissSessionDetails() }}
          className="md-focus min-h-9 min-w-0 flex-1 rounded-md3-sm py-2 pl-3 text-left text-ui-sm max-md:min-h-11"
        >
          <span className="block truncate">{title}</span>
          {statusLabel && <span className={`mt-0.5 block truncate text-ui-xs ${statusColor}`}>{statusLabel}</span>}
        </button>
        {!isWebUIMode && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); dismissSessionDetails(); setSessionMenu({ sessionId: s.id, projectId: s.projectId ?? null, anchor: e.currentTarget }) }}
            className="sidebar-session-delete md-focus flex h-8 w-7 flex-shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/60 transition-opacity hover:bg-dark-surfaceContainer hover:text-dark-onSurface max-md:h-11 max-md:w-11"
            aria-label={t('project.moveToProject')}
            title={t('project.moveToProject')}
          >
            <FolderInput size={13} />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); void handleArchive(s.id) }}
          className="sidebar-session-delete md-focus flex h-8 w-7 flex-shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/60 transition-opacity hover:bg-dark-surfaceContainer hover:text-dark-onSurface max-md:h-11 max-md:w-11"
          aria-label={t('sidebar.archiveSessionAria')}
          title={t('sidebar.archiveSessionAria')}
        >
          <Archive size={13} />
        </button>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); dismissSessionDetails(); setConfirmDeleteId(s.id) }}
          className="sidebar-session-delete md-focus mr-1 flex h-8 w-7 flex-shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/60 transition-opacity hover:bg-md-error/15 hover:text-md-error max-md:h-11 max-md:w-11"
          aria-label={t('sidebar.deleteSessionAria')}
          title={t('sidebar.deleteSessionAria')}
        >
          <Trash2 size={13} />
        </button>
        {showDetails && (
          <SessionDetailsCard
            id={sessionDetailsId}
            anchor={sessionDetails.anchor}
            title={title}
            directory={s.workingDir?.trim() || s.defaultWorkDir?.trim()}
            updatedAt={s.updatedAt}
            status={statusLabel}
            onPointerEnter={() => { detailsCardHovered.current = true; cancelDetailsTimer() }}
            onPointerLeave={() => { detailsCardHovered.current = false; scheduleDetailsDismissal() }}
          />
        )}
      </div>
    )
  }

  const searchButton = (
    <button
      type="button"
      onClick={openSearch}
      className="md-focus flex h-9 w-9 shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/80 transition-colors hover:bg-dark-onSurface/[0.06] hover:text-dark-onSurface max-md:h-11 max-md:w-11"
      title={`${t('shell.search')} (${formatShortcut({ key: 'k' })})`}
      aria-label={t('shell.search')}
    >
      <Search size={17} aria-hidden />
    </button>
  )
  const navigation = (
    <SidebarNavigation
      collapsed={collapsed}
      newChatActive={chatVisible && !activeSession?.messages.length}
      onNavigate={onNavigate}
      onOpenMore={dismissSessionDetails}
    />
  )

  if (collapsed) {
    return (
      <aside aria-label={t('shell.workspace')} className="h-full min-h-0 w-14 shrink-0 flex flex-col items-center gap-1 py-3 bg-dark-surfaceDim border-r border-dark-onSurfaceVariant/10">
        <img
          src={APP_ICON}
          alt="ClerkBox"
          className="w-8 h-8 rounded-md3-sm mb-3 object-contain"
          title="ClerkBox"
        />
        {searchButton}
        {navigation}
        <div className="flex-1" />
        {cloudRemote && (
          <button
            type="button"
            onClick={() => setBotsOpen(true)}
            className="md-focus w-9 h-9 flex items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant transition-colors"
            aria-label={t('remoteAccess.botsManage')}
            title={t('remoteAccess.botsManage')}
          >
            <Bot size={18} />
          </button>
        )}
        {!isWebUIMode && (
          <button
            type="button"
            onClick={() => setRemoteAccessOpen(true)}
            className="md-focus w-9 h-9 flex items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant transition-colors"
            aria-label={t('sidebar.remoteAccessAria')}
            title={t('sidebar.remoteAccess')}
          >
            <Globe size={18} />
          </button>
        )}
        <button
          type="button"
          onClick={() => useSettingsStore.getState().updateSettings({ showSettings: true })}
          className="md-focus w-9 h-9 flex items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant transition-colors"
          aria-label={t('sidebar.settings')}
          title={t('sidebar.settings')}
        >
          <Settings size={18} />
        </button>
        {/* 账户按钮：未登录=用户图标 / 已登录=首字母圆头像 */}
        <button
          type="button"
          onClick={handleOpenAccountSettings}
          className={`md-focus w-9 h-9 mt-1 flex items-center justify-center transition-colors ${
            accountLoggedIn && accountUser
              ? 'rounded-full text-white text-ui-xs font-semibold'
              : 'rounded-md3-sm hover:bg-dark-surfaceContainerHigh'
          }`}
          style={
            accountLoggedIn && accountUser
              ? { backgroundColor: avatarColorFor(accountUser.username) }
              : undefined
          }
          aria-label={accountLoggedIn && accountUser ? accountUser.username : t('sidebar.notLoggedIn')}
          title={accountLoggedIn && accountUser ? accountUser.username : t('sidebar.notLoggedIn')}
        >
          {accountLoggedIn && accountUser ? (
            <span aria-hidden>{initialOf(accountUser.username)}</span>
          ) : (
            <User size={18} />
          )}
        </button>
        <Suspense fallback={null}>
          {remoteAccessOpen && <RemoteAccessDialog onClose={() => setRemoteAccessOpen(false)} />}
          {botsOpen && <BotsDialog onClose={() => setBotsOpen(false)} />}
        </Suspense>
      </aside>
    )
  }

  const showSidebarResizeHandle = !collapsed && !vibe && !isMobile

  return (
    <aside
      aria-label={t('shell.workspace')}
      style={showSidebarResizeHandle ? { width: sidebarWidth } : undefined}
      className={`relative h-full min-h-0 shrink-0 flex flex-col overflow-y-auto ${vibe ? 'w-full bg-transparent' : 'w-full bg-dark-surfaceDim border-r border-dark-onSurfaceVariant/10'}`}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-3 max-md:flex-wrap max-md:px-2">
        <div className="flex min-w-0 items-center gap-2">
          <img src={APP_ICON} alt="" className="h-6 w-6 shrink-0 rounded-md3-sm max-md:ml-1 max-md:h-7 max-md:w-7" />
          <span className="text-ui-base font-semibold leading-5 tracking-tight text-dark-onSurface max-md:sr-only">
            ClerkBox
            {isWebUIMode && <span className="block text-ui-xs font-normal tracking-normal text-dark-onSurfaceVariant/70">Web UI</span>}
          </span>
        </div>
        <div className="flex items-center gap-1 max-md:ml-auto max-md:gap-0">
          {vibe ? (
            <Toolbar aria-label={t('vibe.sessions')} items={[[
              { label: t('shell.search'), icon: <Search aria-hidden />, onSelect: openSearch },
              { label: t('common.close'), icon: <X aria-hidden />, onSelect: onToggle },
            ]]} />
          ) : (
            <>
              <ModeToggle compact />
              {searchButton}
              <button
                type="button"
                onClick={onToggle}
                aria-label={t('common.close')}
                className="md-focus hidden max-md:flex w-11 h-11 -mr-1 shrink-0 items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh transition-colors text-dark-onSurfaceVariant"
              >
                <X size={18} />
              </button>
            </>
          )}
        </div>
      </div>

      {vibe && <div className="flex shrink-0 justify-center px-2 pb-3"><ModeToggle vibe /></div>}
      {navigation}

      {/* 项目分区标题 + 新建项目 + 全部折叠/展开 */}
      <div className="mx-3 flex shrink-0 items-center justify-between gap-2 pb-1 pl-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-ui-sm font-medium text-dark-onSurfaceVariant/70">{t('project.sectionTitle')}</span>
          {!isWebUIMode && (
            <button
              type="button"
              onClick={() => setEditorState({ open: true, project: null })}
              className="md-focus flex h-6 w-6 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/70 hover:bg-dark-surfaceContainer hover:text-dark-onSurface max-md:h-9 max-md:w-9"
              title={t('project.newProject')}
              aria-label={t('project.newProject')}
            >
              <Plus size={14} />
            </button>
          )}
        </div>
        <button
          type="button"
          disabled={groups.length === 0}
          onClick={() => {
            dismissSessionDetails()
            const anyExpanded = groups.some((g) => !collapsedGroups.has(g.key))
            setCollapsedGroups(anyExpanded ? new Set(groups.map((g) => g.key)) : new Set())
          }}
          className="md-focus flex h-7 w-7 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/60 transition-colors hover:bg-dark-surfaceContainer hover:text-dark-onSurface disabled:pointer-events-none disabled:opacity-30 max-md:h-11 max-md:w-11"
          title={groups.some((g) => !collapsedGroups.has(g.key)) ? t('sidebar.collapseAll') : t('sidebar.expandAll')}
          aria-label={groups.some((g) => !collapsedGroups.has(g.key)) ? t('sidebar.collapseAll') : t('sidebar.expandAll')}
        >
          {groups.some((g) => !collapsedGroups.has(g.key)) ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />}
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3" onScroll={dismissSessionDetails}>
        {projectGroups.length === 0 && ungroupedSessions.length === 0 && (
          <div className="rounded-md3-md border border-dashed border-dark-onSurfaceVariant/15 px-3 py-5">
            <p className="text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{t('project.emptyProjects')}</p>
            <p className="mt-1.5 text-ui-xs leading-relaxed text-dark-onSurfaceVariant/60">{t('shell.sidebarHint')}</p>
          </div>
        )}
        {groups.map((group, index) => {
          const groupExpanded = !collapsedGroups.has(group.key)
          const isUngrouped = !group.project
          return (
            <div
              key={group.key}
              className={`${index === projectGroups.length ? 'mt-3 border-t border-dark-onSurfaceVariant/10 pt-2 ' : ''}mb-2`}
              onDragOver={!isWebUIMode ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move' } : undefined}
              onDrop={!isWebUIMode ? (e) => {
                e.preventDefault()
                const draggedId = e.dataTransfer.getData('text/plain')
                if (draggedId) void handleMoveSession(draggedId, group.project?.id ?? null)
              } : undefined}
            >
              {/* 分组行 */}
              <div className="sidebar-session-row relative flex min-h-8 items-center rounded-md3-sm hover:bg-dark-surfaceContainer">
                <button
                  type="button"
                  onClick={() => { dismissSessionDetails(); toggleGroup(group.key) }}
                  className={`md-focus flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md3-sm px-2 py-1.5 text-left text-ui-xs transition-colors max-md:min-h-11 ${
                    groupExpanded ? 'text-dark-onSurfaceVariant' : 'text-dark-onSurfaceVariant/70'
                  }`}
                  aria-expanded={groupExpanded}
                  title={group.title}
                >
                  {group.project ? (
                    <ProjectFolderIcon rootCount={group.project.roots.length} open={groupExpanded} size={15} className="flex-shrink-0 text-dark-onSurfaceVariant/80" />
                  ) : (
                    <ChevronDown size={13} className={`flex-shrink-0 transition-transform duration-200 ${groupExpanded ? '' : '-rotate-90'}`} />
                  )}
                  <span className={`flex-1 truncate text-left ${group.project ? 'text-ui-sm font-normal' : 'text-ui-xs font-medium'}`}>{group.label}</span>
                  {group.project?.pinned && <Pin size={11} className="shrink-0 text-md-primary" aria-hidden />}
                  <span className="flex-shrink-0 text-ui-xs tabular-nums text-dark-onSurfaceVariant/60">{group.sessions.length}</span>
                  {group.project && <ChevronDown size={12} className={`flex-shrink-0 transition-transform duration-200 ${groupExpanded ? '' : '-rotate-90'}`} />}
                </button>
                {!isWebUIMode && group.project && (
                  <div className="mr-1 flex shrink-0 items-center">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); handleNewTaskInProject(group.project!.id) }}
                      className="sidebar-session-delete md-focus flex h-7 w-7 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/70 hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface max-md:h-9 max-md:w-9"
                      title={t('project.newTaskInProject')}
                      aria-label={t('project.newTaskInProject')}
                    >
                      <MessageCirclePlus size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setProjectMenu({ project: group.project!, anchor: e.currentTarget }) }}
                      className="sidebar-session-delete md-focus flex h-7 w-7 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/70 hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface max-md:h-9 max-md:w-9"
                      title={t('project.moreActions')}
                      aria-label={t('project.moreActions')}
                    >
                      <MoreHorizontal size={13} />
                    </button>
                  </div>
                )}
                {isWebUIMode && group.project && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); handleNewTaskInProject(group.project!.id) }}
                    className="md-focus mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/70 hover:bg-dark-surfaceContainerHigh"
                    title={t('project.newTaskInProject')}
                    aria-label={t('project.newTaskInProject')}
                  >
                    <MessageCirclePlus size={14} />
                  </button>
                )}
              </div>
              {/* 任务列表 */}
              <div
                className="grid transition-[grid-template-rows,opacity] duration-200 motion-reduce:transition-none"
                style={{
                  gridTemplateRows: groupExpanded ? '1fr' : '0fr',
                  opacity: groupExpanded ? 1 : 0,
                  transitionTimingFunction: 'cubic-bezier(0.23, 1, 0.32, 1)',
                }}
              >
                <div className="min-h-0 overflow-hidden" inert={!groupExpanded} aria-hidden={!groupExpanded}>
                  <div className="flex flex-col gap-1 pt-1">
                    {group.sessions.map((s) => renderSessionRow(s, group.key, groupExpanded))}
                    {group.sessions.length === 0 && group.project && groupExpanded && (
                      <button
                        type="button"
                        onClick={() => handleNewTaskInProject(group.project!.id)}
                        className="md-focus rounded-md3-sm px-3 py-1.5 text-left text-ui-xs text-dark-onSurfaceVariant/60 hover:bg-dark-surfaceContainer hover:text-dark-onSurface"
                      >
                        + {t('project.newTaskInProject')}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )
        })}

        {/* 归档区：默认收起；展开后可搜索并逐条恢复（归档不是删除，消息与目录原样保留） */}
        {archivedCount > 0 && (
          <div className="mt-3 border-t border-dark-onSurfaceVariant/10 pt-2">
            <button
              type="button"
              onClick={() => { dismissSessionDetails(); setShowArchived((value) => !value) }}
              aria-expanded={showArchived}
              className="md-focus flex min-h-8 w-full items-center gap-2 rounded-md3-sm px-2 py-1.5 text-ui-xs text-dark-onSurfaceVariant/70 transition-colors hover:bg-dark-surfaceContainer max-md:min-h-11"
            >
              <Archive size={13} className="flex-shrink-0" />
              <span className="flex-1 text-left">{t('sidebar.archivedTitle', { count: archivedCount })}</span>
              <ChevronDown size={12} className={`flex-shrink-0 transition-transform duration-200 ${showArchived ? '' : '-rotate-90'}`} />
            </button>
            {showArchived && (
              <div className="mt-1 flex flex-col gap-1">
                {vibe ? (
                  <SearchField
                    size={isMobile ? 'lg' : 'md'}
                    value={archiveQuery}
                    onValueChange={setArchiveQuery}
                    placeholder={t('sidebar.archiveSearchPlaceholder')}
                    aria-label={t('sidebar.archiveSearchPlaceholder')}
                  />
                ) : (
                  <input
                    type="search"
                    value={archiveQuery}
                    onChange={(event) => setArchiveQuery(event.target.value)}
                    placeholder={t('sidebar.archiveSearchPlaceholder')}
                    aria-label={t('sidebar.archiveSearchPlaceholder')}
                    className="md-focus min-h-8 w-full rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-transparent px-2 text-ui-xs outline-none max-md:min-h-11"
                  />
                )}
                {archivedSessions.length === 0 && (
                  <p className="px-2 py-2 text-ui-xs text-dark-onSurfaceVariant/60">{t('sidebar.archiveEmpty')}</p>
                )}
                {archivedSessions.map((s) => (
                  <div key={s.id} className="flex items-center gap-1 rounded-md3-sm px-2 py-1.5 text-ui-sm text-dark-onSurfaceVariant">
                    <span className="min-w-0 flex-1 truncate">{s.title || t('commandPalette.untitled')}</span>
                    <button
                      type="button"
                      onClick={() => void handleRestore(s.id)}
                      aria-label={t('sidebar.restoreSessionAria')}
                      title={t('sidebar.restoreSessionAria')}
                      className="md-focus flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant/60 transition-colors hover:bg-dark-surfaceContainer hover:text-dark-onSurface max-md:h-11 max-md:w-11"
                    >
                      <ArchiveRestore size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {archiveNotice && (
          <p role="alert" className="mt-2 px-2 text-ui-xs text-md-error">{archiveNotice}</p>
        )}
      </div>

      <div className="shrink-0 border-t border-dark-onSurfaceVariant/10 px-3 py-3 max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))] flex flex-col gap-1">
        {cloudRemote && (
          <button
            type="button"
            onClick={() => setBotsOpen(true)}
            className="md-focus w-full flex min-h-9 items-center gap-2.5 px-3 py-2 max-md:min-h-11 rounded-md3-sm hover:bg-dark-surfaceContainerHigh transition-colors text-ui-sm text-dark-onSurfaceVariant"
          >
            <Bot size={16} />
            <span>{t('remoteAccess.botsManage')}</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => { toggleVibeMode(); onNavigate?.() }}
          aria-pressed={vibeMode}
          aria-label={t('titlebar.vibeToggleAria')}
          title={t('titlebar.vibeEnter')}
          className={`md-focus w-full flex min-h-9 items-center gap-2.5 px-3 py-2 max-md:min-h-11 rounded-md3-sm transition-colors text-ui-sm ${
            vibeMode
              ? 'bg-md-primary/15 text-md-primary'
              : 'hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant'
          }`}
        >
          <Sparkles size={16} />
          <span>{t('titlebar.vibeCompact')}</span>
        </button>
        {/* 账户按钮（最底）：点击向上弹出账户小面板（远程访问 / 设置收纳其中） */}
        <button
          ref={avatarButtonRef}
          type="button"
          onClick={(event) => {
            if (!avatarMenuOpen) {
              const rect = event.currentTarget.getBoundingClientRect()
              setAvatarMenuPos({
                left: Math.max(8, Math.min(rect.left, window.innerWidth - 240 - 8)),
                bottom: window.innerHeight - rect.top + 6,
              })
            }
            setAvatarMenuOpen((open) => !open)
          }}
          aria-haspopup="menu"
          aria-expanded={avatarMenuOpen}
          className="md-focus w-full flex min-h-10 items-center gap-2.5 px-3 py-2 max-md:min-h-11 rounded-md3-sm hover:bg-dark-surfaceContainerHigh transition-colors text-ui-sm text-dark-onSurfaceVariant"
          aria-label={accountLoggedIn && accountUser ? accountUser.username : t('sidebar.notLoggedIn')}
          title={accountLoggedIn && accountUser ? accountUser.username : t('sidebar.account.label')}
        >
          {accountLoggedIn && accountUser ? (
            <span
              className="w-7 h-7 rounded-full flex items-center justify-center text-ui-xs font-semibold text-white flex-shrink-0"
              style={{ backgroundColor: avatarColorFor(accountUser.username) }}
              aria-hidden
            >
              {initialOf(accountUser.username)}
            </span>
          ) : (
            <User size={16} className="flex-shrink-0" />
          )}
          <span className="truncate">
            {accountLoggedIn && accountUser ? accountUser.username : t('sidebar.notLoggedIn')}
          </span>
        </button>
      </div>

      {avatarMenuOpen && createPortal(
        <>
          <div className="fixed inset-0 z-[70]" onMouseDown={() => setAvatarMenuOpen(false)} onContextMenu={(e) => { e.preventDefault(); setAvatarMenuOpen(false) }} aria-hidden />
          <div
            role="menu"
            aria-label={t('sidebar.account.label')}
            style={{ left: avatarMenuPos.left, bottom: avatarMenuPos.bottom }}
            className="fixed z-[75] w-60 max-w-[calc(100vw-16px)] rounded-md3-md border border-dark-onSurfaceVariant/15 bg-dark-surfaceDim p-1.5 text-dark-onSurface shadow-elevation-3"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => { setAvatarMenuOpen(false); handleOpenAccountSettings(); onNavigate?.() }}
              className="flex w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-left transition-colors hover:bg-dark-surfaceContainerHigh"
            >
              {accountLoggedIn && accountUser ? (
                <span
                  className="w-8 h-8 rounded-full flex items-center justify-center text-ui-xs font-semibold text-white shrink-0"
                  style={{ backgroundColor: avatarColorFor(accountUser.username) }}
                  aria-hidden
                >
                  {initialOf(accountUser.username)}
                </span>
              ) : (
                <span className="w-8 h-8 rounded-full flex items-center justify-center bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant shrink-0" aria-hidden>
                  <User size={18} />
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-ui-sm font-medium">
                {accountLoggedIn && accountUser ? accountUser.username : t('sidebar.notLoggedIn')}
              </span>
            </button>
            <div className="my-1.5 border-t border-dark-onSurfaceVariant/10" role="separator" />
            {!isWebUIMode && (
              <button
                type="button"
                role="menuitem"
                onClick={() => { setAvatarMenuOpen(false); setRemoteAccessOpen(true) }}
                className="md-focus flex min-h-9 w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-left text-ui-sm text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface"
              >
                <Globe size={16} className="shrink-0" />
                <span>{t('sidebar.remoteAccess')}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => { setAvatarMenuOpen(false); useSettingsStore.getState().updateSettings({ showSettings: true }); onNavigate?.() }}
              className="md-focus flex min-h-9 w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-left text-ui-sm text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface"
            >
              <Settings size={16} className="shrink-0" />
              <span>{t('sidebar.settings')}</span>
            </button>
          </div>
        </>,
        document.body,
      )}

      {/* Delete confirmation dialog */}
      {confirmDeleteId && (
        <ConfirmDialog
          title={t('sidebar.deleteSessionTitle')}
          message={t('sidebar.deleteSessionMsg')}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          variant="danger"
          onConfirm={() => {
            deleteSession(confirmDeleteId)
            setConfirmDeleteId(null)
          }}
          onCancel={() => setConfirmDeleteId(null)}
        />
      )}

      {projectNotice && (
        <div className="mx-3 mb-2 flex items-center gap-2 rounded-md3-sm bg-dark-surfaceContainer px-3 py-2 text-ui-xs text-dark-onSurfaceVariant">
          <span className="min-w-0 flex-1">{projectNotice.text}</span>
          {projectNotice.undoId && (
            <button
              type="button"
              onClick={() => { void useProjectStore.getState().restoreProject(projectNotice.undoId!).then(() => setProjectNotice(null)) }}
              className="md-focus shrink-0 font-medium text-md-primary hover:underline"
            >
              {t('project.undo')}
            </button>
          )}
        </div>
      )}

      {projectMenu && (
        <AnchorMenu
          anchor={projectMenu.anchor}
          ariaLabel={t('project.moreActions')}
          onClose={() => setProjectMenu(null)}
          items={[
            { id: 'new-task', label: t('project.newTaskInProject'), icon: <Plus size={13} /> },
            { id: 'edit', label: t('project.editProject') },
            { id: 'pin', label: projectMenu.project.pinned ? t('project.unpinProject') : t('project.pinProject'), icon: <Pin size={13} /> },
            { id: 'remove', label: t('project.removeProject'), danger: true },
          ]}
          onSelect={(id) => {
            const p = projectMenu.project
            if (id === 'new-task') handleNewTaskInProject(p.id)
            else if (id === 'edit') setEditorState({ open: true, project: p })
            else if (id === 'pin') {
              void useProjectStore.getState().saveProject({
                id: p.id, name: p.name, roots: p.roots.map((r) => r.path),
                primaryRoot: p.roots.find((r) => r.isPrimary)?.path ?? p.roots[0]?.path ?? null,
                pinned: !p.pinned,
              })
            } else if (id === 'remove') setConfirmRemoveProject(p)
          }}
        />
      )}

      {sessionMenu && (
        <AnchorMenu
          anchor={sessionMenu.anchor}
          ariaLabel={t('project.moveToProject')}
          onClose={() => setSessionMenu(null)}
          items={[
            ...activeProjects.map((p) => ({ id: p.id, label: p.name, icon: <FolderOpen size={13} />, checked: sessionMenu.projectId === p.id })),
            { id: '__ungrouped__', label: t('project.moveOutOfProject'), checked: !sessionMenu.projectId || !activeProjectIds.has(sessionMenu.projectId) },
          ]}
          onSelect={(id) => { void handleMoveSession(sessionMenu.sessionId, id === '__ungrouped__' ? null : id) }}
        />
      )}

      {confirmRemoveProject && (
        <ConfirmDialog
          title={t('project.removeConfirmTitle', { name: confirmRemoveProject.name })}
          message={t('project.removeConfirmMessage')}
          confirmText={t('project.removeProject')}
          cancelText={t('common.cancel')}
          onConfirm={() => {
            const target = confirmRemoveProject
            setConfirmRemoveProject(null)
            void useProjectStore.getState().deleteProject(target.id).then((res) => {
              if (res.ok) setProjectNotice({ text: t('project.removedNotice', { name: target.name }), undoId: target.id })
              else setProjectNotice({ text: res.error || t('project.removeProject') })
            })
          }}
          onCancel={() => setConfirmRemoveProject(null)}
        />
      )}

      {editorState.open && (
        <ProjectEditor
          project={editorState.project}
          onClose={() => setEditorState({ open: false, project: null })}
          onCreated={(created) => handleNewTaskInProject(created.id)}
        />
      )}

      {/* 远程访问弹窗：WebUI 的启动/停止/二维码与 IM 机器人管理都搬进了弹窗，侧栏只留开关 */}
      <Suspense fallback={null}>
        {remoteAccessOpen && <RemoteAccessDialog onClose={() => setRemoteAccessOpen(false)} />}
        {botsOpen && <BotsDialog onClose={() => setBotsOpen(false)} />}
      </Suspense>

      {showSidebarResizeHandle && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('sidebar.resizeAria')}
          title={t('sidebar.resizeAria')}
          tabIndex={0}
          onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              setSidebarWidth(sidebarWidth + (event.key === 'ArrowRight' ? 16 : -16))
            }
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            sidebarResizeRef.current = { startX: event.clientX, startWidth: sidebarWidth }
            setSidebarResizing(true)
            document.body.style.userSelect = 'none'
            document.body.style.cursor = 'col-resize'
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            const drag = sidebarResizeRef.current
            if (!drag) return
            setSidebarWidth(drag.startWidth + (event.clientX - drag.startX))
          }}
          onPointerUp={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
            stopSidebarResize()
          }}
          onPointerCancel={stopSidebarResize}
          onLostPointerCapture={stopSidebarResize}
          className="group absolute inset-y-0 right-0 z-20 w-1.5 cursor-col-resize touch-none select-none outline-none"
        >
          <div className={`h-full w-full transition-colors ${sidebarResizing ? 'bg-md-primary' : 'group-hover:bg-md-primary/50 group-focus-visible:bg-md-primary/50'}`} />
        </div>
      )}
    </aside>
  )
}
