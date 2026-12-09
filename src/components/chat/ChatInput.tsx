import { useState, useRef, useId, type KeyboardEvent as ReactKeyboardEvent, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type ChangeEvent as ReactChangeEvent, useEffect, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'
import { Send, Brain, FolderOpen, ChevronDown, ChevronRight, ArrowLeft, Square, Check, X, Store, Plus, FolderPlus, Paperclip, FileText, ShieldCheck, Hand, TriangleAlert, Slash, BookOpen, GitBranch, Target, Plug, Settings2, FoldVertical, Loader2, Layers, Lock, Clock3, Pencil, SendHorizontal, MessageSquareQuote, type LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '../../stores/settings-store'
import ReasoningEffortSlider from './ReasoningEffortSlider'
import VoiceInputButton from './VoiceInputButton'
import CommandTaskTray from './CommandTaskTray'
import { useJouleStore } from '../../stores/joule-store'
import { canSelectJouleModel } from '../../lib/joule-models'
import { useChatStore, EMPTY_CHAT_DRAFT, hasChatDraft, type QueuedMessageItem } from '../../stores/chat-store'
import { useSkillsStore } from '../../stores/skills-store'
import { useMcpStore } from '../../stores/mcp-store'
import { useGoalStore } from '../../stores/goal-store'
import { useUIStore } from '../../stores/ui-store'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import JOULE_MARK from '../../assets/joule-mark.png'
import { HARNESS_MODE_METAS, normalizeHarnessMode } from '../../lib/harness-modes'
import { isMacPlatform } from '../../lib/commands'
import type { Message, MessageAttachment, MessageSkillSnapshot, TaskMode, HarnessMode } from '../../types/agent'
import type { FileEntry, WebUICapabilities } from '../../types/ipc'
import ConfirmDialog from '../ui/ConfirmDialog'
import ClerkBoxMascot, { type ClerkBoxMood } from '../ui/ClerkBoxMascot'
import BranchSwitcher from '../git/BranchSwitcher'
import WorkSkillSwitcher from './WorkSkillSwitcher'
import { resolveAgentPhase, useAgentActivity } from './AgentStatusIndicator'
import { useIsMobile } from '../../hooks/use-mobile'
import { useShallow } from 'zustand/react/shallow'
import { useComposerQueueStore, EMPTY_QUEUE_OPERATIONS, mutateComposerQueue, refreshComposerQueue, recoverComposerQueue } from '../../lib/composer-queue'
import { useComposerToolbarFit } from '../../hooks/use-composer-toolbar-fit'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { getRemoteBootstrap, getRemoteConnection, isCloudRemoteMode, subscribeRemoteConnection } from '../../remote/browser'
import { canUseAdvisorProvider, type AdvisorSelection } from '../../lib/advisor-provider'
import { setAdvisorSelection, useAdvisorSelection } from '../../lib/advisor-selection'

const ADVISOR_MENU = Symbol('advisor')

// ── "/" 命令菜单里的命令（任务工作流 + 上下文压缩；工作流对齐 TRAE：Spec / Plan / Goal；Browser 模式不做） ──
// 上下文压缩命令：选中后出现芯片，回车即手动压缩（输入文本作为可选的压缩重点指令）
// name 为过滤用的拉丁别名，展示名统一走 nameKey（i18n）
const COMPACT_COMMAND = { id: 'compact' as const, name: 'Compact', nameKey: 'chat.cmdCompactName', icon: FoldVertical, descKey: 'chat.cmdCompactDesc' }
const TASK_COMMANDS: Array<{ id: TaskMode | 'compact'; name: string; nameKey: string; icon: LucideIcon; descKey: string }> = [
  { id: 'spec', name: 'Spec', nameKey: 'chat.cmdSpecName', icon: BookOpen, descKey: 'chat.cmdSpecDesc' },
  { id: 'plan', name: 'Plan', nameKey: 'chat.cmdPlanName', icon: GitBranch, descKey: 'chat.cmdPlanDesc' },
  { id: 'goal', name: 'Goal', nameKey: 'chat.cmdGoalName', icon: Target, descKey: 'chat.cmdGoalDesc' },
  COMPACT_COMMAND,
]

// 取路径的最后一节作为显示名（兼容 Windows/Unix 两种分隔符）
const basename = (p: string) => p.split(/[/\\]/).filter(Boolean).pop() || p
const appendFolderPath = (parent: string, name: string) => {
  const separator = parent.includes('\\') ? '\\' : '/'
  return parent.endsWith(separator) ? `${parent}${name}` : `${parent}${separator}${name}`
}

// ── 图片附件常量 ──
const MAX_IMAGES = 10
const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGE_DIM = 2048
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']

const isImagePath = (p: string) => IMAGE_EXTENSIONS.some((ext) => p.toLowerCase().endsWith(ext))

const genAttachmentId = () => `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
const FALLBACK_WEBUI_UPLOAD_LIMIT = 10 * 1024 * 1024

/** 客户端压缩图片：最长边 > MAX_IMAGE_DIM 时 canvas 等比重采样（PNG 输出 PNG，其余 JPEG 0.85；GIF 保持原样以免丢动画） */
function compressImage(dataUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      try {
        const maxDim = Math.max(img.width, img.height)
        if (maxDim <= MAX_IMAGE_DIM) {
          resolve(dataUrl)
          return
        }
        if (dataUrl.startsWith('data:image/gif')) {
          resolve(dataUrl)
          return
        }
        const scale = MAX_IMAGE_DIM / maxDim
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(img.width * scale))
        canvas.height = Math.max(1, Math.round(img.height * scale))
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(dataUrl)
          return
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        const output = dataUrl.startsWith('data:image/png')
          ? canvas.toDataURL('image/png')
          : canvas.toDataURL('image/jpeg', 0.85)
        resolve(output)
      } catch (error) {
        reject(error)
      }
    }
    img.onerror = () => reject(new Error('Failed to load image'))
    img.src = dataUrl
  })
}

/** FileReader 读 File 为 data URL */
function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

function comparableFolderPath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized
}

function parentFolderPath(value: string): string | null {
  const trimmed = value.replace(/[\\/]+$/, '') || value
  const separatorIndex = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  if (separatorIndex < 0) return null
  // Keep filesystem roots navigable but never produce an empty path.
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`
  if (separatorIndex === 0) return trimmed.slice(0, 1)
  if (separatorIndex === 2 && /^[A-Za-z]:/.test(trimmed)) return `${trimmed.slice(0, 3)}`
  const parent = trimmed.slice(0, separatorIndex)
  return parent || null
}

/** 排队条目的附件徽章：图片显示缩略图（最多 3 张叠放，多出计数），文件显示数量 */
function QueuedAttachmentBadges({ item, vibe }: { item: QueuedMessageItem; vibe: boolean }) {
  const images = (item.attachments ?? []).filter((a) => a.kind === 'image' && a.dataUrl)
  const fileCount = (item.attachments?.length ?? 0) - images.length
  if (images.length === 0 && fileCount === 0) return null
  return (
    <span className="flex items-center flex-shrink-0 gap-1">
      {images.length > 0 && (
        <span className="flex items-center -space-x-1.5">
          {images.slice(0, 3).map((a) => (
            <img
              key={a.id}
              src={a.dataUrl}
              alt={a.name}
              title={a.name}
              className={`w-5 h-5 rounded-md3-sm object-cover border ${
                vibe ? 'border-white/30' : 'border-dark-onSurfaceVariant/20'
              }`}
            />
          ))}
          {images.length > 3 && (
            <span
              className={`w-5 h-5 rounded-md3-sm border flex items-center justify-center text-[9px] ${
                vibe
                  ? 'border-white/30 text-white/70 bg-white/10'
                  : 'border-dark-onSurfaceVariant/20 text-dark-onSurfaceVariant bg-dark-surfaceContainerHighest'
              }`}
            >
              +{images.length - 3}
            </span>
          )}
        </span>
      )}
      {fileCount > 0 && (
        <span className={`flex items-center gap-0.5 text-[10px] ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant/70'}`}>
          <FileText size={10} />
          {fileCount}
        </span>
      )}
    </span>
  )
}

function ComposerMascot({ sessionId, messages, isStreaming }: {
  sessionId: string
  messages: Message[]
  isStreaming: boolean
}) {
  const activity = useAgentActivity(sessionId, isStreaming)
  const hasError = useChatStore((state) => Boolean(state.sessionErrors[sessionId]) || state.sessionStatus[sessionId] === 'error')
  const phase = activity.active ? resolveAgentPhase(messages, activity).key : null
  let mood: ClerkBoxMood = 'idle'
  if (phase === 'shell.waitingApproval') mood = 'warning'
  else if (phase === 'shell.waitingAnswer' || phase === 'chat.stopping') mood = 'waiting'
  else if (phase === 'chat.thinkingInProgress' || phase === 'chat.retrying') mood = 'thinking'
  else if (phase) mood = 'working'
  else if (hasError) mood = 'error'

  return <ClerkBoxMascot mood={mood} className="pointer-events-none absolute bottom-full left-1 mb-1 h-8 w-8" />
}

interface ChatInputProps {
  sessionId: string
  onSend: (content: string, attachments?: MessageAttachment[], taskMode?: TaskMode, skills?: MessageSkillSnapshot[]) => Promise<boolean>
  onManualCompact?: (instructions?: string) => Promise<boolean>
  isCompacting?: boolean
  isStopping?: boolean
  onStop?: () => void
  isStreaming?: boolean
  /** 立即发送排队消息：中断当前运行 → 等收尾 → 移出队列 → 立即发出（use-agent.sendQueuedNow） */
  onSendNow?: (item: QueuedMessageItem) => void
  /** 消息入队后通知触发一次 flush 检查（兜住"入队瞬间 run 恰好结束"的竞态窗口） */
  onEnqueueQueued?: () => void
  variant?: 'default' | 'welcome'
  vibe?: boolean
  showMascot?: boolean
}

export default function ChatInput({ sessionId, onSend, onManualCompact, isCompacting, isStopping, onStop, isStreaming, onSendNow, onEnqueueQueued, variant = 'default', vibe = false, showMascot = true }: ChatInputProps) {
  const { t, i18n } = useTranslation()
  const cloudRemote = isCloudRemoteMode()
  const cloudFilesEnabled = !cloudRemote || getRemoteBootstrap()?.capabilities.files === true
  const [remoteConnected, setRemoteConnected] = useState(() => !cloudRemote || getRemoteConnection().state === 'connected')
  useEffect(() => {
    if (!cloudRemote) return
    const sync = () => setRemoteConnected(getRemoteConnection().state === 'connected')
    sync()
    return subscribeRemoteConnection(sync)
  }, [cloudRemote])
  const activeSessionId = sessionId
  const draft = useChatStore((state) => state.drafts[sessionId] ?? EMPTY_CHAT_DRAFT)
  const submitting = useChatStore((state) => state.draftSubmitting[sessionId] ?? false)
  const rewinding = useChatStore((state) => state.rewindingSessionIds.has(sessionId))
  const rewindRevision = useChatStore((state) => state.rewindRevisions[sessionId] ?? 0)
  const queueOperations = useComposerQueueStore((state) => state.operations[sessionId] ?? EMPTY_QUEUE_OPERATIONS)
  const queueDraftBlocked = Object.values(queueOperations).some((operation) =>
    operation.kind !== 'remove' && (operation.status === 'unknown' || operation.status === 'recovered'))
  const [feedback, setFeedback] = useState<string | null>(null)
  const [refreshingQueue, setRefreshingQueue] = useState(false)
  const [queueRecoveryId, setQueueRecoveryId] = useState<string | null>(null)
  const toolbarRef = useComposerToolbarFit()
  const { content, taskMode, compactMode, attachments } = draft
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const setContent = (value: string | ((current: string) => string)) => {
    const current = useChatStore.getState().drafts[sessionId] ?? EMPTY_CHAT_DRAFT
    useChatStore.getState().updateDraft(sessionId, { content: typeof value === 'function' ? value(current.content) : value })
  }
  const insertVoiceText = (text: string, selection: { start: number; end: number }) => {
    const current = useChatStore.getState().drafts[sessionId]?.content ?? ''
    const start = Math.max(0, Math.min(selection.start, current.length))
    const end = Math.max(start, Math.min(selection.end, current.length))
    const next = `${current.slice(0, start)}${text}${current.slice(end)}`
    setContent(next)
    requestAnimationFrame(() => {
      const textarea = textareaRef.current
      if (!textarea) return
      const caret = start + text.length
      textarea.focus()
      textarea.setSelectionRange(caret, caret)
    })
  }
  const setTaskMode = (value: TaskMode | null) => useChatStore.getState().updateDraft(sessionId, { taskMode: value })
  const setCompactMode = (value: boolean) => useChatStore.getState().updateDraft(sessionId, { compactMode: value })
  const [pendingQueuedEdit, setPendingQueuedEdit] = useState<QueuedMessageItem | null>(null)
  const [folderSelecting, setFolderSelecting] = useState(false)
  const [attachSelecting, setAttachSelecting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const currentAttachments = () => useChatStore.getState().drafts[sessionId]?.attachments ?? []
  const remoteFileInputRef = useRef<HTMLInputElement>(null)
  const [webuiCapabilities, setWebuiCapabilities] = useState<WebUICapabilities | null>(null)
  const [remoteFolderPickerOpen, setRemoteFolderPickerOpen] = useState(false)
  const [remoteFolderPath, setRemoteFolderPath] = useState('')
  const [remoteFolderAddress, setRemoteFolderAddress] = useState('')
  const [remoteFolderEntries, setRemoteFolderEntries] = useState<FileEntry[]>([])
  const [remoteFolderLoading, setRemoteFolderLoading] = useState(false)
  const remoteFolderRequest = useRef(0)
  const folderPickerPanelRef = useModalAccessibility(() => setRemoteFolderPickerOpen(false), undefined, { active: remoteFolderPickerOpen })

  const commitAttachments = (next: MessageAttachment[]) => {
    // 图片压缩/上传可能跨过一次撤回；旧异步任务不能污染已恢复的消息草稿。
    if ((useChatStore.getState().rewindRevisions[sessionId] ?? 0) !== rewindRevision) return
    useChatStore.getState().updateDraft(sessionId, { attachments: next })
  }

  const addImageAttachment = (dataUrl: string, name: string, path?: string) => {
    const prev = currentAttachments()
    const images = prev.filter((a) => a.kind === 'image')
    const totalBytes = images.reduce((sum, a) => sum + (a.dataUrl?.length ?? 0), 0) + dataUrl.length
    if (images.length >= MAX_IMAGES || totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      setFeedback(t('chat.attachLimit'))
      return
    }
    commitAttachments([...prev, {
      id: genAttachmentId(),
      kind: 'image',
      name,
      mimeType: dataUrl.slice(5, dataUrl.indexOf(';')),
      dataUrl,
      path: path || undefined,
      size: dataUrl.length,
    }])
  }

  const addFileAttachment = (name: string, path: string) => {
    commitAttachments([...currentAttachments(), { id: genAttachmentId(), kind: 'file', name, path }])
  }

  const removeAttachment = (id: string) => {
    commitAttachments(currentAttachments().filter((a) => a.id !== id))
  }

  const webuiUploadEnabled = isWebUIMode && cloudFilesEnabled
  const hostFolderEnabled = isWebUIMode && cloudFilesEnabled
  const remoteUploadLimit = webuiCapabilities?.maxUploadBytes || FALLBACK_WEBUI_UPLOAD_LIMIT
  // 只订阅输入区实际使用的字段，避免聊天流式更新或无关设置变化重绘整个输入面板。
  const settings = useSettingsStore(useShallow((s) => ({
    mcpServers: s.mcpServers,
    providers: s.providers,
    activeProviderId: s.activeProviderId,
    activeModelId: s.activeModelId,
    reasoningEffort: s.reasoningEffort,
    enableThinking: s.enableThinking,
    approvalMode: s.approvalMode,
    model: s.model,
    // 通用模式下占位符换成工作导向文案
    interfaceMode: s.interfaceMode,
    sendShortcut: s.sendShortcut,
    showExecutionMascot: s.showExecutionMascot,
    updateSettings: s.updateSettings,
    activateModel: s.activateModel,
  })))
  // Joule 账号：只取模型菜单与一次性提示需要的字段
  const jouleStatus = useJouleStore((s) => s.status)
  const joulePlan = useJouleStore((s) => s.plan)
  const jouleSubscription = useJouleStore((s) => s.subscription)
  const jouleNotice = useJouleStore((s) => s.notice)
  const dismissJouleNotice = useJouleStore((s) => s.dismissNotice)
  const jouleUnlocked = canSelectJouleModel({ plan: joulePlan, subscription: jouleSubscription, status: jouleStatus })
  const { sessions, createSession, updateSessionWorkingDir, setSessionHarnessMode, recentsFolders, pushRecentFolder } = useChatStore(
    useShallow((s) => ({
      sessions: s.sessions,
      createSession: s.createSession,
      updateSessionWorkingDir: s.updateSessionWorkingDir,
      setSessionHarnessMode: s.setSessionHarnessMode,
      recentsFolders: s.recentsFolders,
      pushRecentFolder: s.pushRecentFolder,
    }))
  )
  const currentSession = sessions.find((s) => s.id === activeSessionId)
  const defaultWorkDir = currentSession?.defaultWorkDir
  const effectiveWorkDir = currentSession?.workingDir || defaultWorkDir

  // 排队消息：仅订阅当前会话的队列（数组引用只在入队/移除时变化，流式高频 set 不经过它）
  const queuedMessages = useChatStore((s) => (activeSessionId ? s.queuedMessages[activeSessionId] : undefined))

  useEffect(() => {
    if (!isWebUIMode) return
    void ipc.getWebUICapabilities()
      .then(setWebuiCapabilities)
      .catch((error) => console.error('Failed to load WebUI capabilities:', error))
  }, [])

  // 移动端（WebUI 窄屏）适配：更大的触控目标、底部抽屉面板、虚拟键盘避让
  const isMobile = useIsMobile()
  // 虚拟键盘遮挡高度（visualViewport 与布局视口的高度差），>0 时抬高输入区
  const [kbOffset, setKbOffset] = useState(0)

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv || !isMobile) { setKbOffset(0); return }
    const update = () => {
      const overlap = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
      setKbOffset(overlap)
    }
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    update()
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [isMobile])

  const [showModelMenu, setShowModelMenu] = useState(false)
  // 模型与思考概览 → Joule 和自定义入口 → 供应商列表 → 具体供应商
  const [modelMenuLevel, setModelMenuLevel] = useState<string | typeof ADVISOR_MENU>('overview')
  const [advisorWorkspaceSessionId, setAdvisorWorkspaceSessionId] = useState<string>()
  const [savingAdvisorSelection, setSavingAdvisorSelection] = useState(false)
  const advisorSelection = useAdvisorSelection(sessionId)
  const showAdvisor = !isWebUIMode && !cloudRemote && advisorWorkspaceSessionId === sessionId && Boolean(currentSession)
  const modelMenuId = useId()
  const modelMenuRef = useRef<HTMLDivElement>(null)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const modelPanelFirstControlRef = useRef<HTMLButtonElement>(null)
  const modelPanelRef = useModalAccessibility(() => setShowModelMenu(false), modelPanelFirstControlRef, {
    active: isMobile && showModelMenu,
  })

  useLayoutEffect(() => {
    if (!showModelMenu) return
    if (modelPanelRef.current) modelPanelRef.current.scrollTop = 0
    modelPanelFirstControlRef.current?.focus({ preventScroll: true })
  }, [modelMenuLevel, modelPanelRef, showModelMenu])

  useEffect(() => {
    if (isWebUIMode || cloudRemote || !showModelMenu) return
    let current = true
    void ipc.workspaceIsLocalSession(sessionId).then((local) => {
      if (current) setAdvisorWorkspaceSessionId(local ? sessionId : undefined)
    }).catch(() => {
      if (current) setAdvisorWorkspaceSessionId(undefined)
    })
    return () => { current = false }
  }, [cloudRemote, sessionId, showModelMenu])

  // Harness 模式下拉（新对话可选一次，开始后锁定为标识）
  const [showHarnessMenu, setShowHarnessMenu] = useState(false)
  const harnessMenuRef = useRef<HTMLDivElement>(null)
  const harnessTriggerRef = useRef<HTMLButtonElement>(null)
  // 展开/收起动画：测量面板实际高度，max-height 0↔实高平滑过渡
  const harnessPanelRef = useRef<HTMLDivElement>(null)
  const [harnessPanelHeight, setHarnessPanelHeight] = useState(0)
  useLayoutEffect(() => {
    if (showHarnessMenu) setHarnessPanelHeight(harnessPanelRef.current?.offsetHeight ?? 0)
  }, [showHarnessMenu])

  // 工作目录 popover 状态
  const [showFolderPopover, setShowFolderPopover] = useState(false)
  const folderPopoverRef = useRef<HTMLDivElement>(null)
  const folderTriggerRef = useRef<HTMLButtonElement>(null)

  // 切换到某个目录的授权弹窗：选中的目录在弹窗中确认后才生效
  // 豁免：recents 列表里的目录（已经授权过）+ 会话默认目录（用户从未改过，不算授权过）
  const [pendingFolder, setPendingFolder] = useState<string | null>(null)

  // Approval dropdown state（Agent 操作审批：手动 / 自动 / 完全访问）
  const [showApprovalMenu, setShowApprovalMenu] = useState(false)
  // 完全访问切换确认（对齐 ZCode 的 YOLO 门）：点「完全访问」先弹风险确认，
  // 勾选「我已了解风险」才能放行；每次切换都重新勾，不记忆。
  const [fullAccessConfirm, setFullAccessConfirm] = useState(false)
  const [fullAccessAck, setFullAccessAck] = useState(false)
  const fullAccessPanelRef = useModalAccessibility(() => setFullAccessConfirm(false), undefined, { active: fullAccessConfirm })
  const approvalMenuRef = useRef<HTMLDivElement>(null)
  const approvalTriggerRef = useRef<HTMLButtonElement>(null)

  // "/" 命令菜单状态（任务工作流 + 技能；输入框即过滤框，"/" 后文本为过滤词）
  const [showCommandMenu, setShowCommandMenu] = useState(false)
  const commandMenuRef = useRef<HTMLDivElement>(null)
  const inputBoxRef = useRef<HTMLDivElement>(null)
  const [commandHighlight, setCommandHighlight] = useState(0)

  // 按字段订阅：skills 用于下拉菜单展示所有已安装技能，sessionSkillIds 用于判断激活态
  const skills = useSkillsStore((s) => s.skills)
  const sessionSkillIds = useSkillsStore((s) => s.sessionSkillIds)
  const toggleSessionSkill = useSkillsStore((s) => s.toggleSessionSkill)
  const { setShowSkillStore } = useUIStore()
  const activeSkills = skills.filter((s) => sessionSkillIds.includes(s.id))

  // MCP 服务器（"/" 菜单里可快速启停；连接状态点来自主进程推送）
  const mcpServers = settings.mcpServers ?? []
  const mcpStatuses = useMcpStore((s) => s.statuses)

  // ── "/" 命令菜单：过滤 + 键盘导航 + 选择 ──
  // 过滤词 = 输入框中 "/" 之后的文本（菜单打开时输入框即搜索框，对齐 TRAE 交互）
  const commandQuery = showCommandMenu && content.startsWith('/') ? content.slice(1).trim().toLowerCase() : ''
  const filteredCommands = TASK_COMMANDS.filter((c) =>
    !commandQuery || c.name.toLowerCase().includes(commandQuery) || t(c.nameKey).toLowerCase().includes(commandQuery) || t(c.descKey).toLowerCase().includes(commandQuery)
  )
  const filteredSkills = skills.filter((s) =>
    !commandQuery || s.name.toLowerCase().includes(commandQuery) || (s.description || '').toLowerCase().includes(commandQuery)
  )
  const filteredMcp = mcpServers.filter((s) =>
    !commandQuery || s.name.toLowerCase().includes(commandQuery)
  )
  const commandFlatCount = filteredCommands.length + filteredSkills.length + filteredMcp.length
  const commandSafeHighlight = commandFlatCount > 0 ? Math.min(commandHighlight, commandFlatCount - 1) : 0

  /** 关闭命令菜单；若输入框只剩触发用的 "/" 则一并清掉 */
  const closeCommandMenu = () => {
    setShowCommandMenu(false)
    setContent((v) => (v.trim() === '/' ? '' : v))
  }

  /** 点击 "/" 按钮打开命令菜单：空输入时补一个 "/" 作为过滤前缀并聚焦输入框 */
  const openCommandMenu = () => {
    if (isStreaming) return
    setShowCommandMenu(true)
    setCommandHighlight(0)
    setContent((v) => (v.trim() === '' ? '/' : v))
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  /** 选中命令菜单某项：命令 → 设置任务芯片并关闭；压缩 → 设置压缩芯片并关闭；技能 → 切换激活态并保持菜单（可连续多选）；MCP → 切换启停 */
  const selectCommandItem = (kind: 'command' | 'skill' | 'mcp', id: string) => {
    if (kind === 'command') {
      // 只清掉以 "/" 开头的过滤前缀（菜单触发态），保留用户已输入的正文，避免临时切换模式时丢字
      // 压缩与任务工作流互斥：选中其一即清除另一个，避免残留脏状态
      if (id === COMPACT_COMMAND.id) {
        setTaskMode(null)
        setCompactMode(true)
        setContent((v) => (v.startsWith('/') ? '' : v))
        setShowCommandMenu(false)
        requestAnimationFrame(() => textareaRef.current?.focus())
        return
      }
      setCompactMode(false)
      setTaskMode(id as TaskMode)
      setContent((v) => (v.startsWith('/') ? '' : v))
      setShowCommandMenu(false)
      requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    if (kind === 'mcp') {
      // 翻转 enabled；settings 变化由 mcp-store 订阅自动同步到主进程（连接/断开 + 工具注入）
      settings.updateSettings({
        mcpServers: mcpServers.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)),
      })
      return
    }
    toggleSessionSkill(id, effectiveWorkDir || undefined)
  }

  /** 排队消息三个操作：编辑（回填输入框并移出队列）/ 立即发送（中断并立即发出）/ 删除 */
  const applyQueuedEdit = async (item: QueuedMessageItem) => {
    const state = useChatStore.getState()
    if (!activeSessionId || state.draftSubmitting[sessionId] || state.rewindingSessionIds.has(sessionId)) return
    if (!state.queuedMessages[sessionId]?.some((queued) => queued.id === item.id)) return
    if (!(await mutateComposerQueue(sessionId, item, 'edit'))) return
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto'
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`
        textareaRef.current.focus()
      }
    })
  }

  const handleQueuedEdit = (item: QueuedMessageItem) => {
    if (!remoteConnected) return
    if (hasChatDraft(useChatStore.getState().drafts[sessionId])) setPendingQueuedEdit(item)
    else void applyQueuedEdit(item)
  }

  const submitDraft = async (text: string, files?: MessageAttachment[], mode?: TaskMode, skills?: MessageSkillSnapshot[]) => {
    const state = useChatStore.getState()
    if (state.draftSubmitting[sessionId] || state.rewindingSessionIds.has(sessionId)) return
    const sentDraft = state.drafts[sessionId] ?? EMPTY_CHAT_DRAFT
    state.setDraftSubmitting(sessionId, true)
    try {
      if (await onSend(text, files, mode, skills)) {
        useChatStore.getState().clearDraft(sessionId, sentDraft)
      }
    } catch (error) {
      if (useChatStore.getState().sessions.some((session) => session.id === sessionId)) {
        useChatStore.getState().setSessionError(sessionId, error instanceof Error ? error.message : String(error))
      }
    } finally {
      useChatStore.getState().setDraftSubmitting(sessionId, false)
    }
  }

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 200)}px`
  }, [content])

  const handleQueuedSendNow = (item: QueuedMessageItem) => {
    if (!remoteConnected) return
    onSendNow?.(item)
  }

  const handleQueuedRemove = async (item: QueuedMessageItem) => {
    if (!remoteConnected) return
    if (!activeSessionId) return
    await mutateComposerQueue(sessionId, item, 'remove')
  }

  const handleSend = () => {
    if (!remoteConnected || savingAdvisorSelection) return
    if (useChatStore.getState().draftSubmitting[sessionId] || useChatStore.getState().rewindingSessionIds.has(sessionId) || queueDraftBlocked || isStopping) return
    const trimmed = content.trim()
    // AI 运行/压缩中：消息进入排队组件（可编辑/立即发送/删除，运行结束后 FIFO 自动发出）。
    // 排队条目按普通消息的完整语义入队（附件/任务芯片/技能快照原样保留，发出时透传）。
    // 压缩芯片是即时动作无法排队，忙碌时选中会随消息一并清除。
    if (isStreaming || isCompacting) {
      if (!activeSessionId) return
      if (!trimmed && attachments.length === 0) return
      if (trimmed.length > 50000) {
        setFeedback(t('chat.messageTooLong'))
        return
      }
      // 非视觉模型：无磁盘路径的图片无法降级为路径引用，排队时同样拦截
      if (!imageSupported && attachments.some((a) => a.kind === 'image' && !a.path)) {
        setFeedback(t('chat.imageBlocked'))
        return
      }
      const queuedItem: QueuedMessageItem = {
        id: `queued-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        content: trimmed,
        ...(attachments.length ? { attachments } : {}),
        ...(taskMode ? { taskMode } : {}),
        ...(activeSkills.length
          ? { skills: activeSkills.map(({ id, name, icon, slug }) => ({ id, name, icon, slug })) }
          : {}),
        queuedAt: Date.now(),
      }
      void mutateComposerQueue(sessionId, queuedItem, 'enqueue').then((accepted) => {
        if (accepted) onEnqueueQueued?.()
      })
      return
    }
    // /goal 子命令（对齐 Claude Code）：
    //  - `/goal <条件>`：设定会话级目标并把条件作为首条消息发送（立即开始执行）
    //  - `/goal clear|stop|off|reset|cancel`：清除当前目标
    //  无参数的 /goal 不在此处理（走命令菜单的芯片流程，用户接着输入条件正文）
    if (/^\/goal\s+\S/i.test(trimmed)) {
      const goalArg = trimmed.replace(/^\/goal\s+/i, '').trim()
      if (/^(clear|stop|off|reset|cancel)$/i.test(goalArg)) {
        if (activeSessionId) useGoalStore.getState().clearGoal(activeSessionId)
        setContent('')
        return
      }
      void submitDraft(goalArg, attachments.length ? attachments : undefined, 'goal', undefined)
      return
    }
    // 压缩模式：回车执行手动压缩（输入文本作为可选自定义指令），不走普通消息发送
    if (compactMode) {
      if (!onManualCompact) return
      const sentDraft = useChatStore.getState().drafts[sessionId] ?? EMPTY_CHAT_DRAFT
      useChatStore.getState().setDraftSubmitting(sessionId, true)
      void onManualCompact(trimmed || undefined).then((accepted) => {
        if (accepted) useChatStore.getState().clearDraft(sessionId, sentDraft)
      }).catch((error: unknown) => {
        useChatStore.getState().setSessionError(sessionId, error instanceof Error ? error.message : String(error))
      }).finally(() => useChatStore.getState().setDraftSubmitting(sessionId, false))
      return
    }
    // 显式 /<skill-slug> 激活：消息以已安装技能的 slug 开头 → 自动激活该技能并剥离前缀，
    // 剩余文本作为正文发送（对齐提示词的 Slash Activation 规则；未命中技能的 "/" 前缀不拦截）
    const slashSkillMatch = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/)
    if (slashSkillMatch) {
      const matchedSkill = skills.find((s) => s.slug.toLowerCase() === slashSkillMatch[1].toLowerCase())
      if (matchedSkill) {
        const rest = (slashSkillMatch[2] || '').trim()
        // 仅激活、无正文无附件：清掉 "/slug" 留在输入态（芯片出现），等用户补充任务描述
        if (!rest && attachments.length === 0) {
          setContent('')
          if (textareaRef.current) {
            textareaRef.current.style.height = 'auto'
          }
          return
        }
        if (!sessionSkillIds.includes(matchedSkill.id)) {
          void toggleSessionSkill(matchedSkill.id, effectiveWorkDir || undefined)
        }
        const skillSnapshots: MessageSkillSnapshot[] = [
          ...activeSkills.filter((s) => s.id !== matchedSkill.id),
          matchedSkill,
        ].map(({ id, name, icon, slug }) => ({ id, name, icon, slug }))
        void submitDraft(
          rest,
          attachments.length ? attachments : undefined,
          taskMode ?? undefined,
          skillSnapshots
        )
        return
      }
    }
    if (!trimmed && attachments.length === 0) return
    if (trimmed.length > 50000) {
      setFeedback(t('chat.messageTooLong'))
      return
    }
    // 非视觉模型：无磁盘路径的图片（如粘贴的截图）无法降级为路径引用，直接拦截
    if (!imageSupported && attachments.some((a) => a.kind === 'image' && !a.path)) {
      setFeedback(t('chat.imageBlocked'))
      return
    }
    const skillSnapshots: MessageSkillSnapshot[] = activeSkills.map(({ id, name, icon, slug }) => ({
      id,
      name,
      icon,
      slug,
    }))
    void submitDraft(
      trimmed,
      attachments.length ? attachments : undefined,
      taskMode ?? undefined,
      skillSnapshots.length ? skillSnapshots : undefined
    )
  }

  const attachRemoteFile = async (file: File) => {
    if (!remoteConnected) return
    if (!cloudFilesEnabled) { setFeedback(t('remoteAccess.cloudFilesDisabled')); return }
    if (file.size > remoteUploadLimit) {
      setFeedback(t('chat.attachSizeLimit', { name: file.name, limit: Math.round(remoteUploadLimit / (1024 * 1024)) }))
      return
    }
    try {
      const uploaded = await ipc.uploadWebUIFile(file)
      if (file.type.startsWith('image/') || isImagePath(file.name)) {
        const dataUrl = await readFileAsDataURL(file)
        const compressed = await compressImage(dataUrl)
        addImageAttachment(compressed, file.name || uploaded.name, uploaded.path)
      } else {
        addFileAttachment(file.name || uploaded.name, uploaded.path)
      }
    } catch (error) {
      console.error('Failed to upload WebUI file:', error)
      setFeedback(t('chat.attachUploadFailed', { name: file.name || 'file' }))
    }
  }

  const handleRemoteFiles = async (files: File[]) => {
    if (files.length === 0) return
    setAttachSelecting(true)
    try {
      for (const file of files) await attachRemoteFile(file)
    } finally {
      setAttachSelecting(false)
    }
  }

  const handleRemoteFileInputChange = (event: ReactChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || [])
    event.target.value = ''
    void handleRemoteFiles(files)
  }

  // ── 附件入口 1：附件按钮（系统文件选择器，多选，图片与任意文件） ──
  const openAttachPicker = async () => {
    if (!remoteConnected) return
    if (!cloudFilesEnabled) { setFeedback(t('remoteAccess.cloudFilesDisabled')); return }
    if (attachSelecting) return
    if (isWebUIMode) {
      remoteFileInputRef.current?.click()
      return
    }
    setAttachSelecting(true)
    try {
      const paths = await ipc.selectChatFiles()
      if (paths) {
        for (const p of paths) {
          if (isImagePath(p)) {
            try {
              const dataUrl = await ipc.readImageFileBase64(p)
              const compressed = await compressImage(dataUrl)
              addImageAttachment(compressed, basename(p), p)
            } catch {
              setFeedback(t('chat.attachReadFailed'))
            }
          } else {
            addFileAttachment(basename(p), p)
          }
        }
      }
    } catch (error) {
      console.error('Failed to select chat files:', error)
    } finally {
      setAttachSelecting(false)
    }
  }

  // ── 附件入口 2：粘贴（剪贴板图片 → base64 图片附件；复制的磁盘文件 → 路径引用） ──
  // 同步遍历 clipboardData.items 取 File（await 之后剪贴板数据可能失效），再异步读取。
  // 只在真正消费了至少一个条目时 preventDefault，绝不拦截纯文本粘贴。
  const handlePaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items
    if (!items) return
    if (!remoteConnected && Array.from(items).some(item => item.kind === 'file')) {
      e.preventDefault()
      setFeedback(t('remoteAccess.cloudDisconnected'))
      return
    }
    if (!cloudFilesEnabled && Array.from(items).some(item => item.kind === 'file')) {
      e.preventDefault()
      setFeedback(t('remoteAccess.cloudFilesDisabled'))
      return
    }
    const imageFiles: File[] = []
    const pathFiles: Array<{ name: string; path: string }> = []
    const remoteFiles: File[] = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (!file) continue
      if (file.type.startsWith('image/')) {
        imageFiles.push(file)
      } else {
        // file.type 可能为空（部分平台复制的磁盘文件），只要能取到真实路径就按文件引用入列
        const p = ipc.getPathForFile(file)
        if (p) pathFiles.push({ name: file.name, path: p })
        else if (webuiUploadEnabled) remoteFiles.push(file)
      }
    }
    if (imageFiles.length === 0 && pathFiles.length === 0 && remoteFiles.length === 0) return
    e.preventDefault()
    void (async () => {
      for (const file of imageFiles) {
        try {
          if (webuiUploadEnabled && file.size > remoteUploadLimit) {
            setFeedback(t('chat.attachSizeLimit', { name: file.name, limit: Math.round(remoteUploadLimit / (1024 * 1024)) }))
            continue
          }
          const dataUrl = await readFileAsDataURL(file)
          const compressed = await compressImage(dataUrl)
          if (webuiUploadEnabled) {
            const uploaded = await ipc.uploadWebUIFile(file)
            addImageAttachment(compressed, file.name || 'image.png', uploaded.path)
          } else {
            addImageAttachment(compressed, file.name || 'image.png')
          }
        } catch {
          setFeedback(t('chat.attachReadFailed'))
        }
      }
      for (const { name, path } of pathFiles) {
        addFileAttachment(name, path)
      }
      if (remoteFiles.length > 0) await handleRemoteFiles(remoteFiles)
    })()
  }

  // ── 附件入口 3：拖拽（图片文件 → 图片附件（带路径）；其他文件 → 路径引用） ──
  const handleDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(true)
  }

  const handleDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(false)
    if (!remoteConnected) { setFeedback(t('remoteAccess.cloudDisconnected')); return }
  }

  const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(false)
    if (!cloudFilesEnabled) { setFeedback(t('remoteAccess.cloudFilesDisabled')); return }
    // 同步取 FileList（事件结束后可能失效），路径解析与读取异步进行
    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) return
    if (webuiUploadEnabled) {
      void handleRemoteFiles(files)
      return
    }
    void (async () => {
      for (const file of files) {
        const p = ipc.getPathForFile(file)
        if (file.type.startsWith('image/')) {
          try {
            const dataUrl = await readFileAsDataURL(file)
            const compressed = await compressImage(dataUrl)
            addImageAttachment(compressed, file.name, p || undefined)
          } catch {
            setFeedback(t('chat.attachReadFailed'))
          }
        } else if (p) {
          addFileAttachment(file.name, p)
        }
      }
    })()
  }

  /** 输入框 onChange：空输入框输入 "/" 打开命令菜单；菜单打开时 "/" 后文本即过滤词；
   *  删掉 "/" 或改为普通文本则关闭菜单 */
  const handleTextareaChange = (e: ReactChangeEvent<HTMLTextAreaElement>) => {
    const v = e.target.value
    setContent(v)
    if (v.startsWith('/')) {
      if (!showCommandMenu) {
        setShowCommandMenu(true)
        setCommandHighlight(0)
      }
    } else if (showCommandMenu) {
      closeCommandMenu()
    }
  }

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const isEnter = e.key === 'Enter'
    if (isEnter && (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)) return
    const modifierEnter = settings.sendShortcut === 'modifier-enter'
    const sendOnEnter = isEnter && !e.shiftKey && (!modifierEnter || (
      !e.altKey && (isMacPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
    ))
    // /goal 带参快捷解析：`/goal <条件>` / `/goal clear` 直接回车发送（对齐 Claude Code 一行式输入），
    // 绕过命令菜单（菜单 Enter 会把文本清成芯片模式）。无参数的 /goal 落回菜单选中 Goal 芯片。
    if (isEnter && showCommandMenu && /^\/goal\s+\S/i.test(content)) {
      if (sendOnEnter) {
        e.preventDefault()
        handleSend()
      }
      return
    }
    // 命令菜单打开时：↑↓ 导航、Enter 选中、Esc 关闭（优先于发送逻辑）
    if (showCommandMenu && commandFlatCount > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setCommandHighlight((commandSafeHighlight + 1) % commandFlatCount)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setCommandHighlight((commandSafeHighlight - 1 + commandFlatCount) % commandFlatCount)
        return
      }
      if (isEnter && !e.shiftKey) {
        e.preventDefault()
        if (commandSafeHighlight < filteredCommands.length) {
          selectCommandItem('command', filteredCommands[commandSafeHighlight].id)
        } else if (commandSafeHighlight < filteredCommands.length + filteredSkills.length) {
          selectCommandItem('skill', filteredSkills[commandSafeHighlight - filteredCommands.length].id)
        } else {
          selectCommandItem('mcp', filteredMcp[commandSafeHighlight - filteredCommands.length - filteredSkills.length].id)
        }
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        closeCommandMenu()
        return
      }
    }
    if (sendOnEnter) {
      e.preventDefault()
      handleSend()
    }
    // 空输入框按 Backspace：先移除任务工作流芯片 / 压缩芯片
    if (e.key === 'Backspace' && !content) {
      if (taskMode) {
        e.preventDefault()
        setTaskMode(null)
      } else if (compactMode) {
        e.preventDefault()
        setCompactMode(false)
      }
    }
  }

  const handleInput = () => {
    const el = textareaRef.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = Math.min(el.scrollHeight, 200) + 'px'
    }
  }

  // 申请切换到某个目录。规则：
  //  - 等于会话默认目录：免授权
  //  - 已经在 recents 列表里：免授权（之前已授权过）
  //  - 其他：弹授权弹窗让用户确认
  const requestSetFolder = (dir: string) => {
    setShowFolderPopover(false)
    if (!dir) return

    // 欢迎页首次渲染时会话可能还没完成初始化；异步选择器返回后也不能依赖旧闭包。
    const initialState = useChatStore.getState()
    const activeId = initialState.activeSessionId || activeSessionId
    const sessionId = activeId && initialState.sessions.some((session) => session.id === activeId)
      ? activeId
      : createSession()
    if (!sessionId) return
    const latestState = useChatStore.getState()
    const latestSession = latestState.sessions.find((session) => session.id === sessionId)
    const latestEffectiveWorkDir = latestSession?.workingDir || latestSession?.defaultWorkDir || effectiveWorkDir
    const latestDefaultWorkDir = latestSession?.defaultWorkDir || defaultWorkDir
    const latestRecentsFolders = latestState.recentsFolders.length > 0 ? latestState.recentsFolders : recentsFolders

    if (latestEffectiveWorkDir && comparableFolderPath(dir) === comparableFolderPath(latestEffectiveWorkDir)) return // 已经是这个目录
    const isDefault = latestDefaultWorkDir && comparableFolderPath(dir) === comparableFolderPath(latestDefaultWorkDir)
    const isRecents = latestRecentsFolders.some((p) => comparableFolderPath(p) === comparableFolderPath(dir))
    if (isDefault || isRecents) {
      applyFolder(dir, sessionId)
    } else {
      setPendingFolder(dir)
    }
  }

  // 真正切换工作目录：更新 session + 加入 recents（默认目录也加入 recents，这样下次切换可以免授权）
  const applyFolder = (dir: string, sessionId = activeSessionId) => {
    setShowFolderPopover(false)
    const state = useChatStore.getState()
    const activeId = state.activeSessionId || sessionId
    const targetSessionId = activeId && state.sessions.some((session) => session.id === activeId)
      ? activeId
      : createSession()
    if (!targetSessionId) return
    updateSessionWorkingDir(targetSessionId, dir)
    void pushRecentFolder(dir)
  }

  // 授权弹窗：用户同意则切换
  const confirmPendingFolder = () => {
    if (pendingFolder) {
      applyFolder(pendingFolder)
      setPendingFolder(null)
    }
  }
  // 授权弹窗：用户拒绝则什么都不做
  const rejectPendingFolder = () => {
    setPendingFolder(null)
  }

  // popover 的「选择文件夹」按钮：先关 popover 再开系统选择器
  const openSystemFolderPicker = async () => {
    setShowFolderPopover(false)
    if (isWebUIMode) {
      const homeDir = await ipc.getHomeDir().catch(() => '')
      const candidates = [effectiveWorkDir, ...recentsFolders, homeDir].filter((p): p is string => Boolean(p))
      setRemoteFolderPath('')
      setRemoteFolderAddress('')
      setRemoteFolderEntries([])
      setRemoteFolderPickerOpen(true)
      for (const candidate of candidates) {
        try {
          await loadRemoteFolder(candidate)
          return
        } catch {
          // Try the next known host directory.
        }
      }
      setRemoteFolderLoading(false)
      setFeedback(t('chat.folderSelectionFailed'))
      return
    }
    if (folderSelecting) return
    setFolderSelecting(true)
    try {
      const folder = await ipc.selectFolder()
      if (folder) requestSetFolder(folder)
    } catch (error) {
      console.error('Failed to select a working directory:', error)
      setFeedback(t('chat.folderSelectionFailed'))
    } finally {
      setFolderSelecting(false)
    }
  }

  const loadRemoteFolder = async (dir: string) => {
    if (!dir) return
    const generation = ++remoteFolderRequest.current
    setRemoteFolderLoading(true)
    try {
      const entries = await ipc.listDir(dir)
      if (generation !== remoteFolderRequest.current) return
      setRemoteFolderPath(dir)
      setRemoteFolderAddress(dir)
      setRemoteFolderEntries(entries.filter((entry) => entry.isDirectory).sort((a, b) => a.name.localeCompare(b.name)))
    } finally {
      if (generation === remoteFolderRequest.current) setRemoteFolderLoading(false)
    }
  }

  const selectRemoteFolder = () => {
    if (!remoteFolderPath) return
    setRemoteFolderPickerOpen(false)
    requestSetFolder(remoteFolderPath)
  }

  const navigateRemoteParent = () => {
    const parent = parentFolderPath(remoteFolderPath)
    if (parent && parent !== remoteFolderPath) void loadRemoteFolder(parent).catch(() => {})
  }

  const activeProvider = settings.providers.find((p) => p.id === settings.activeProviderId)
  const activeModel = activeProvider?.models.find((m) => m.id === settings.activeModelId)
  const thinkingSupported = activeModel?.supportsThinking ?? false
  const thinkingAlwaysOn = activeModel?.thinkingAlwaysOn ?? false
  // 始终开启思考的模型不受全局开关影响，档位按钮保持可用
  const thinkingActive = thinkingSupported && (settings.enableThinking || thinkingAlwaysOn)
  const imageSupported = activeModel?.supportsImages ?? false
  const reasoningEfforts = activeModel?.reasoningEfforts ?? []
  const hasReasoningLevels = reasoningEfforts.length > 0
  const selectedReasoningEffort = [activeModel?.reasoningEffort, settings.reasoningEffort]
    .find((effort) => effort !== undefined && reasoningEfforts.includes(effort)) ?? reasoningEfforts[0]
  const currentEffortIndex = selectedReasoningEffort ? reasoningEfforts.indexOf(selectedReasoningEffort) : 0
  const effortLabel = selectedReasoningEffort ? t(`chat.reasoningEffort.${selectedReasoningEffort}`) : ''
  const thinkingStatus = thinkingActive ? effortLabel || t('chat.thinkingOn') : t('chat.thinkingOff')

  const toggleThinking = () => {
    if (!thinkingSupported || thinkingAlwaysOn) return
    settings.updateSettings({ enableThinking: !settings.enableThinking })
  }

  const setReasoningEffort = (index: number) => {
    const effort = reasoningEfforts[index]
    if (!thinkingSupported || !effort || !activeProvider || !activeModel) return
    const state = useSettingsStore.getState()
    if (state.activeProviderId !== activeProvider.id || state.activeModelId !== activeModel.id) return
    const provider = state.providers.find((item) => item.id === activeProvider.id)
    const model = provider?.models.find((item) => item.id === activeModel.id)
    if (!provider || !model?.supportsThinking || !model.reasoningEfforts?.includes(effort)) return
    if (state.enableThinking && state.reasoningEffort === effort && model.reasoningEffort === effort) return
    const models = provider.models.map((item) => item.id === model.id ? { ...item, reasoningEffort: effort } : item)
    state.updateSettings({
      providers: state.providers.map((item) => item.id === provider.id ? { ...item, models } : item),
      reasoningEffort: effort,
      enableThinking: true,
    })
  }

  const handleSelectModel = (providerId: string, modelId: string) => {
    // 未订阅/过期时 Joule 模型保持可见但锁定：点击引导订阅，不切换
    if (providerId === 'joule' && !canSelectJouleModel(useJouleStore.getState())) {
      void ipc.openExternal('https://joule.xmzf.space/console#subscribe')
      return
    }
    settings.activateModel(providerId, modelId)
    setShowModelMenu(false)
    modelTriggerRef.current?.focus({ preventScroll: true })
  }

  const handleSelectAdvisor = async (selection: AdvisorSelection | undefined) => {
    if (!showAdvisor || savingAdvisorSelection) return
    setSavingAdvisorSelection(true)
    try {
      const result = await ipc.agentCommand({ type: 'advisor.configure', sessionId, selection: selection ?? null })
      if (!result.ok) throw new Error('Advisor selection was rejected')
      setAdvisorSelection(sessionId, selection)
      setModelMenuLevel('overview')
    } catch {
      setFeedback(t('chat.advisor.saveFailed'))
    } finally {
      setSavingAdvisorSelection(false)
    }
  }

  const openJouleSubscribe = () => {
    setShowModelMenu(false)
    void ipc.openExternal('https://joule.xmzf.space/console#subscribe')
  }

  const openJouleAccount = () => {
    setShowModelMenu(false)
    settings.updateSettings({ showSettings: true, pendingSettingsTab: 'account' })
    // 未连接时直接发起设备授权，少一次进设置页再点登录
    if (useJouleStore.getState().status !== 'connected') {
      void useJouleStore.getState().login()
    }
  }

  const manageProviders = () => {
    setShowModelMenu(false)
    settings.updateSettings({ showSettings: true, pendingSettingsTab: 'api' })
  }

  const handleAddCustomModel = () => {
    setShowModelMenu(false)
    settings.updateSettings({ showSettings: true })
  }

  // Close dropdowns on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setShowModelMenu(false)
      }
      if (approvalMenuRef.current && !approvalMenuRef.current.contains(e.target as Node)) {
        setShowApprovalMenu(false)
      }
      if (harnessMenuRef.current && !harnessMenuRef.current.contains(e.target as Node)) {
        setShowHarnessMenu(false)
      }
      // 命令菜单锚定在整个输入框上：框内点击（输入过滤词等）不关闭，框外点击关闭
      if (inputBoxRef.current && !inputBoxRef.current.contains(e.target as Node)) {
        if (showCommandMenu) {
          setShowCommandMenu(false)
          setContent((v) => (v.trim() === '/' ? '' : v))
        }
      }
      if (folderPopoverRef.current && !folderPopoverRef.current.contains(e.target as Node)) {
        setShowFolderPopover(false)
      }
    }
    if (showModelMenu || showApprovalMenu || showCommandMenu || showFolderPopover || showHarnessMenu) {
      document.addEventListener('mousedown', handleClickOutside)
      return () => document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [showModelMenu, showApprovalMenu, showCommandMenu, showFolderPopover, showHarnessMenu])

  useEffect(() => {
    if (!showModelMenu && !showApprovalMenu && !showCommandMenu && !showFolderPopover && !showHarnessMenu) return

    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      const trigger = showModelMenu
        ? modelTriggerRef.current
        : showApprovalMenu
          ? approvalTriggerRef.current
          : showHarnessMenu
            ? harnessTriggerRef.current
            : showCommandMenu
              ? textareaRef.current
              : folderTriggerRef.current
      event.stopPropagation()
      setShowModelMenu(false)
      setShowApprovalMenu(false)
      setShowCommandMenu(false)
      setShowFolderPopover(false)
      setShowHarnessMenu(false)
      if (showCommandMenu) setContent((v) => (v.trim() === '/' ? '' : v))
      requestAnimationFrame(() => trigger?.focus())
    }

    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [showModelMenu, showApprovalMenu, showCommandMenu, showFolderPopover, showHarnessMenu])

  // Harness 模式：会话未开始（无消息）时可改，开始后锁定为只读标识
  const harnessMode = normalizeHarnessMode(currentSession?.harnessMode)
  const harnessLocked = (currentSession?.messages.length ?? 0) > 0
  const harnessMeta = HARNESS_MODE_METAS.find((m) => m.id === harnessMode) ?? HARNESS_MODE_METAS[0]

  // 审批档位元数据（图标 + 标签；完全访问用警告色，对齐 TRAE）
  const approvalMode = settings.approvalMode
  const approvalMeta = {
    manual: { icon: Hand, label: t('chat.approvalManualTitle') },
    auto: { icon: ShieldCheck, label: t('chat.approvalAutoTitle') },
    full: { icon: TriangleAlert, label: t('chat.approvalFullTitle') },
  }[approvalMode]
  const ApprovalIcon = approvalMeta.icon
  // 任务工作流芯片配色（spec=info / plan=primary / goal=tertiary）
  const taskChipClass = taskMode === 'spec'
    ? (vibe ? 'bg-md-info/25 text-md-info' : 'bg-md-info/15 text-md-info')
    : taskMode === 'plan'
      ? (vibe ? 'bg-md-primary/25 text-md-primary' : 'bg-md-primary/15 text-md-primary')
      : (vibe ? 'bg-md-tertiary/25 text-md-tertiary' : 'bg-md-tertiary/15 text-md-tertiary')
  // 压缩芯片配色（primary，与 Plan 同色系）
  const compactChipClass = vibe ? 'bg-md-primary/25 text-md-primary' : 'bg-md-primary/15 text-md-primary'

  // 当前模型显示名：优先取所属提供商里登记的 label，回落到 model id；都没有则提示未配置
  const currentModelLabel = activeModel?.label || activeModel?.id || settings.model || t('chat.noModelActive')
  const modelControlLabel = thinkingSupported
    ? `${t('chat.modelSelectAria')} · ${currentModelLabel} · ${t('chat.thinkingLevel')} · ${thinkingStatus}`
    : `${t('chat.modelSelectAria')} · ${currentModelLabel}`

  // 只显示有模型的提供商，避免下拉里出现空组；Joule 恒为第一组
  const providersWithModels = settings.providers
    .filter((p) => p.models.length > 0)
    .slice()
    .sort((a, b) => (a.id === 'joule' ? -1 : b.id === 'joule' ? 1 : 0))
  const jouleProvider = providersWithModels.find((p) => p.id === 'joule')
  const customProviders = providersWithModels.filter((p) => p.id !== 'joule')
  const menuProvider = customProviders.find((p) => p.id === modelMenuLevel)
  const advisorProviders = showAdvisor ? providersWithModels.filter((provider) => canUseAdvisorProvider(provider, jouleUnlocked)) : []
  const advisorProvider = advisorProviders.find((provider) => provider.id === advisorSelection?.providerId)
  const advisorModel = advisorProvider?.models.find((model) => model.id === advisorSelection?.modelId)
  const advisorSummary = advisorProvider && advisorModel ? `${advisorProvider.name} · ${advisorModel.label || advisorModel.id}`
    : t(advisorSelection ? 'chat.advisor.unavailable' : 'chat.advisor.off')
  const advisorOptionClass = `md-focus flex min-h-11 w-full items-center gap-2.5 rounded-md3-sm px-2.5 text-start text-ui-xs transition-colors ${
    vibe ? 'hover:bg-white/15 aria-pressed:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh aria-pressed:bg-dark-surfaceContainer'
  }`

  const isWelcome = variant === 'welcome'

  // Outer container: different styling for welcome vs default
  const outerClass = isWelcome
    ? 'shrink-0 px-0 py-2'
    : vibe
      ? 'vibe-composer shrink-0 px-4 pb-4 pt-2 max-md:px-3 max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))] bg-transparent'
      : 'shrink-0 px-5 pb-4 pt-2 max-md:px-3 max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))] bg-dark-surface'
  // 虚拟键盘弹出时抬高输入区（压缩消息列表），避免输入框被遮挡
  const outerStyle = !isWelcome && isMobile && kbOffset > 0 ? { paddingBottom: kbOffset } : undefined

  // Input box: wider and more rounded
  const boxMaxWidth = isWelcome ? 'max-w-3xl' : 'max-w-5xl'

  // Box class: vibe uses liquid glass（relative 供 "/" 命令菜单 absolute 锚定）
  const boxClass = vibe
    ? `chat-input-box relative flex flex-col ${boxMaxWidth} mx-auto liquid-glass rounded-md3-md px-4 py-3 gap-3 focus-within:border-white/40 transition-colors`
    : `chat-input-box relative flex flex-col ${boxMaxWidth} mx-auto bg-dark-surfaceBright rounded-md3-md px-4 py-3 gap-3 border border-dark-onSurfaceVariant/15 shadow-elevation-1 focus-within:border-md-primary/40 transition-[border-color,box-shadow]`

  return (
    <div className={outerClass} style={outerStyle}>
      {showMascot && settings.showExecutionMascot && (
        <div className="relative mx-auto max-w-5xl">
          <ComposerMascot sessionId={sessionId} messages={currentSession?.messages ?? []} isStreaming={Boolean(isStreaming)} />
        </div>
      )}
      {feedback && (
        <div role="alert" className={`mx-auto mb-3 flex max-w-5xl items-start gap-2 rounded-md3-sm border px-3 py-2.5 text-ui-sm ${vibe ? 'border-white/20 bg-black/40 text-white' : 'border-md-error/20 bg-md-error/5 text-md-error'}`}>
          <TriangleAlert size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{feedback}</span>
          <button type="button" aria-label={t('common.close')} onClick={() => setFeedback(null)} className={`md-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-xs max-md:h-11 max-md:w-11 ${vibe ? 'hover:bg-white/10' : 'hover:bg-md-error/10'}`}><X size={15} /></button>
        </div>
      )}
      {Object.values(queueOperations).some((operation) => operation.status === 'pending') && (
        <div role="status" className={`mx-auto mb-2 flex max-w-5xl items-center gap-2 px-1 text-ui-xs ${vibe ? 'text-white/75' : 'text-dark-onSurfaceVariant'}`}>
          <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden />
          {t('chat.queueUpdating')}
        </div>
      )}
      {Object.values(queueOperations).filter((operation) => operation.status !== 'pending').map((operation) => (
        <div key={operation.item.id} role="status" className={`mx-auto mb-3 max-w-5xl rounded-md3-sm border px-3 py-3 text-ui-sm ${vibe ? 'border-white/20 bg-black/40 text-white' : operation.status === 'rejected' ? 'border-md-error/20 bg-md-error/5 text-md-error' : 'border-md-askSurface bg-md-askSurface/10 text-md-askForeground'}`}>
          <div className="flex items-start gap-2"><TriangleAlert size={16} className="mt-0.5 shrink-0" /><span>{t(operation.status === 'rejected' ? 'chat.queueOperationFailed' : operation.status === 'recovered' ? 'chat.queueDraftChanged' : 'chat.queueOutcomeUnknown')}</span></div>
          <p className="mt-2 line-clamp-2 break-words opacity-80">{operation.item.content || t('chat.queuedAttachmentOnly')}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {operation.status === 'unknown' && <button type="button" disabled={refreshingQueue} className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-xs border border-current px-2.5 text-ui-xs disabled:opacity-50 max-md:min-h-11" onClick={() => {
              setRefreshingQueue(true)
              void refreshComposerQueue(sessionId).then((ok) => { if (!ok) setFeedback(t('chat.queueRefreshFailed')) }).finally(() => setRefreshingQueue(false))
            }}>{refreshingQueue && <Loader2 size={13} className="animate-spin" />}{t('chat.queueRefresh')}</button>}
            <button type="button" className="md-focus min-h-9 rounded-md3-xs border border-current px-2.5 text-ui-xs max-md:min-h-11" onClick={() => {
              if (operation.status === 'rejected') recoverComposerQueue(sessionId, operation.item.id)
              else setQueueRecoveryId(operation.item.id)
            }}>{t(operation.status === 'rejected' ? 'common.close' : 'chat.queueRecover')}</button>
          </div>
        </div>
      ))}
      {/* Harness 模式行（对话框上方）：新对话可选一次并展示小字解析；开始后锁定为「模式名 + 小字」提醒。
          选项为内联展开（参与文档流、把输入框下推），非浮层——不与顶栏/消息内容产生遮挡关系 */}
      <div className={`mb-2 px-1 max-w-5xl mx-auto min-w-0 ${vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'}`} ref={harnessMenuRef}>
        <div className="flex items-center gap-1.5 min-w-0">
          {harnessLocked ? (
            <>
              <Layers size={12} className="flex-shrink-0 opacity-70" />
              <span className="text-ui-xs font-medium flex-shrink-0">{t(harnessMeta.nameKey)}</span>
              <Lock size={10} className="flex-shrink-0 opacity-50" />
              <span
                className={`text-ui-xs truncate min-w-0 ${vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant/80'}`}
                title={t(harnessMeta.descKey)}
              >
                · {t(harnessMeta.descKey)}
              </span>
            </>
          ) : (
            <>
              <button
                ref={harnessTriggerRef}
                type="button"
                onClick={() => setShowHarnessMenu((v) => !v)}
                className={`md-focus flex items-center gap-1 min-h-8 max-md:min-h-11 px-1.5 -mx-1 flex-shrink-0 rounded-md3-sm transition-colors ${
                  harnessMode !== 'default'
                    ? vibe
                      ? 'bg-md-tertiary/25 text-md-tertiary hover:bg-md-tertiary/35'
                      : 'bg-md-tertiary/10 text-md-tertiary hover:bg-md-tertiary/20'
                    : vibe
                      ? 'hover:bg-white/10'
                      : 'hover:bg-dark-surfaceContainer'
                }`}
                aria-label={t('chat.harnessAria')}
                aria-controls="chat-harness-menu"
                aria-expanded={showHarnessMenu}
              >
                <Layers size={12} />
                <span className="text-ui-xs font-medium">{t(harnessMeta.nameKey)}</span>
                <ChevronDown size={10} className={`transition-transform ${showHarnessMenu ? 'rotate-180' : ''}`} />
              </button>
              <span
                className={`text-ui-xs truncate min-w-0 ${vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant/80'}`}
                title={t(harnessMeta.descKey)}
              >
                · {t(harnessMeta.descKey)}
              </span>
            </>
          )}
        </div>
        {!harnessLocked && (
          <div
            aria-hidden={!showHarnessMenu}
            inert={!showHarnessMenu}
            className="overflow-hidden transition-[max-height,opacity,visibility] duration-200 ease-out motion-reduce:transition-none"
            style={{
              maxHeight: showHarnessMenu ? Math.max(harnessPanelHeight, 1) : 0,
              opacity: showHarnessMenu ? 1 : 0,
              visibility: showHarnessMenu ? 'visible' : 'hidden',
            }}
          >
            <div ref={harnessPanelRef} className="pt-1.5 min-h-0">
              <div id="chat-harness-menu" className={`w-80 max-w-full rounded-md3-md py-1 max-h-[45dvh] overflow-y-auto overscroll-contain ${
                vibe
                  ? 'bg-black/60 border border-white/15 backdrop-blur-2xl text-white shadow-elevation-3'
                  : 'bg-dark-surfaceContainerHighest border border-dark-onSurfaceVariant/10 shadow-elevation-3'
              }`}>
                <div className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider opacity-50">
                  {t('chat.harnessGroupDefault')}
                </div>
                {HARNESS_MODE_METAS.filter((m) => m.group === 'default').map((m) => {
                  const active = harnessMode === m.id
                  return (
                    <button
                      type="button"
                      key={m.id}
                      onClick={() => { if (activeSessionId) { setSessionHarnessMode(activeSessionId, m.id); setShowHarnessMenu(false) } }}
                      className={`w-full flex items-start gap-2.5 px-3 py-2.5 max-md:py-3.5 text-left transition-colors ${
                        active
                          ? vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh'
                          : vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh'
                      }`}
                    >
                      <span className="flex-1 min-w-0">
                        <span className={`block text-xs font-medium ${vibe ? 'text-white/90' : 'text-dark-onSurface'}`}>
                          {t(m.nameKey)}
                        </span>
                        <span className={`block text-[10px] mt-0.5 ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/50'}`}>
                          {t(m.descKey)}
                        </span>
                      </span>
                      {active && <Check size={14} className="mt-1 flex-shrink-0 text-md-primary" />}
                    </button>
                  )
                })}
                <div className={`px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider opacity-50 border-t ${vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/10'}`}>
                  {t('chat.harnessGroupCompat')}
                </div>
                {HARNESS_MODE_METAS.filter((m) => m.group === 'compat').map((m) => {
                  const active = harnessMode === m.id
                  return (
                    <button
                      type="button"
                      key={m.id}
                      onClick={() => { if (activeSessionId) { setSessionHarnessMode(activeSessionId, m.id); setShowHarnessMenu(false) } }}
                      className={`w-full flex items-start gap-2.5 px-3 py-2.5 max-md:py-3.5 text-left transition-colors ${
                        active
                          ? vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh'
                          : vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh'
                      }`}
                    >
                      <span className="flex-1 min-w-0">
                        <span className={`block text-xs font-medium ${vibe ? 'text-white/90' : 'text-dark-onSurface'}`}>
                          {t(m.nameKey)}
                        </span>
                        <span className={`block text-[10px] mt-0.5 ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/50'}`}>
                          {t(m.descKey)}
                        </span>
                        <span className="block text-[10px] mt-0.5 text-md-primary/80">
                          {t(m.hintKey)}
                        </span>
                      </span>
                      {active && <Check size={14} className="mt-1 flex-shrink-0 text-md-primary" />}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Working directory + mode chip row：空会话也显示（新会话就能看到右侧芯片）；
          芯片按界面模式二选一：编程模式=分支切换器（非 git 仓库自动隐藏），
          通用模式=工作技能切换器（无工作类技能自动隐藏） */}
      {effectiveWorkDir && (
        <div className={`flex items-center gap-1.5 mb-2 px-1 max-w-5xl mx-auto ${vibe ? 'text-white/50' : ''}`}>
          <FolderOpen size={12} className={vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/50'} />
          <span className={`text-[11px] truncate max-w-[400px] ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/50'}`}>
            {effectiveWorkDir}{currentSession?.workingDir ? '' : t('chat.defaultWorkDirSuffix')}
          </span>
          {!vibe && (
            <span className="ml-auto inline-flex">
              {settings.interfaceMode === 'coding' ? (
                <BranchSwitcher workDir={effectiveWorkDir} />
              ) : (
                <WorkSkillSwitcher workDir={effectiveWorkDir} />
              )}
            </span>
          )}
        </div>
      )}

      {/* 排队消息：AI 运行中发送的消息，运行结束后 FIFO 自动发出；单条可编辑/立即发送/删除 */}
      {activeSessionId && queuedMessages && queuedMessages.length > 0 && (
        <div className="mb-1.5 max-w-5xl mx-auto w-full flex flex-col gap-1">
          <div className={`flex items-center gap-1.5 px-1 text-[11px] ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant/70'}`}>
            <Clock3 size={11} className="flex-shrink-0" />
            <span>{t('chat.queuedHint', { count: queuedMessages.length })}</span>
          </div>
          {queuedMessages.map((item) => (
            <div
              key={item.id}
              className={`flex items-center gap-2 px-2.5 py-1.5 rounded-md3-md text-sm ${
                vibe ? 'liquid-glass-subtle text-white/90' : 'bg-dark-surfaceContainerHighest/70 text-dark-onSurface'
              }`}
            >
              <span className="flex-1 min-w-0 truncate">
                {item.content || (item.attachments?.some((a) => a.kind === 'image' && a.dataUrl) ? '' : t('chat.queuedAttachmentOnly'))}
              </span>
              <QueuedAttachmentBadges item={item} vibe={vibe} />
              <button
                type="button"
                onClick={() => handleQueuedEdit(item)}
                aria-label={t('chat.queuedEdit')}
                title={t('chat.queuedEdit')}
                disabled={!remoteConnected || (!!queueOperations[item.id] && queueOperations[item.id].status !== 'rejected')}
                className="md-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-xs opacity-70 hover:bg-dark-onSurfaceVariant/10 hover:opacity-100 disabled:opacity-30 max-md:h-11 max-md:w-11"
              >
                <Pencil size={13} />
              </button>
              <button
                type="button"
                onClick={() => handleQueuedSendNow(item)}
                aria-label={t('chat.queuedSendNow')}
                title={t('chat.queuedSendNow')}
                disabled={!remoteConnected || isStopping || (!!queueOperations[item.id] && queueOperations[item.id].status !== 'rejected')}
                className="md-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-xs opacity-70 hover:bg-dark-onSurfaceVariant/10 hover:opacity-100 disabled:opacity-30 max-md:h-11 max-md:w-11"
              >
                <SendHorizontal size={13} />
              </button>
              <button
                type="button"
                onClick={() => handleQueuedRemove(item)}
                aria-label={t('chat.queuedRemove')}
                title={t('chat.queuedRemove')}
                disabled={!remoteConnected || (!!queueOperations[item.id] && queueOperations[item.id].status !== 'rejected')}
                className="md-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-xs opacity-70 hover:bg-dark-onSurfaceVariant/10 hover:opacity-100 disabled:opacity-30 max-md:h-11 max-md:w-11"
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      {jouleNotice && (
        <div className={`mb-2 px-1 max-w-5xl mx-auto flex items-center gap-2 text-[11px] ${vibe ? 'text-white/75' : 'text-dark-onSurfaceVariant'}`}>
          <TriangleAlert size={12} className="flex-shrink-0 text-md-tertiary" />
          <span className="flex-1 min-w-0">{t(jouleNotice)}</span>
          <button
            type="button"
            onClick={dismissJouleNotice}
            aria-label={t('joule.dismiss')}
            title={t('joule.dismiss')}
            className={`w-5 h-5 flex items-center justify-center rounded-md3-xs flex-shrink-0 ${vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainer'}`}
          >
            <X size={11} />
          </button>
        </div>
      )}

      <div
        ref={inputBoxRef}
        className={`${boxClass} ${dragging ? 'ring-2 ring-md-primary/50' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {isWebUIMode && (
          <input
            ref={remoteFileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={handleRemoteFileInputChange}
            aria-hidden="true"
          />
        )}
        {/* Attachments preview - images as thumbnails, files as chips */}
        {attachments.length > 0 && (
          <div>
            <div className="flex flex-wrap items-center gap-1.5">
              {attachments.map((a) => a.kind === 'image' ? (
                <div key={a.id} className="relative group">
                  <img
                    src={a.dataUrl}
                    alt={a.name}
                    title={a.path || a.name}
                    className="w-14 h-14 object-cover rounded-md3-sm border border-dark-onSurfaceVariant/15"
                  />
                  <button
                    type="button"
                    onClick={() => removeAttachment(a.id)}
                    aria-label={t('chat.attachRemove')}
                    title={t('chat.attachRemove')}
                    className={`absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full flex items-center justify-center transition-opacity ${
                      vibe
                        ? 'bg-white/70 text-dark-surface hover:bg-white'
                        : 'bg-dark-surfaceContainerHighest border border-dark-onSurfaceVariant/20 text-dark-onSurfaceVariant hover:text-md-error'
                    }`}
                  >
                    <X size={10} />
                  </button>
                </div>
              ) : (
                <div
                  key={a.id}
                  title={a.path}
                  className={`flex items-center gap-1 px-2 py-1 rounded-md3-sm text-[11px] ${
                    vibe ? 'bg-white/10 text-white/80' : 'bg-dark-surfaceContainerHighest text-dark-onSurfaceVariant'
                  }`}
                >
                  <FileText size={11} className="flex-shrink-0" />
                  <span className="truncate max-w-[140px]">{a.name}</span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(a.id)}
                    aria-label={t('chat.attachRemove')}
                    title={t('chat.attachRemove')}
                    className="opacity-60 hover:opacity-100 flex-shrink-0"
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
            </div>
            {/* 当前模型不支持图片输入时的降级提示 */}
            {attachments.some((a) => a.kind === 'image') && !imageSupported && (
              <div className="text-[10px] text-md-warning mt-1">{t('chat.imageUnsupportedHint')}</div>
            )}
          </div>
        )}

        {/* Textarea - top area：命令与已加载 Skill 芯片都直接嵌在消息区域内 */}
        <div className="flex min-w-0 flex-nowrap items-start gap-2 overflow-x-auto chat-input-chip-row">
          {taskMode && (() => {
            const chipMeta = TASK_COMMANDS.find((c) => c.id === taskMode)
            if (!chipMeta) return null
            const ChipIcon = chipMeta.icon
            return (
              <button
                type="button"
                onClick={() => setTaskMode(null)}
                title={t('chat.taskChipRemove')}
                className={`flex items-center gap-1.5 mt-1 px-2 py-0.5 rounded-md3-sm text-sm font-medium flex-shrink-0 transition-colors ${taskChipClass}`}
              >
                <ChipIcon size={14} />
                <span>{t(chipMeta.nameKey)}</span>
                <X size={11} className="opacity-50" />
              </button>
            )
          })()}
          {compactMode && (
            <button
              type="button"
              onClick={() => setCompactMode(false)}
              title={t('chat.compactChipRemove')}
              className={`flex items-center gap-1.5 mt-1 px-2 py-0.5 rounded-md3-sm text-sm font-medium flex-shrink-0 transition-colors ${compactChipClass}`}
            >
              <COMPACT_COMMAND.icon size={14} />
              <span>{t(COMPACT_COMMAND.nameKey)}</span>
              <X size={11} className="opacity-50" />
            </button>
          )}
          {activeSkills.map((skill) => (
            <button
              type="button"
              key={skill.id}
              onClick={() => toggleSessionSkill(skill.id, effectiveWorkDir || undefined)}
              className={`flex items-center gap-1 px-2 py-0.5 rounded-md3-sm text-[11px] font-medium flex-shrink-0 transition-colors group ${
                vibe
                  ? 'bg-white/15 text-white/90 hover:bg-white/25'
                  : 'bg-md-primary/15 text-md-primary hover:bg-md-primary/25'
              }`}
              title={t('chat.unloadSkillTitle', { name: skill.name })}
            >
              <span>{skill.icon}</span>
              <span className="max-w-[160px] truncate">{skill.name}</span>
              <X size={10} className="opacity-50 group-hover:opacity-90 transition-opacity" />
            </button>
          ))}
          <textarea
            ref={textareaRef}
            readOnly={submitting || rewinding || queueDraftBlocked}
            aria-busy={submitting || rewinding}
            value={content}
            onChange={handleTextareaChange}
            onKeyDown={handleKeyDown}
            onInput={handleInput}
            onPaste={handlePaste}
            aria-label={t('chat.messageInputAria')}
            enterKeyHint={settings.sendShortcut === 'modifier-enter' ? 'enter' : 'send'}
            placeholder={isCompacting
              ? t('chat.compactingContext')
              : compactMode
                ? t('chat.compactPlaceholder')
                : taskMode
                  ? t('chat.taskPlaceholder')
                  : vibe
                    ? t('chat.placeholderVibe')
                    : settings.interfaceMode === 'general'
                      ? t('chat.placeholderGeneral')
                      : (effectiveWorkDir ? t('chat.placeholderWorkDir', { name: effectiveWorkDir.split(/[/\\]/).pop() }) : t('chat.placeholderDefault'))}
            rows={1}
            className={`min-w-[96px] flex-1 bg-transparent text-ui-sm max-md:text-ui-base leading-relaxed resize-none outline-none min-h-12 max-h-[200px] py-1 ${
              vibe
                ? 'text-white/90 placeholder-white/50'
                : 'text-dark-onSurface placeholder-dark-onSurfaceVariant/60'
            } ${submitting || rewinding || queueDraftBlocked ? 'cursor-wait opacity-60' : ''}`}
          />
        </div>

        {/* "/" 命令菜单：任务工作流（Spec/Plan/Goal）+ 已安装技能，锚定输入框上方 */}
        {showCommandMenu && (
          <>
            <div
              className="max-md:block hidden fixed inset-0 z-[64] bg-black/55 animate-fade-in"
              onClick={closeCommandMenu}
              aria-hidden
            />
            <div
              ref={commandMenuRef}
              className={`absolute bottom-full left-0 right-0 mb-1 rounded-md3-md border shadow-elevation-3 z-50 overflow-y-auto overscroll-contain max-h-[min(50dvh,300px)]
                max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:left-auto max-md:right-auto max-md:mb-0 max-md:w-full max-md:max-h-[60dvh]
                max-md:rounded-t-2xl max-md:rounded-b-none max-md:z-[66]
                max-md:pb-[calc(env(safe-area-inset-bottom)+8px)] ${
                vibe
                  ? 'bg-black/60 border-white/15 backdrop-blur-2xl text-white'
                  : 'bg-dark-surfaceContainerHighest border-dark-onSurfaceVariant/15 text-dark-onSurface'
              }`}
            >
              <div className="hidden max-md:flex justify-center pt-2 pb-1 flex-shrink-0 sticky top-0" aria-hidden>
                <div className={`w-10 h-1 rounded-full ${vibe ? 'bg-white/25' : 'bg-dark-onSurfaceVariant/25'}`} />
              </div>
              {/* 命令 section */}
              {filteredCommands.length > 0 && (
                <>
                  <div className={`px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/40'}`}>
                    {t('chat.cmdSection')}
                  </div>
                  {filteredCommands.map((c, i) => {
                    const highlighted = i === commandSafeHighlight
                    const CmdIcon = c.icon
                    return (
                      <button
                        type="button"
                        key={c.id}
                        onMouseEnter={() => setCommandHighlight(i)}
                        onClick={() => selectCommandItem('command', c.id)}
                        className={`w-full flex items-center gap-2.5 px-3 py-2 max-md:py-3 text-left transition-colors ${
                          highlighted ? (vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh') : ''
                        }`}
                      >
                        <CmdIcon size={16} className="flex-shrink-0 text-md-primary" />
                        <span className={`text-sm font-medium flex-shrink-0 ${vibe ? 'text-white/90' : 'text-dark-onSurface'}`}>{t(c.nameKey)}</span>
                        <span className={`text-xs truncate flex-1 ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/60'}`}>{t(c.descKey)}</span>
                        {highlighted && <span className={`text-xs flex-shrink-0 ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/40'}`}>↵</span>}
                      </button>
                    )
                  })}
                </>
              )}
              {/* 技能 section（对齐 TRAE 的「插件」区：列出已安装技能，点击切换激活态） */}
              {<><div className={`px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/40'}`}>
                {t('chat.skillsSection')}
              </div>
              {filteredSkills.length === 0 ? (
                <div className={`px-3 py-3 text-xs text-center ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/50'}`}>
                  {skills.length === 0 ? t('chat.noSkills') : t('chat.cmdNoMatch')}
                </div>
              ) : (
                filteredSkills.map((skill, j) => {
                  const flatIndex = filteredCommands.length + j
                  const highlighted = flatIndex === commandSafeHighlight
                  const isActive = sessionSkillIds.includes(skill.id)
                  return (
                    <button
                      type="button"
                      key={skill.id}
                      onMouseEnter={() => setCommandHighlight(flatIndex)}
                      onClick={() => selectCommandItem('skill', skill.id)}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 max-md:py-3 text-left transition-colors ${
                        highlighted ? (vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh') : ''
                      }`}
                    >
                      <span className="flex-shrink-0 text-base leading-none">{skill.icon}</span>
                      <span className="flex-1 min-w-0">
                        <span className={`block text-sm font-medium truncate ${isActive ? 'text-md-primary' : vibe ? 'text-white/90' : 'text-dark-onSurface'}`}>{skill.name}</span>
                        {skill.description && (
                          <span className={`block text-xs truncate ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/60'}`}>{skill.description}</span>
                        )}
                      </span>
                      {isActive && <Check size={14} className="flex-shrink-0 text-md-primary" />}
                    </button>
                  )
                })
              )}
              {/* MCP section：列出已配置的 MCP 服务器，点击切换启停（状态点：绿=已连接 黄=连接中 红=出错 灰=停用） */}
              <div className={`px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/40'}`}>
                {t('chat.mcpSection')}
              </div>
              {filteredMcp.length === 0 ? (
                <div className={`px-3 py-3 text-xs text-center ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/50'}`}>
                  {mcpServers.length === 0 ? t('chat.noMcpServers') : t('chat.cmdNoMatch')}
                </div>
              ) : (
                filteredMcp.map((server, k) => {
                  const flatIndex = filteredCommands.length + filteredSkills.length + k
                  const highlighted = flatIndex === commandSafeHighlight
                  const status = mcpStatuses.find((s) => s.id === server.id)
                  const state = status?.state ?? (server.enabled ? 'connecting' : 'disabled')
                  const dotCls =
                    state === 'connected' ? 'bg-emerald-500'
                    : state === 'connecting' ? 'bg-amber-500'
                    : state === 'error' ? 'bg-red-500'
                    : vibe ? 'bg-white/25' : 'bg-dark-onSurfaceVariant/30'
                  return (
                    <button
                      type="button"
                      key={server.id}
                      onMouseEnter={() => setCommandHighlight(flatIndex)}
                      onClick={() => selectCommandItem('mcp', server.id)}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 max-md:py-3 text-left transition-colors ${
                        highlighted ? (vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh') : ''
                      }`}
                    >
                      <span className="flex-shrink-0 text-md-primary"><Plug size={16} /></span>
                      <span className={`w-2 h-2 rounded-full flex-shrink-0 ${dotCls}`} aria-label={state} />
                      <span className="flex-1 min-w-0">
                        <span className={`block text-sm font-medium truncate ${server.enabled ? 'text-md-primary' : vibe ? 'text-white/90' : 'text-dark-onSurface'}`}>{server.name}</span>
                        <span className={`block text-xs truncate ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/60'}`}>
                          {status && status.toolCount > 0 ? t('chat.mcpToolCount', { count: status.toolCount }) : t(`chat.mcpState.${state}`)}
                        </span>
                      </span>
                      {server.enabled && <Check size={14} className="flex-shrink-0 text-md-primary" />}
                    </button>
                  )
                })
              )}
              <div className={`border-t mt-1 ${vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/10'}`}>
                <button
                  type="button"
                  onClick={() => { setShowCommandMenu(false); setContent((v) => (v.trim() === '/' ? '' : v)); setShowSkillStore(true) }}
                  className={`w-full flex items-center gap-2 px-3 py-2 max-md:py-3.5 text-sm transition-colors ${
                    vibe ? 'text-white/90 hover:bg-white/10' : 'text-dark-onSurface hover:bg-dark-surfaceContainerHigh'
                  }`}
                >
                  <Store size={14} />
                  <span>{t('chat.getSkills')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => { setShowCommandMenu(false); setContent((v) => (v.trim() === '/' ? '' : v)); settings.updateSettings({ showSettings: true, pendingSettingsTab: 'mcp' }) }}
                  className={`w-full flex items-center gap-2 px-3 py-2 max-md:py-3.5 text-sm transition-colors ${
                    vibe ? 'text-white/90 hover:bg-white/10' : 'text-dark-onSurface hover:bg-dark-surfaceContainerHigh'
                  }`}
                >
                  <Settings2 size={14} />
                  <span>{t('chat.manageMcp')}</span>
                </button>
              </div></>}
            </div>
          </>
        )}

        {/* Bottom button row - inside the box */}
        <div ref={toolbarRef} className={`chat-input-toolbar relative flex min-w-0 items-center gap-1 flex-nowrap overflow-visible border-t pt-2 ${vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'}`}>
          {/* Attach (images / files) button */}
          <button
            type="button"
            onClick={openAttachPicker}
            disabled={attachSelecting || !cloudFilesEnabled || !remoteConnected}
            className={`h-8 max-md:h-11 max-md:px-3 flex items-center gap-1 px-2 flex-shrink-0 rounded-md3-sm transition-colors disabled:opacity-40 ${
              vibe
                ? 'hover:bg-white/15 text-white/70'
                : 'hover:bg-dark-surfaceContainer text-dark-onSurfaceVariant'
            }`}
            title={cloudFilesEnabled ? t('chat.attachAria') : t('remoteAccess.cloudFilesDisabled')}
            aria-label={t('chat.attachAria')}
          >
            {attachSelecting ? (
              <div className={`w-3.5 h-3.5 border-2 border-t-transparent rounded-full animate-spin ${vibe ? 'border-white/50' : 'border-dark-onSurfaceVariant/40'}`} />
            ) : (
              <Paperclip size={16} />
            )}
          </button>

          {/* "/" 命令菜单按钮：打开工作流命令 + 技能选择列表（也可在空输入框直接输入 / 触发） */}
          <button
            type="button"
            onClick={openCommandMenu}
            disabled={isStreaming}
            className={`h-8 max-md:h-11 max-md:px-3 flex items-center px-2 flex-shrink-0 rounded-md3-sm transition-colors disabled:opacity-40 ${
              showCommandMenu
                ? vibe
                  ? 'bg-white/15 text-white/90'
                  : 'bg-dark-surfaceContainer text-md-primary'
                : vibe
                  ? 'hover:bg-white/15 text-white/70'
                  : 'hover:bg-dark-surfaceContainer text-dark-onSurfaceVariant'
            }`}
            title={t('chat.commandMenuAria')}
            aria-label={t('chat.commandMenuAria')}
            aria-expanded={showCommandMenu}
          >
            <Slash size={15} />
          </button>

          {/* Working folder button + popover */}
          <div className="relative" ref={folderPopoverRef}>
            <button
              ref={folderTriggerRef}
              type="button"
              onClick={() => setShowFolderPopover((v) => !v)}
              disabled={folderSelecting || !cloudFilesEnabled}
              className={`h-8 max-md:h-11 max-md:px-3 flex items-center gap-1 px-2 flex-shrink-0 rounded-md3-sm transition-colors disabled:opacity-40 ${
                vibe
                  ? 'hover:bg-white/15 text-white/70'
                  : 'hover:bg-dark-surfaceContainer text-dark-onSurfaceVariant'
              }`}
              title={t('chat.selectFolderTitle')}
              aria-label={t('chat.selectFolderAria')}
              aria-controls="chat-folder-menu"
              aria-expanded={showFolderPopover}
            >
              {folderSelecting ? (
                <div className={`w-3.5 h-3.5 border-2 border-t-transparent rounded-full animate-spin ${vibe ? 'border-white/50' : 'border-dark-onSurfaceVariant/40'}`} />
              ) : (
                <FolderOpen size={16} />
              )}
            </button>

            {showFolderPopover && (
              <>
                <div
                  className="max-md:block hidden fixed inset-0 z-[64] bg-black/55 animate-fade-in"
                  onClick={() => setShowFolderPopover(false)}
                  aria-hidden
                />
                <div id="chat-folder-menu" className={`absolute bottom-full left-0 mb-1 w-72 rounded-md3-md border shadow-elevation-3 z-40 overflow-hidden animate-fade-in
                  max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:left-auto max-md:mb-0 max-md:w-full max-md:max-h-[72dvh] max-md:overflow-y-auto max-md:overscroll-contain
                  max-md:rounded-t-2xl max-md:rounded-b-none max-md:z-[66]
                  max-md:pb-[calc(env(safe-area-inset-bottom)+8px)] ${
                  vibe
                    ? 'bg-white/10 border-white/15 backdrop-blur-2xl text-white'
                    : 'bg-dark-surfaceContainer border-dark-onSurfaceVariant/15 text-dark-onSurface'
                }`}>
                  <div className="hidden max-md:flex justify-center pt-2 pb-1 flex-shrink-0" aria-hidden>
                    <div className={`w-10 h-1 rounded-full ${vibe ? 'bg-white/25' : 'bg-dark-onSurfaceVariant/25'}`} />
                  </div>
                  {/* Current working dir (with check) */}
                  <div className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider opacity-50">
                    {t('chat.folderCurrent')}
                  </div>
                  {effectiveWorkDir ? (
                    <div className={`px-3 py-1.5 mx-1 rounded-md3-sm flex items-center gap-2 text-xs ${vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh'}`}>
                      <FolderOpen size={12} className="opacity-60 flex-shrink-0" />
                      <div className="flex-1 min-w-0">
                        <div className="truncate font-medium">{basename(effectiveWorkDir)}</div>
                        <div className="truncate opacity-50 text-[10px]">{effectiveWorkDir}</div>
                      </div>
                      <Check size={12} className="text-md-primary flex-shrink-0" />
                    </div>
                  ) : (
                    <div className="px-3 py-1.5 text-xs opacity-50">{t('chat.folderNone')}</div>
                  )}

                  {/* Recents list */}
                  <div className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider opacity-50">
                    {t('chat.folderRecents')}
                  </div>
                  {recentsFolders.length === 0 ? (
                    <div className="px-3 py-2 text-xs opacity-50">{t('chat.folderNoRecents')}</div>
                  ) : (
                    <div className="max-h-56 overflow-y-auto overscroll-contain pb-1">
                      {recentsFolders.map((p) => {
                        const isCurrent = effectiveWorkDir && comparableFolderPath(p) === comparableFolderPath(effectiveWorkDir)
                        return (
                          <button
                            type="button"
                            key={p}
                            onClick={() => applyFolder(p)}
                            className={`w-full px-3 py-1.5 max-md:py-3 mx-1 rounded-md3-sm flex items-center gap-2 text-xs max-md:text-sm text-left transition-colors ${
                              isCurrent
                                ? (vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh')
                                : (vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh')
                            }`}
                            style={{ width: 'calc(100% - 8px)' }}
                          >
                            <FolderOpen size={12} className="opacity-60 flex-shrink-0" />
                            <div className="flex-1 min-w-0">
                              <div className="truncate font-medium">{basename(p)}</div>
                              <div className="truncate opacity-50 text-[10px]">{p}</div>
                            </div>
                            {isCurrent && <Check size={12} className="text-md-primary flex-shrink-0" />}
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {/* Pick new folder */}
                  <div className="border-t border-dark-onSurfaceVariant/10 p-1">
                    <button
                      type="button"
                      onClick={openSystemFolderPicker}
                      className={`w-full px-3 py-1.5 max-md:py-3 rounded-md3-sm flex items-center gap-2 text-xs max-md:text-sm transition-colors ${
                        vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh'
                      }`}
                    >
                      <FolderPlus size={12} className="opacity-70" />
                      <span>{hostFolderEnabled ? t('chat.folderBrowseHost') : t('chat.folderSelect')}</span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Approval mode dropdown（Agent 操作审批：手动 / 自动 / 完全访问，对齐 TRAE） */}
          <div className="relative" ref={approvalMenuRef}>
            <button
              ref={approvalTriggerRef}
              type="button"
              onClick={() => setShowApprovalMenu((v) => !v)}
              className={`h-8 max-md:h-11 max-md:px-3 flex items-center gap-1.5 px-2.5 flex-shrink-0 rounded-md3-sm transition-colors ${
                approvalMode === 'full'
                  ? vibe
                    ? 'bg-md-warning/25 text-md-warning hover:bg-md-warning/35'
                    : 'bg-md-warning/15 text-md-warning hover:bg-md-warning/25'
                  : vibe
                    ? 'bg-white/10 text-white/80 hover:bg-white/15'
                    : 'bg-dark-surfaceContainerHighest/70 text-dark-onSurface hover:bg-dark-surfaceContainerHighest'
              }`}
              aria-label={t('chat.approvalAria')}
              aria-controls="chat-approval-menu"
              aria-expanded={showApprovalMenu}
            >
              <ApprovalIcon size={14} />
              <span className="chat-toolbar-label text-ui-xs font-medium">{approvalMeta.label}</span>
              <ChevronDown size={12} className={`chat-toolbar-chevron transition-transform ${showApprovalMenu ? 'rotate-180' : ''}`} />
            </button>
            {showApprovalMenu && (
              <>
                <div
                  className="max-md:block hidden fixed inset-0 z-[65] bg-black/55 animate-fade-in"
                  onClick={() => setShowApprovalMenu(false)}
                  aria-hidden
                />
                <div id="chat-approval-menu" className={`absolute bottom-full mb-1 left-0 w-80 max-md:w-full rounded-md3-md overflow-hidden z-50 py-1
                  max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:left-auto max-md:mb-0
                  max-md:rounded-t-2xl max-md:rounded-b-none max-md:border-t max-md:border-dark-onSurfaceVariant/15
                  max-md:z-[66] max-md:pb-[calc(env(safe-area-inset-bottom)+8px)] ${
                  vibe
                    ? 'bg-black/60 border-white/15 backdrop-blur-2xl text-white'
                    : 'bg-dark-surfaceContainerHighest border border-dark-onSurfaceVariant/10 shadow-elevation-3'
                }`}>
                  <div className="hidden max-md:flex justify-center pt-2 pb-1 flex-shrink-0" aria-hidden>
                    <div className={`w-10 h-1 rounded-full ${vibe ? 'bg-white/25' : 'bg-dark-onSurfaceVariant/25'}`} />
                  </div>
                  {/* 弹层标题 + 了解更多 */}
                  <div className="flex items-center justify-between px-3 pt-2 pb-1.5">
                    <span className={`text-xs ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/70'}`}>{t('chat.approvalHeader')}</span>
                    <a
                      href="https://github.com/XMZF-vAI/clerkbox#readme"
                      target="_blank"
                      rel="noreferrer"
                      className={`text-xs underline underline-offset-2 transition-opacity hover:opacity-100 ${
                        vibe ? 'text-white/60 opacity-80' : 'text-dark-onSurfaceVariant/80 opacity-90'
                      }`}
                    >
                      {t('chat.approvalLearnMore')}
                    </a>
                  </div>
                  {([
                    { id: 'manual' as const, icon: Hand, title: t('chat.approvalManualTitle'), desc: t('chat.approvalManualDesc') },
                    { id: 'auto' as const, icon: ShieldCheck, title: t('chat.approvalAutoTitle'), desc: t('chat.approvalAutoDesc') },
                    { id: 'full' as const, icon: TriangleAlert, title: t('chat.approvalFullTitle'), desc: t('chat.approvalFullDesc') },
                  ]).map((item) => {
                    const active = approvalMode === item.id
                    const isFull = item.id === 'full'
                    const ItemIcon = item.icon
                    return (
                      <button
                        type="button"
                        key={item.id}
                        onClick={() => {
                          // 降档/平档切换即时生效；升到完全访问先过风险确认门
                          if (isFull && approvalMode !== 'full') {
                            setFullAccessAck(false)
                            setFullAccessConfirm(true)
                            setShowApprovalMenu(false)
                            return
                          }
                          settings.updateSettings({ approvalMode: item.id })
                          setShowApprovalMenu(false)
                        }}
                        className={`w-full flex items-start gap-2.5 px-3 py-2.5 max-md:py-3.5 text-left transition-colors ${
                          active
                            ? vibe ? 'bg-white/10' : 'bg-dark-surfaceContainerHigh'
                            : vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh'
                        }`}
                      >
                        <ItemIcon size={16} className={`mt-0.5 flex-shrink-0 ${isFull ? 'text-md-warning' : vibe ? 'text-white/80' : 'text-dark-onSurfaceVariant'}`} />
                        <span className="flex-1 min-w-0">
                          <span className={`block text-sm font-medium ${isFull ? 'text-md-warning' : vibe ? 'text-white/90' : 'text-dark-onSurface'}`}>
                            {item.title}
                          </span>
                          <span className={`block text-xs mt-0.5 ${isFull ? 'text-md-warning/80' : vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/50'}`}>
                            {item.desc}
                          </span>
                        </span>
                        {active && <Check size={14} className="mt-1 flex-shrink-0 text-md-primary" />}
                      </button>
                    )
                  })}
                </div>
              </>
            )}
          </div>

          <div className="flex-1" />

          {!isWelcome && <CommandTaskTray sessionId={sessionId} vibe={vibe} />}

          {isStreaming && (content.trim() || attachments.length > 0) && (
            <button type="button" onClick={handleSend}
              disabled={!remoteConnected || savingAdvisorSelection || submitting || rewinding || queueDraftBlocked || isStopping}
              aria-label={t('chat.queueMessageAria')} title={t('chat.queueMessageAria')}
              className={`md-focus inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-md3-sm border px-2.5 text-ui-xs font-medium transition-colors disabled:opacity-40 max-md:min-h-11 max-md:min-w-11 ${vibe ? 'border-white/20 text-white hover:bg-white/10' : 'border-dark-onSurfaceVariant/20 text-dark-onSurface hover:bg-dark-surfaceContainerHigh'}`}>
              {submitting ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Send size={15} aria-hidden />}
              <span className="chat-toolbar-label">{t('chat.queueMessageAria')}</span>
            </button>
          )}

          <div className="shrink-0" ref={modelMenuRef}>
            <button
              ref={modelTriggerRef}
              type="button"
              onClick={() => {
                if (!showModelMenu) {
                  setModelMenuLevel('overview')
                  setAdvisorWorkspaceSessionId(undefined)
                }
                setShowModelMenu(!showModelMenu)
              }}
              className={`md-focus flex min-h-9 items-center gap-1.5 rounded-md3-sm px-2 transition-colors max-md:min-h-11 max-md:min-w-11 max-md:justify-center ${
                vibe
                  ? 'text-white/90 hover:bg-white/15 aria-expanded:bg-white/15'
                  : 'text-dark-onSurface hover:bg-dark-surfaceContainer aria-expanded:bg-dark-surfaceContainer'
              }`}
              title={modelControlLabel}
              aria-label={modelControlLabel}
              aria-haspopup="dialog"
              aria-controls={showModelMenu ? modelMenuId : undefined}
              aria-expanded={showModelMenu}
            >
              <Settings2 size={14} aria-hidden className="chat-toolbar-model-icon hidden shrink-0" />
              <span className="chat-toolbar-model-label max-w-40 truncate text-ui-xs font-medium">{currentModelLabel}</span>
              {thinkingSupported && (
                <span className={`chat-toolbar-label whitespace-nowrap border-s pl-1.5 text-ui-xs ${
                  vibe ? 'border-white/15 text-white/70' : 'border-dark-onSurfaceVariant/20 text-dark-onSurfaceVariant'
                }`}>{thinkingStatus}</span>
              )}
              <ChevronDown size={12} aria-hidden className={`chat-toolbar-chevron shrink-0 opacity-70 motion-safe:transition-transform ${showModelMenu ? 'rotate-180' : ''}`} />
            </button>
            {showModelMenu && (
              <>
                {/* 移动端遮罩：点击关闭 */}
                <div
                  className="max-md:block hidden fixed inset-0 z-[65] bg-black/55 animate-fade-in"
                  onClick={() => setShowModelMenu(false)}
                  aria-hidden
                />
                <div ref={modelPanelRef} id={modelMenuId} role="dialog" aria-label={t(modelMenuLevel === ADVISOR_MENU ? 'chat.advisor.label' : 'chat.modelSelectAria')}
                  aria-modal={isMobile || undefined} tabIndex={-1}
                  className={`reasoning-popover absolute bottom-full right-0 z-50 mb-2 w-72 max-w-full max-h-[min(22rem,50dvh)] overflow-y-auto overscroll-contain rounded-md3-md border py-1 shadow-elevation-3
                  max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:mb-0 max-md:w-full max-md:max-h-[72dvh]
                  max-md:rounded-t-2xl max-md:rounded-b-none max-md:border-t max-md:border-dark-onSurfaceVariant/15
                  max-md:z-[66] max-md:pb-[calc(env(safe-area-inset-bottom)+8px)] ${
                  vibe
                    ? 'liquid-glass-strong text-white'
                    : 'border-dark-onSurfaceVariant/15 bg-dark-surfaceContainerHighest text-dark-onSurface'
                }`}>
                  {/* 移动端拖动指示条 */}
                  <div className="hidden max-md:flex justify-center pt-2 pb-1 flex-shrink-0" aria-hidden>
                    <div className={`w-10 h-1 rounded-full ${vibe ? 'bg-white/25' : 'bg-dark-onSurfaceVariant/25'}`} />
                  </div>

                  {modelMenuLevel === 'overview' ? (
                    <div className="space-y-2.5 p-2.5">
                      <button
                        ref={modelPanelFirstControlRef}
                        type="button"
                        onClick={() => setModelMenuLevel('root')}
                        aria-label={`${t('chat.modelSelectAria')} · ${currentModelLabel}`}
                        className={`md-focus flex min-h-11 w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-start transition-colors ${
                          vibe ? 'bg-white/10 hover:bg-white/15' : 'bg-dark-surfaceContainer hover:bg-dark-surfaceContainerHigh'
                        }`}
                      >
                        <Settings2 size={16} aria-hidden className="shrink-0 text-md-primary" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-semibold" title={currentModelLabel}>{currentModelLabel}</span>
                          <span className={`block truncate text-ui-xs ${vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'}`}>
                            {activeProvider?.name || t('chat.modelSelectAria')}
                          </span>
                        </span>
                        <ChevronRight size={16} aria-hidden className="shrink-0 opacity-70" />
                      </button>
                      {thinkingSupported && (
                        <div className={`border-t px-2 pt-2 ${vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/15'}`}>
                          <div className="flex min-h-9 items-center gap-2">
                            <Brain size={16} aria-hidden className={`shrink-0 ${thinkingActive ? 'text-md-tertiary' : 'opacity-70'}`} />
                            <div className="min-w-0 flex-1">
                              <div className="text-ui-xs font-medium">{t('chat.thinkingLevel')}</div>
                              <div className={`text-ui-xs ${thinkingActive ? 'text-md-tertiary' : vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'}`}>
                                {thinkingAlwaysOn && !hasReasoningLevels ? t('chat.thinkingAlwaysOn') : thinkingStatus}
                              </div>
                            </div>
                            {!thinkingAlwaysOn && (
                              <button
                                type="button"
                                role="switch"
                                aria-label={t('chat.thinkingToggle')}
                                aria-checked={thinkingActive}
                                onClick={toggleThinking}
                                className="md-focus grid min-h-9 min-w-11 shrink-0 place-items-center rounded-md3-sm max-md:min-h-11"
                              >
                                <span aria-hidden className={`flex h-5 w-9 items-center rounded-full border px-0.5 transition-colors ${
                                  thinkingActive
                                    ? 'justify-end border-md-tertiary bg-md-tertiary text-md-onTertiary'
                                    : 'justify-start border-dark-onSurfaceVariant/30 bg-dark-surfaceContainer text-dark-onSurfaceVariant'
                                }`}>
                                  <span className="size-3.5 rounded-full bg-current" />
                                </span>
                              </button>
                            )}
                          </div>
                          {reasoningEfforts.length > 1 && (
                            <ReasoningEffortSlider efforts={reasoningEfforts} index={currentEffortIndex} active={thinkingActive} onSelect={setReasoningEffort} />
                          )}
                        </div>
                      )}
                      {showAdvisor && (
                        <button
                          type="button"
                          onClick={() => setModelMenuLevel(ADVISOR_MENU)}
                          aria-label={`${t('chat.advisor.label')} · ${advisorSummary}`}
                          className={`md-focus flex min-h-11 w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-start transition-colors ${
                            vibe ? 'hover:bg-white/15' : 'hover:bg-dark-surfaceContainerHigh'
                          }`}
                        >
                          <MessageSquareQuote size={16} aria-hidden className={`shrink-0 ${advisorModel ? 'text-md-primary' : 'opacity-70'}`} />
                          <span className="min-w-0 flex-1">
                            <span className="block text-ui-xs font-medium">{t('chat.advisor.label')}</span>
                            <span className={`block truncate text-ui-xs ${vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'}`} title={advisorSummary}>
                              {advisorSummary}
                            </span>
                          </span>
                          <ChevronRight size={16} aria-hidden className="shrink-0 opacity-70" />
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className={`flex items-center gap-1.5 border-b px-2 py-1.5 ${vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/10'}`}>
                      <button
                        ref={modelPanelFirstControlRef}
                        type="button"
                        onClick={() => setModelMenuLevel(modelMenuLevel === 'root' || modelMenuLevel === ADVISOR_MENU ? 'overview' : modelMenuLevel === 'providers' ? 'root' : 'providers')}
                        aria-label={t('common.back')}
                        className={`md-focus grid size-8 shrink-0 place-items-center rounded-md3-sm max-md:size-11 ${
                          vibe ? 'hover:bg-white/10 text-white/80' : 'hover:bg-dark-surfaceContainer text-dark-onSurfaceVariant'
                        }`}
                      >
                        <ArrowLeft size={15} aria-hidden />
                      </button>
                      <span className="truncate text-ui-xs font-semibold">
                        {modelMenuLevel === ADVISOR_MENU ? t('chat.advisor.label') : modelMenuLevel === 'root' ? t('chat.modelSelectAria') : menuProvider?.name || t('joule.customModels')}
                      </span>
                    </div>
                  )}

                  {modelMenuLevel === ADVISOR_MENU && showAdvisor && (
                    <div className="space-y-2 p-2.5">
                      <p className={`px-2 py-1 text-ui-xs leading-relaxed ${vibe ? 'text-white/75' : 'text-dark-onSurfaceVariant'}`}>
                        {t('chat.advisor.description')}
                      </p>
                      <button
                        type="button"
                        aria-pressed={!advisorSelection}
                        disabled={savingAdvisorSelection}
                        onClick={() => handleSelectAdvisor(undefined)}
                        className={`${advisorOptionClass} font-medium`}
                      >
                        <span className="flex-1">{t('chat.advisor.off')}</span>
                        {!advisorSelection && <Check size={15} aria-hidden className="shrink-0 text-md-primary" />}
                      </button>
                      {advisorProviders.map((provider) => (
                        <div key={provider.id} role="group" aria-label={provider.name}>
                          <div className={`px-2.5 py-1 text-ui-xs font-medium ${vibe ? 'text-white/70' : 'text-dark-onSurfaceVariant'}`}>
                            {provider.name}
                          </div>
                          {provider.models.map((model) => {
                            const selected = advisorSelection?.providerId === provider.id && advisorSelection.modelId === model.id
                            return (
                              <button
                                key={model.id}
                                type="button"
                                aria-pressed={selected}
                                disabled={savingAdvisorSelection}
                                onClick={() => handleSelectAdvisor({ providerId: provider.id, modelId: model.id })}
                                className={advisorOptionClass}
                              >
                                <span className="min-w-0 flex-1 truncate" title={model.label || model.id}>{model.label || model.id}</span>
                                {selected && <Check size={15} aria-hidden className="shrink-0 text-md-primary" />}
                              </button>
                            )
                          })}
                        </div>
                      ))}
                      {advisorProviders.length === 0 && (
                        <div>
                          <p className={`px-2 py-1 text-ui-xs leading-relaxed ${vibe ? 'text-white/75' : 'text-dark-onSurfaceVariant'}`}>
                            {t('chat.advisor.noModels')}
                          </p>
                          <button type="button" onClick={manageProviders} className={`${advisorOptionClass} font-medium`}>
                            <Settings2 size={15} aria-hidden /> {t('joule.manageProviders')}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {modelMenuLevel === 'root' && (
                    jouleProvider ? (
                      <>
                        <div className={`sticky top-0 z-10 w-full flex items-center gap-1.5 px-3 py-1.5 max-md:py-3 text-[10px] max-md:text-xs font-semibold uppercase tracking-wide backdrop-blur-sm ${
                          vibe ? 'text-white/60 bg-black/25' : 'text-dark-onSurfaceVariant/70 bg-dark-surfaceContainerHighest/95'
                        }`}>
                          <img src={JOULE_MARK} alt="" className="w-4 h-4 rounded-[4px] flex-shrink-0" />
                          <span className="truncate flex-1 text-left">Joule</span>
                          <span className={`px-1.5 py-px rounded text-[9px] normal-case font-medium flex-shrink-0 ${
                            jouleUnlocked
                              ? 'bg-md-primary/15 text-md-primary'
                              : 'bg-md-error/15 text-md-error'
                          }`}>
                            {jouleUnlocked ? (joulePlan?.label ?? t('joule.statusConnected')) : t('joule.modelsLocked')}
                          </span>
                        </div>
                        {jouleProvider.models.length === 0 ? (
                          <div className={`px-3 py-3 text-xs ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant'}`}>
                            {t('common.loading')}
                          </div>
                        ) : jouleProvider.models.map((m) => {
                          const active = settings.activeProviderId === 'joule' && settings.activeModelId === m.id
                          return (
                            <button
                              type="button"
                              key={m.id}
                              onClick={() => handleSelectModel('joule', m.id)}
                              disabled={!jouleUnlocked}
                              aria-current={active || undefined}
                              title={jouleUnlocked ? undefined : t('joule.modelsLocked')}
                              className={`w-full text-left pl-5 pr-3 py-2 max-md:py-3.5 transition-colors ${
                                !jouleUnlocked
                                  ? 'opacity-45 cursor-not-allowed'
                                  : active
                                    ? vibe ? 'text-md-primary bg-md-primary/10' : 'text-md-primary bg-md-primary/5'
                                    : vibe ? 'text-white/90 hover:bg-white/10' : 'text-dark-onSurface hover:bg-dark-surfaceContainer'
                              }`}
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs max-md:text-[15px] font-medium truncate flex-1">{m.label || m.id}</span>
                                {!jouleUnlocked && <Lock size={11} className="flex-shrink-0 opacity-70" />}
                                {active && jouleUnlocked && <Check size={12} className="flex-shrink-0" />}
                              </div>
                              {m.label && (
                                <div className={`text-[10px] max-md:text-xs truncate mt-0.5 ${active ? 'text-md-primary/70' : vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/70'}`}>
                                  {m.id}
                                </div>
                              )}
                            </button>
                          )
                        })}
                        {!jouleUnlocked && (
                          <button
                            type="button"
                            onClick={openJouleSubscribe}
                            className={`w-full flex items-center gap-2 pl-5 pr-3 py-2 max-md:py-3.5 text-xs max-md:text-sm font-medium transition-colors ${
                              vibe ? 'text-md-primary hover:bg-white/10' : 'text-md-primary hover:bg-md-primary/10'
                            }`}
                          >
                            <Lock size={12} /> {t('joule.viewSubscription')}
                          </button>
                        )}
                        <div className={`my-1 border-t ${vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/10'}`} />
                        <button
                          type="button"
                          onClick={() => setModelMenuLevel('providers')}
                          className={`w-full flex items-center gap-2 px-3 py-2 max-md:py-3.5 text-xs max-md:text-sm transition-colors ${
                            vibe ? 'text-dark-onSurface hover:bg-white/10' : 'text-dark-onSurface hover:bg-dark-surfaceContainer'
                          }`}
                        >
                          <Layers size={13} className="opacity-70" />
                          <span className="flex-1 text-left">{t('joule.customModels')}</span>
                          <span className={`text-[10px] ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/60'}`}>{customProviders.length}</span>
                          <ChevronRight size={13} className="opacity-50" />
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={openJouleAccount}
                          className={`w-full flex items-center gap-2 px-3 py-2.5 max-md:py-3.5 text-xs max-md:text-sm transition-colors ${
                            vibe ? 'text-md-primary hover:bg-white/10' : 'text-md-primary hover:bg-md-primary/10'
                          }`}
                        >
                          <img src={JOULE_MARK} alt="" className="w-5 h-5 rounded-md3-xs flex-shrink-0" />
                          <span className="flex-1 text-left">{t('joule.loginToJoule')}</span>
                          <ChevronRight size={13} className="opacity-50" />
                        </button>
                        <div className={`my-1 border-t ${vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/10'}`} />
                        <button
                          type="button"
                          onClick={() => setModelMenuLevel('providers')}
                          className={`w-full flex items-center gap-2 px-3 py-2 max-md:py-3.5 text-xs max-md:text-sm transition-colors ${
                            vibe ? 'text-dark-onSurface hover:bg-white/10' : 'text-dark-onSurface hover:bg-dark-surfaceContainer'
                          }`}
                        >
                          <Layers size={13} className="opacity-70" />
                          <span className="flex-1 text-left">{t('joule.customModels')}</span>
                          <span className={`text-[10px] ${vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/60'}`}>{customProviders.length}</span>
                          <ChevronRight size={13} className="opacity-50" />
                        </button>
                      </>
                    )
                  )}

                  {modelMenuLevel === 'providers' && (
                    <>
                      {customProviders.length === 0 ? (
                        <div className={`px-3 py-3 text-xs ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant'}`}>
                          {t('chat.noModels')}
                        </div>
                      ) : customProviders.map((p) => {
                        const hasActive = p.id === settings.activeProviderId
                        return (
                          <button
                            type="button"
                            key={p.id}
                            onClick={() => setModelMenuLevel(p.id)}
                            className={`w-full flex items-center gap-2 px-3 py-2.5 max-md:py-3.5 text-left transition-colors ${
                              vibe ? 'text-white/90 hover:bg-white/10' : 'text-dark-onSurface hover:bg-dark-surfaceContainer'
                            }`}
                          >
                            <span className="flex-1 min-w-0">
                              <span className="flex items-center gap-1.5">
                                <span className="text-xs max-md:text-[15px] font-medium truncate">{p.name}</span>
                                {hasActive && <span className="w-1.5 h-1.5 rounded-full bg-md-primary flex-shrink-0" />}
                              </span>
                              <span className={`block text-[10px] truncate mt-0.5 ${vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/70'}`}>
                                {t('joule.modelCount', { n: p.models.length })} · {p.apiCompat === 'anthropic' ? 'Anthropic' : 'OpenAI'}
                              </span>
                            </span>
                            <ChevronRight size={13} className="opacity-50 flex-shrink-0" />
                          </button>
                        )
                      })}
                      <div className={`my-1 border-t ${vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/10'}`} />
                      <button
                        type="button"
                        onClick={handleAddCustomModel}
                        className={`w-full flex items-center gap-2 px-3 py-2 max-md:py-3.5 text-xs max-md:text-sm transition-colors ${
                          vibe ? 'text-md-primary hover:bg-white/10' : 'text-md-primary hover:bg-md-primary/10'
                        }`}
                      >
                        <Plus size={13} /> {t('joule.addCustomModel')}
                      </button>
                      <button
                        type="button"
                        onClick={manageProviders}
                        className={`w-full flex items-center gap-2 px-3 py-2 max-md:py-3.5 text-xs max-md:text-sm transition-colors ${
                          vibe ? 'text-white/70 hover:bg-white/10' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer'
                        }`}
                      >
                        <Settings2 size={13} /> {t('joule.manageProviders')}
                      </button>
                    </>
                  )}

                  {modelMenuLevel !== 'overview' && modelMenuLevel !== 'root' && modelMenuLevel !== 'providers' && modelMenuLevel !== ADVISOR_MENU && (
                    !menuProvider ? (
                      <div className={`px-3 py-3 text-xs ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant'}`}>
                        {t('chat.noModels')}
                      </div>
                    ) : menuProvider.models.map((m) => {
                      const active = menuProvider.id === settings.activeProviderId && m.id === settings.activeModelId
                      return (
                        <button
                          type="button"
                          key={m.id}
                          onClick={() => handleSelectModel(menuProvider.id, m.id)}
                          aria-current={active || undefined}
                          className={`md-focus w-full text-left px-3 py-2 max-md:py-3.5 transition-colors ${
                            active
                              ? vibe ? 'text-md-primary bg-md-primary/10' : 'text-md-primary bg-md-primary/5'
                              : vibe ? 'text-white/90 hover:bg-white/10' : 'text-dark-onSurface hover:bg-dark-surfaceContainer'
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs max-md:text-[15px] font-medium truncate flex-1">{m.label || m.id}</span>
                            {active && <Check size={12} aria-hidden className="flex-shrink-0" />}
                          </div>
                          {m.label && m.label !== m.id && (
                            <div className={`text-[10px] max-md:text-xs truncate mt-0.5 ${active ? 'text-md-primary/70' : vibe ? 'text-white/50' : 'text-dark-onSurfaceVariant/70'}`}>
                              {m.id}
                            </div>
                          )}
                        </button>
                      )
                    })
                  )}
                </div>
              </>
            )}
          </div>

          {!isWebUIMode && (
            <VoiceInputButton
              textareaRef={textareaRef}
              sessionId={sessionId}
              language={i18n.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'}
              vibe={vibe}
              disabled={submitting || rewinding || queueDraftBlocked || isStopping || isCompacting}
              onInsert={insertVoiceText}
              onError={setFeedback}
            />
          )}

          {/* Send / Stop button */}
          <button
            type="button"
            onClick={isStreaming ? onStop : handleSend}
            disabled={!remoteConnected || rewinding || isStopping || (!isStreaming && (savingAdvisorSelection || submitting || queueDraftBlocked || (!compactMode && !content.trim() && attachments.length === 0)))}
            aria-label={isStopping ? t('chat.stopping') : isStreaming ? t('chat.stopResponseAria') : isCompacting ? t('chat.queueMessageAria') : t('chat.sendMessageAria')}
            title={isStopping ? t('chat.stopping') : isStreaming ? t('chat.stopResponseAria') : t('chat.sendMessageAria')}
            className={`chat-toolbar-send md-focus h-9 w-9 max-md:h-11 max-md:w-11 flex-shrink-0 flex items-center justify-center rounded-md3-sm transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
              isStreaming
                ? 'bg-md-error text-md-onError hover:bg-md-error/90'
                : vibe
                  ? 'bg-white/25 text-white hover:bg-white/35'
                  : 'bg-md-primary text-md-onPrimary hover:bg-md-primary/90'
            }`}
          >
            {isStopping || (submitting && !isStreaming)
              ? <Loader2 size={isMobile ? 18 : 14} className="animate-spin" />
              : isStreaming
                ? <Square size={isMobile ? 18 : 14} />
                : <Send size={isMobile ? 20 : 16} />}
          </button>
        </div>
      </div>

      {remoteFolderPickerOpen && createPortal((
        <>
          <div className="fixed inset-0 z-[70] bg-black/55 animate-fade-in" onClick={() => setRemoteFolderPickerOpen(false)} aria-hidden />
          <div ref={folderPickerPanelRef} tabIndex={-1} className={`fixed z-[71] inset-x-4 top-1/2 -translate-y-1/2 max-w-lg mx-auto max-h-[80dvh] rounded-md3-md border shadow-elevation-3 overflow-y-auto outline-none animate-fade-in ${
            vibe ? 'bg-white/10 border-white/15 backdrop-blur-2xl text-white' : 'bg-dark-surfaceContainer border-dark-onSurfaceVariant/15 text-dark-onSurface'
          }`} role="dialog" aria-modal="true" aria-label={t('chat.folderBrowseHost')}>
            <div className="flex items-center gap-2 px-3 py-2 border-b border-dark-onSurfaceVariant/10">
              <button type="button" onClick={navigateRemoteParent} disabled={!parentFolderPath(remoteFolderPath) || remoteFolderLoading} className="p-1.5 rounded-md3-sm hover:bg-dark-surfaceContainerHigh disabled:opacity-30" title={t('chat.folderParent')} aria-label={t('chat.folderParent')}>
                <ChevronDown size={15} className="rotate-90" />
              </button>
              <span className="text-xs truncate flex-1" title={remoteFolderPath}>{remoteFolderPath || t('chat.folderNone')}</span>
              <button type="button" onClick={() => setRemoteFolderPickerOpen(false)} className="p-1.5 max-md:p-3 rounded-md3-sm hover:bg-dark-surfaceContainerHigh" title={t('common.close')} aria-label={t('common.close')}>
                <X size={15} />
              </button>
            </div>
            <form className="flex items-center gap-2 border-b border-dark-onSurfaceVariant/10 p-3" onSubmit={(event) => {
              event.preventDefault()
              void loadRemoteFolder(remoteFolderAddress.trim()).catch(() => setFeedback(t('chat.folderSelectionFailed')))
            }}>
              <input value={remoteFolderAddress} onChange={(event) => setRemoteFolderAddress(event.target.value)} aria-label={t('chat.folderPathLabel')} placeholder={t('chat.folderPathHint')} autoComplete="off" spellCheck={false} className={`md-focus min-h-11 min-w-0 flex-1 rounded-md3-sm border px-3 text-ui-xs ${vibe ? 'border-white/20 bg-black/20 text-white' : 'border-dark-onSurfaceVariant/20 bg-dark-surface text-dark-onSurface'}`} />
              <button type="submit" disabled={!remoteFolderAddress.trim() || remoteFolderLoading} className="md-focus min-h-11 rounded-md3-sm px-3 text-ui-xs hover:bg-dark-surfaceContainerHigh disabled:opacity-40">{t('chat.folderGo')}</button>
            </form>
            <div className="max-h-64 overflow-y-auto p-1">
              {remoteFolderLoading ? (
                <div className="px-3 py-6 text-center text-xs opacity-60">{t('chat.folderLoading')}</div>
              ) : remoteFolderEntries.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs opacity-60">{t('chat.folderNoSubfolders')}</div>
              ) : (
                remoteFolderEntries.map((entry) => {
                  const childPath = appendFolderPath(remoteFolderPath, entry.name)
                  return (
                    <button key={childPath} type="button" onClick={() => void loadRemoteFolder(childPath).catch(() => {})} className="w-full flex items-center gap-2 px-3 py-2 rounded-md3-sm text-left text-xs hover:bg-dark-surfaceContainerHigh">
                      <FolderOpen size={14} className="text-md-info flex-shrink-0" />
                      <span className="truncate">{entry.name}</span>
                    </button>
                  )
                })
              )}
            </div>
            <div className="flex items-center justify-end gap-2 px-3 py-2 border-t border-dark-onSurfaceVariant/10">
              <button type="button" onClick={() => setRemoteFolderPickerOpen(false)} className="md-focus min-h-9 max-md:min-h-11 px-3 py-1.5 text-ui-xs rounded-md3-sm hover:bg-dark-surfaceContainerHigh">{t('common.cancel')}</button>
              <button type="button" onClick={selectRemoteFolder} disabled={!remoteFolderPath || remoteFolderLoading} className="md-focus min-h-9 max-md:min-h-11 px-3 py-1.5 text-ui-xs rounded-md3-sm bg-md-primary text-md-onPrimary hover:bg-md-primary/90 disabled:opacity-40">{t('chat.folderUseThis')}</button>
            </div>
          </div>
        </>
      ), document.body)}

      {/* Disclaimer - only in default mode */}
      {!isWelcome && (
        <div className="text-center mt-1.5 max-w-5xl mx-auto">
          <span className={`text-ui-xs ${vibe ? 'text-white/60' : 'text-dark-onSurfaceVariant/60'}`}>{t('chat.disclaimer')}</span>
        </div>
      )}

      {/* 新文件夹授权弹窗 */}
      {pendingQueuedEdit && (
        <ConfirmDialog
          title={t('chat.queuedEditReplaceTitle')}
          message={t('chat.queuedEditReplaceBody')}
          variant="danger"
          onConfirm={() => { void applyQueuedEdit(pendingQueuedEdit); setPendingQueuedEdit(null) }}
          onCancel={() => setPendingQueuedEdit(null)}
        />
      )}
      {queueRecoveryId && (
        <ConfirmDialog title={t('chat.queueRecoverTitle')} message={t('chat.queueRecoverBody')}
          confirmText={t('chat.queueRecover')} variant="danger"
          onConfirm={() => { recoverComposerQueue(sessionId, queueRecoveryId); setQueueRecoveryId(null) }}
          onCancel={() => setQueueRecoveryId(null)} />
      )}
      {pendingFolder && (
        <ConfirmDialog
          title={t('chat.folderPermissionTitle')}
          message={t('chat.folderPermissionMsg', { folder: pendingFolder })}
          confirmText={t('chat.folderPermissionAllow')}
          cancelText={t('chat.folderPermissionDeny')}
          onConfirm={confirmPendingFolder}
          onCancel={rejectPendingFolder}
        />
      )}

      {/* 完全访问切换确认（对齐 ZCode 的 YOLO 门）：风险说明 + 「我已了解风险」复选框，
          确认按钮在勾选前置灰；每次切换都重新勾——这是唯一的升档摩擦，不记忆、不跳过。 */}
      {fullAccessConfirm && createPortal((
        <div
          className={`fixed z-[70] flex items-center justify-center animate-fade-in ${
            vibe ? 'inset-0 bg-black/50 backdrop-blur-sm' : 'inset-x-0 bottom-0 top-11 bg-black/60'
          }`}
          onClick={() => setFullAccessConfirm(false)}
        >
          <div
            ref={fullAccessPanelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="approval-full-confirm-title"
            className="w-[400px] max-w-[calc(100vw-2rem)] max-h-[80dvh] overflow-y-auto bg-dark-surfaceDim text-dark-onSurface rounded-md3-xl border border-dark-onSurfaceVariant/10 flex flex-col shadow-elevation-3 outline-none animate-pop-in"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-dark-onSurfaceVariant/10">
              <div className="flex items-center gap-2">
                <TriangleAlert size={18} className="text-md-warning" />
                <h2 id="approval-full-confirm-title" className="text-base font-semibold">{t('chat.approvalFullConfirmTitle')}</h2>
              </div>
              <button
                type="button"
                onClick={() => setFullAccessConfirm(false)}
                aria-label={t('common.close')}
                className="md-focus w-7 h-7 flex items-center justify-center rounded-md3-sm hover:bg-dark-surfaceContainerHigh transition-colors text-dark-onSurfaceVariant"
              >
                <X size={14} />
              </button>
            </div>
            <div className="px-5 py-4">
              <p className="text-sm text-dark-onSurfaceVariant leading-relaxed">{t('chat.approvalFullConfirmBody')}</p>
              <label className="mt-3 flex items-start gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={fullAccessAck}
                  onChange={(e) => setFullAccessAck(e.target.checked)}
                  className="mt-0.5 w-5 h-5 flex-shrink-0 accent-md-warning"
                />
                <span className="text-sm">{t('chat.approvalFullConfirmCheckbox')}</span>
              </label>
            </div>
            <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-dark-onSurfaceVariant/10">
              <button
                type="button"
                onClick={() => setFullAccessConfirm(false)}
                className="md-focus min-h-10 max-md:min-h-11 px-4 py-2 rounded-md3-sm text-ui-sm text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={!fullAccessAck}
                onClick={() => { settings.updateSettings({ approvalMode: 'full' }); setFullAccessConfirm(false) }}
                className="md-focus min-h-10 max-md:min-h-11 px-4 py-2 rounded-md3-sm border border-md-confirmationForeground/20 text-ui-sm font-medium transition-colors bg-md-confirmationSurface text-md-confirmationForeground hover:bg-md-confirmationSurface/90 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {t('chat.approvalFullConfirmConfirm')}
              </button>
            </div>
          </div>
        </div>
      ), document.body)}
    </div>
  )
}
