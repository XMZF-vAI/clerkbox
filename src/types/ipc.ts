import type { ApiCompat, MemoryEntry, MemoryType } from './agent'
import type { AgentCommand, AgentCommandResult, AgentEvent, AgentSnapshot } from '../agent-core/protocol'
import type { RemoteAccessStatus, RemoteEnableOptions } from '../remote/protocol'
import type { JouleLoginResult, JouleStateSnapshot } from './joule'
import type { CommandTaskCall, CommandTaskRequest, CommandTaskSnapshot, CommandTaskStartResult } from './command-task'
import type { SessionHookAuditRecord, SessionHookDefinition } from './session-hooks'
import type { BrowserViewportActionResult } from '../lib/browser-viewport'
import type {
  CarryConflict,
  CarrySelection,
  ClassifiedChanges,
  RemovalBlocker,
  WorktreeEntry,
  WorktreeIssue,
  WorktreeRecord,
  WorktreeState,
} from '../lib/git-worktree'
import type { DocumentToolActionResult, DocumentToolInfo } from './document-tools'
import type { WorkspaceTarget, WorkspaceTargetInfo } from './workspace-target'
import type { ShareAttachmentManifestEntry, ShareCreateResult, ShareSnapshot, ShareSummary } from './share'
export type { ShareAttachmentManifestEntry, ShareCreateResult, ShareSnapshot, ShareSummary } from './share'
/**
 * IM 机器人的跨进程类型与主进程共用一份定义（该模块只依赖 zod，且这里全是 type import，
 * 编译后即被擦除，不会把主进程代码或 zod 打进渲染层包）。
 * 复制一份到渲染层正是本项目一直在消灭的那类问题：两侧字段各长一半，错只在真机上暴露。
 */
import type {
  BindCodeResult,
  BotConfig,
  BotCredentialInput,
  NewBot,
  BotListItem,
  BotsIpcResult,
  RuntimeStatus,
  WeixinQrEvent,
  WeixinQrSession,
} from '../../electron/im-bots/types'

export interface FileEntry {
  name: string
  isDirectory: boolean
  isFile: boolean
}

export interface WebUICapabilities {
  isRemoteClient: boolean
  canUpload: boolean
  canBrowseHostFolders: boolean
  maxUploadBytes: number
}

export interface WebUIUploadResult {
  name: string
  path: string
  size: number
  maxUploadBytes: number
}

export interface SessionRow {
  id: string
  title: string
  created_at: number
  updated_at: number
  /** 用户为本会话选择的工作目录（未选择时缺省） */
  working_dir?: string | null
  /** 会话创建时自动生成的默认工作目录（回填用） */
  default_work_dir?: string | null
  /** 本会话锁定的 harness 模式（default/codex/grok-build/dsh/dsh-minimal/zcode） */
  harness_mode?: string | null
  /** 归档时间戳；缺省 = 活动会话（老数据没有这个字段，一律视为活动） */
  archived_at?: number | null
}

/** 系统全局快捷键的注册结果：失败项带着原因回给设置页展示 */
export interface GlobalShortcutRegistrationResult {
  registered: string[]
  failed: Array<{ id: string; accelerator: string; reason: string }>
}

/** 对话正文搜索命中（口径见 src/lib/chat-search.ts） */
export interface MessageSearchHit {
  sessionId: string
  messageId: string
  excerpt: string
  matchIndex: number
  timestamp: number
}

/** 工作区文件搜索命中 */
export interface WorkspaceFileHit {
  path: string
  relativePath: string
  line: number
  excerpt: string
  matchIndex: number
}

export interface MessageRow {
  id: string
  session_id: string
  role: string
  content: string
  thinking_content?: string | null
  timestamp: number
  tool_calls?: string | null
  tool_results?: string | null
  /** 附件（MessageAttachment[] 的 JSON 序列化） */
  attachments?: string | null
  finish_reason?: string | null
  is_compact?: number  // 0 or 1 — marks compact boundary/summary messages
  is_compact_attachment?: number  // 0 or 1 — marks post-compaction file-restore messages
  is_sub_agent_card?: number  // 0 or 1 — marks sub-agent card placeholder messages
  sub_agent_id?: string | null  // associated sub-agent run id
  /** 发送时的任务工作流（'spec' | 'plan' | 'goal'），仅 user 消息携带 */
  task_mode?: string | null
  /** 发送时选中的 Skill 快照 JSON，仅 user 消息携带 */
  skills?: string | null
  /** FileCheckpoint[] 的 JSON 序列化：本轮写文件前的快照索引（回滚依据），仅 user 消息携带 */
  file_checkpoints?: string | null
  /** FileMutationGap[] 的 JSON 序列化：本轮无法回滚的改动，仅 user 消息携带 */
  mutation_gaps?: string | null
  /** 0 or 1 —— 本轮文件改动已被撤销，Undo 与「回滚文件」档置灰 */
  files_reverted?: number
  /** 0 or 1 —— 合成的「文件已撤销」回执（user 角色承载，渲染成回执条而非用户气泡） */
  is_rewind_notice?: number
  /** 0 or 1 —— 后台子代理完成通知（user 角色承载，渲染成通知条而非用户气泡） */
  is_sub_agent_notice?: number
}

export interface WebSearchResult {
  title: string
  snippet: string
  url: string
}

// ── MCP (Model Context Protocol) ──

/** MCP 服务器连接方式 */
export type McpTransportType = 'stdio' | 'http'

/** 一条 MCP 服务器配置（env/headers 可能含密钥，随设置一起持久化） */
export interface McpServerConfig {
  id: string
  name: string
  transport: McpTransportType
  enabled: boolean
  /** stdio：启动命令，如 npx / uvx / node */
  command?: string
  /** stdio：命令参数 */
  args?: string[]
  /** stdio：环境变量（可含 API Token 等密钥） */
  env?: Record<string, string>
  /** http：服务器 URL（streamable-http / SSE 自动识别） */
  url?: string
  /** http：附加请求头（可含 Authorization 等密钥） */
  headers?: Record<string, string>
}

/** 连接后发现的单个 MCP 工具（已带 mcp__前缀名） */
export interface McpToolInfo {
  name: string
  description: string
  /** JSON Schema 参数定义 */
  parameters: object
}

/** MCP 服务器运行状态 */
export interface McpServerStatus {
  id: string
  name: string
  transport: McpTransportType
  enabled: boolean
  state: 'connecting' | 'connected' | 'error' | 'disabled'
  toolCount: number
  /** 连接成功时返回该服务器提供的工具清单 */
  tools: McpToolInfo[]
  error?: string
}

/** MCP 插件市场条目的连接配置（解析自 mcp-cn.com 的 connections 字段） */
export interface McpMarketConnection {
  type: McpTransportType
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

/** MCP 插件市场（mcp-cn.com / MCP Hub 中国版）的服务器条目 */
export interface McpMarketServer {
  id: string
  name: string
  qualifiedName: string
  description: string
  logo: string | null
  creator: string
  useCount: number
  tags: string[]
  isDomestic: boolean
  packageUrl: string | null
  connection: McpMarketConnection | null
}

// ── 热土引擎（REngine）账号系统 ──

/** 热土用户信息 */
export interface RtUser {
  id: number
  uuid?: string
  username: string
  email?: string
  emailVerified?: boolean
  isBetaUser?: boolean
}

/** 账号登录态 */
export interface AccountStatus {
  loggedIn: boolean
  user?: RtUser
  lastSyncAt: { memory?: number; models?: number; mcp?: number }
}

/** TencentDB Agent Memory Gateway 连接状态 */
export interface AgentMemoryStatus {
  configured: boolean
  reachable: boolean
  endpoint?: string
  error?: string
}

export interface AgentMemoryMigrationResult {
  ok: boolean
  imported: number
  skipped: number
  failed: number
  source: 'local' | 'local+legacy-cloud' | 'none'
  error?: string
}

export interface AgentMemoryCaptureInput {
  sessionId: string
  workingDir?: string
  messages: Array<{ id?: string; role: 'user' | 'assistant' | 'system'; content: string; timestamp?: string }>
}

export interface AgentMemorySearchResult {
  content: string
  type?: string
  score?: number
  source: 'tencentdb' | 'legacy'
}

export interface AgentMemoryContext {
  configured: boolean
  core: string
  scenarios: Array<{ path: string; summary?: string; content: string }>
}

/** 可同步的数据种类 */
export type AccountSyncKind = 'memory' | 'models' | 'mcp'

/** 单项同步结果 */
export interface AccountSyncResultItem {
  kind: AccountSyncKind
  ok: boolean
  error?: string
  skipped?: boolean
}

/** 从云端下载的模型配置（providers 含 apiKey） */
export interface DownloadedModelConfig {
  providers: import('./agent').ModelProvider[]
  activeProviderId?: string
  activeModelId?: string
}

/** 从云端下载的 MCP 配置（servers 含 env/headers 敏感字段） */
export interface DownloadedMcpConfig {
  servers: McpServerConfig[]
}

/** 下载同步结果（models/mcp 仅当请求包含对应 kind 且成功时返回） */
export interface AccountSyncDownloadResult {
  results: AccountSyncResultItem[]
  models?: DownloadedModelConfig
  mcp?: DownloadedMcpConfig
}

/** 同步加密密码状态（密码本体只存本地，绝不上传） */
export interface SyncPassphraseStatus {
  set: boolean
}

// ── VIBE 氛围模式 ──

/** 玻璃模式实际生效的渲染轨道 */
export type VibeGlassTrack = 'acrylic' | 'transparent' | 'fallback'

// ── 自动更新（TitleBar 版本号标签） ──

/** 主进程 updater 状态机的快照（任何变化全量推送到渲染端） */
export interface UpdaterState {
  /** 当前环境是否启用更新功能（dev 模式 / 不支持的平台为 false） */
  supported: boolean
  /** true = 可自动下载并重启安装；false = 仅提示新版本，点击跳转 Release 页 */
  canAutoInstall: boolean
  phase: 'idle' | 'checking' | 'downloading' | 'ready'
  currentVersion: string
  newVersion: string | null
  /** GitHub Release 正文（已剥离 Markdown），悬浮提示用 */
  releaseNotes: string | null
  releaseUrl: string | null
  /** 下载进度 0-100 */
  progress: number | null
  lastCheckedAt: number | null
  /** agent 是否忙碌（ready 点击时用于决定是否弹中断确认） */
  agentBusy: boolean
}

/** 系统媒体会话（SMTC）状态快照 */
export interface SystemMediaState {
  /** 当前是否存在活跃的系统媒体会话 */
  available: boolean
  title?: string
  artist?: string
  album?: string
  /** Playing / Paused / Stopped / Changing */
  status?: string
  positionMs?: number
  durationMs?: number
  /** 专辑封面 data URL（仅切歌时更新一次，避免高频大流量） */
  cover?: string
  /** 系统主音量 0-100 */
  volume?: number
}

/** 系统媒体控制命令 */
export type VibeMediaCommand =
  | { type: 'toggle' }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'next' }
  | { type: 'prev' }
  | { type: 'seek'; positionMs: number }
  | { type: 'volume'; volume: number }

// ── 内置工作台（Trae 式右侧面板坞） ──

/** 创建 PTY 终端的入参（仅桌面端可用） */
export interface PtyCreateInfo {
  /** 渲染层生成的终端实例 id（与工作台标签 id 一致） */
  id: string
  cwd?: string
  cols?: number
  rows?: number
  /** 工作区目标 id（缺省 = 本机）。终端开在哪里由它决定，与设备配对无关。 */
  targetId?: string
}

/** 托盘菜单与系统通知文案（主进程没有 i18n 机制，由渲染层下发） */
export interface TrayLabels {
  tooltip: string
  tooltipBusy: string
  showWindow: string
  recentSessions: string
  noRecentSessions: string
  quit: string
  quitConfirmTitle: string
  quitConfirmMessage: string
  firstHideNoticeTitle: string
  firstHideNoticeBody: string
  untitledSession: string
}

/** 托盘配置：关闭按钮行为 + 菜单里最多展示几条最近会话（3~8） */
export interface TrayConfig {
  closeBehavior: 'tray' | 'quit'
  recentSessionsLimit?: number
}

// ── Git 集成（编程模式：分支切换 / 变更审查 / 提交图谱）──
// 路径约定：workDir 为会话工作目录（仓库根或其子目录）；变更文件路径一律相对仓库根。

/** 仓库 HEAD 状态摘要（一次 getStatus 全带出，分支芯片与审查面板共用） */
export interface GitStatusSummary {
  /** 本机装没装 git（探测一次缓存） */
  isGitAvailable: boolean
  /** workDir 是否位于 git 仓库内 */
  isRepository: boolean
  headRefType: 'branch' | 'detached'
  branchName: string | null
  upstreamName: string | null
  ahead: number
  behind: number
  unstagedCount: number
  stagedCount: number
}

export type GitFileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'conflict' | 'untracked'

/** 一条变更文件；added/removed 为 null 表示二进制（numstat 的 "-"） */
export interface GitFileChange {
  /** 相对仓库根的路径（POSIX 分隔符） */
  path: string
  /** 重命名来源路径（renamed 时有值） */
  origPath?: string
  kind: GitFileKind
  added: number | null
  removed: number | null
}

export interface GitStatusResult {
  summary: GitStatusSummary
  /** 未暂存（含未跟踪/冲突） */
  unstaged: GitFileChange[]
  /** 已暂存 */
  staged: GitFileChange[]
}

export type GitDiffSource = 'staged' | 'unstaged'

export interface GitDiffResult {
  path: string
  availability: 'patch' | 'binary' | 'unavailable'
  /** unified patch 正文；binary/unavailable 时为 null */
  patch: string | null
}

export interface GitLocalBranch {
  name: string
  isCurrent: boolean
  upstreamName: string | null
  commitHash: string | null
  commitTimestampMs: number | null
}

export interface GitBranchListResult {
  headRefType: 'branch' | 'detached'
  currentBranchName: string | null
  branches: GitLocalBranch[]
}

/** 切/建分支失败原因的稳定码（git stderr 归一，UI 按 code 出文案） */
export type GitBranchIssueCode =
  | 'changes-would-be-overwritten'
  | 'branch-in-other-worktree'
  | 'unknown-branch'
  | 'not-a-repository'

export interface GitBranchMutationResult {
  ok: boolean
  action: 'switch' | 'create-and-switch'
  branchName: string
  didChange: boolean
  created: boolean
  issues: Array<{ code: GitBranchIssueCode; message: string }>
}

export type GitCommitRefKind = 'branch' | 'remote' | 'tag' | 'head'

export interface GitCommitRef {
  name: string
  kind: GitCommitRefKind
}

export interface GitCommitGraphCommit {
  hash: string
  parents: string[]
  refs: GitCommitRef[]
  subject: string
  authorName: string | null
  authoredAtMs: number | null
}

export interface GitCommitGraphResult {
  commits: GitCommitGraphCommit[]
  hasMore: boolean
}

export interface GitCommitResult {
  commitHash: string
}

export interface GitPushResult {
  branchName: string
  remoteName: string
  /** 本次是否带了 --set-upstream */
  setUpstream: boolean
  trackingBranchName: string | null
  /** 透传给 UI 的输出尾部（进度/错误信息） */
  output: string
}

export interface GitIdentity {
  userName: string | null
  userEmail: string | null
}

// ── 每任务独立 Git worktree（判定/状态机/闸门在 src/lib/git-worktree.ts，这里只放跨进程契约）──
export type {
  CarryConflict,
  CarrySelection,
  ClassifiedChanges,
  RemovalBlocker,
  WorktreeEntry,
  WorktreeIssue,
  WorktreeRecord,
  WorktreeState,
} from '../lib/git-worktree'

export interface GitWorktreePreviewRequest {
  /** 会话当前工作目录（仓库根或其子目录） */
  sourceDir: string
  /** 预计使用的分支名：只用来算默认目录名 */
  branch?: string
}

export interface GitWorktreePreviewResult {
  ok: boolean
  issues: WorktreeIssue[]
  repoRoot: string | null
  defaultTargetPath: string | null
  currentBranch: string | null
  headCommit: string | null
  branches: string[]
  changes: ClassifiedChanges | null
}

export interface GitWorktreeCreateRequest {
  sessionId: string
  /** 从哪个目录继承仓库（会话当前工作目录） */
  sourceDir: string
  /** 为该工作树新建的分支（必须尚不存在） */
  branch: string
  /** 起始 ref：分支名或提交 */
  baseRef: string
  targetPath?: string
  /** 是否把源工作树的未提交改动带进新工作树（staged/unstaged/untracked 分开勾） */
  carry?: CarrySelection
}

export interface GitWorktreeCreateResult {
  ok: boolean
  record: WorktreeRecord | null
  issues: WorktreeIssue[]
  carried: { staged: string[]; unstaged: string[]; untracked: string[] }
  conflicts: CarryConflict[]
  skipped: Array<{ path: string; source: 'staged' | 'unstaged' | 'untracked'; reason: 'limit-exceeded' }>
}

export interface GitWorktreeRecordResult {
  record: WorktreeRecord | null
  issues: WorktreeIssue[]
}

export interface GitWorktreeRemovalCheckRequest {
  sessionId: string
  /** 仍在跑的 shell 的工作目录（渲染层提供，宿主按路径包含关系筛） */
  runningShellCwds?: string[]
  /** 渲染层已知仍绑定在该目录上的其它会话 */
  otherSessionIds?: string[]
}

export interface GitWorktreeRemovalCheckResult {
  record: WorktreeRecord | null
  blocked: boolean
  blockers: RemovalBlocker[]
  issues: WorktreeIssue[]
}

export interface GitWorktreeRemoveRequest extends GitWorktreeRemovalCheckRequest {
  force?: boolean
  /** 强制移除必须带用户显式确认 */
  confirmed?: boolean
}

export interface GitWorktreeRemoveResult {
  ok: boolean
  record: WorktreeRecord | null
  blockers: RemovalBlocker[]
  issues: WorktreeIssue[]
}


export type VoiceRecognitionLanguage = 'zh' | 'en'

/** 分享创建入参：projection 由渲染层用同一份投影实现算好（预览即发布内容） */
export interface ShareCreatePayload {
  projection: unknown
  ttlMs: number
  mode: 'view' | 'import'
}

/** 分享导入入参：confirmed 必须是收件人本人的显式确认；新会话 id 由主进程生成并回传 */
export interface ShareImportPayload {
  token: string
  confirmed: boolean
}

/** 分享附件读取结果：base64 + 清单项（inert 内容由渲染层按纯静态方式处理） */
export interface ShareAttachmentReadResult {
  entry: ShareAttachmentManifestEntry
  data: string
}

export interface ShareImportResult {
  sessionId: string
  messageCount: number
  title: string
}

export interface ClerkBoxAPI {
  selectFolder: () => Promise<string | null>
  selectImageFile: () => Promise<string | null>
  selectChatFiles: () => Promise<string[] | null>
  /** 按磁盘路径读取图片文件，返回 base64 data URL */
  readImageFileBase64: (path: string) => Promise<string>
  /** 按磁盘路径读取预览文件，返回 base64 内容和 MIME 类型 */
  readFileBase64: (path: string) => Promise<{ data: string; mimeType: string; size: number }>
  selectAudioFile: () => Promise<string | null>
  selectMusicFolder: () => Promise<string | null>
  fileExists: (path: string) => Promise<boolean>
  /** 取 File 对应的磁盘绝对路径（Electron 42 起 File.path 已移除，须走 webUtils） */
  getPathForFile: (file: File) => string
  openExternal: (url: string) => Promise<void>
  confirmDialog: (title: string, message: string) => Promise<boolean>
  /** 多选项确认框；返回被按下按钮的下标。WebUI 侧不支持多选，恒返回 -1（= 拒绝） */
  confirmDialogWithOptions: (payload: { title: string; message: string; buttons: string[]; defaultIndex: number }) => Promise<number>
  windowAction: (action: 'minimize' | 'maximize' | 'close') => void
  isWindowMaximized: boolean
  onWindowStateChange: (callback: (isMaximized: boolean) => void) => () => void
  /** 订阅托盘菜单"点击某个对话"（主进程 → 渲染层）；返回退订函数 */
  onTrayOpenSession: (callback: (sessionId: string) => void) => () => void
  /** 下发托盘菜单/通知文案（语言切换时重新下发） */
  setTrayLabels: (labels: TrayLabels) => void
  /** 下发托盘配置（关闭按钮行为等） */
  setTrayConfig: (config: TrayConfig) => void
  /** 告知主进程渲染层桥接已就绪（用于消费暂存的会话点击） */
  notifyTrayReady: () => void
  /** 订阅内嵌浏览器的 target="_blank" / window.open 请求 */
  onBrowserNewTab: (callback: (url: string) => void) => () => void
  // ── Agent 动作通道（Browser Use / Computer Use）──
  agentBrowserCommand: (command: unknown) => Promise<unknown>
  /** Agent 浏览器 guest 是否已挂载（面板是否至少打开过一次） */
  agentBrowserReady: () => Promise<boolean>
  /** 内置浏览器设备预览与导出（setViewport / capturePng / exportPdf）；仅桌面主窗口可用 */
  browserViewportAction: (request: unknown) => Promise<BrowserViewportActionResult>
  /**
   * 请渲染层打开 Agent 浏览器标签。
   * 只有 AI 真的发出了浏览器命令时才会走到这里 —— 能力开关打开本身不触发。
   */
  agentBrowserEnsurePanel: (sessionId?: string) => Promise<boolean>
  onAgentBrowserEnsurePanel: (callback: (sessionId: string | null) => void) => () => void
  computerUseCommand: (action: unknown, sessionLabel?: string) => Promise<unknown>
  /** 一次运行结束 → 浮块退场 */
  endComputerUseControl: () => Promise<boolean>
  /** 用户按 Esc 叫停电脑操控 */
  onComputerUseUserStopped: (callback: () => void) => () => void
  /** 订阅「Agent 正在操作浏览器」事件（标签呼吸图标的数据源） */
  onAgentBrowserOperation: (callback: (event: { tabId: string; generation: number }) => void) => () => void
  /** 订阅「Agent 正在操控你的电脑」两阶段事件：scheduled → active → idle */
  onComputerUseOperation: (callback: (event: { phase: 'scheduled' | 'active' | 'idle' }) => void) => () => void
  readFile: (path: string) => Promise<string>
  writeFile: (path: string, content: string) => Promise<void>
  /** 删除单个文件（改动回滚收掉本轮新建的文件）；目录一律拒绝，不存在视为成功 */
  deleteFile: (path: string) => Promise<void>
  selectSkillFile: () => Promise<string | null>
  parseSkillFile: (filePath: string) => Promise<ParseSkillFileResult>
  /** 读取本地插件包目录（manifest 原文 + 包内文本文件），已做 realpath 包含性校验；仅桌面端 */
  pluginReadBundle: (dir: string) => Promise<PluginBundleReadResult>
  listDir: (path: string) => Promise<FileEntry[]>
  executeCommand: (command: string, cwd?: string, sessionId?: string, timeoutMs?: number) => Promise<{ stdout: string; stderr: string; exitCode: number; encodingFallback?: boolean; timedOut?: boolean }>
  executeCommandWithShell: (command: string, cwd: string | undefined, shellType: string, sessionId?: string, timeoutMs?: number) => Promise<{ stdout: string; stderr: string; exitCode: number; encodingFallback?: boolean; timedOut?: boolean }>
  cancelSessionCommands: (sessionId: string) => Promise<{ killed: number }>
  startCommandTask: (request: CommandTaskRequest) => Promise<CommandTaskStartResult>
  cancelCommandTaskCall: (call: CommandTaskCall) => Promise<boolean>
  waitForCommandTask: (sessionId: string, taskId: string) => Promise<CommandTaskSnapshot | undefined>
  listCommandTasks: (sessionId: string) => Promise<CommandTaskSnapshot[]>
  stopCommandTask: (sessionId: string, taskId: string) => Promise<boolean>
  onCommandTaskChanged: (callback: (task: CommandTaskSnapshot) => void) => () => void
  syncDesktopSessionHooks: (snapshot: { hooks: SessionHookDefinition[]; trustedDirectories: string[] }) => Promise<void>
  listDesktopSessionHookAudit: () => Promise<SessionHookAuditRecord[]>
  onDesktopSessionHookAudit: (callback: (record: SessionHookAuditRecord) => void) => () => void
  /** 系统全局快捷键（scope: 'global'）注册；传空数组 = 全部注销。仅桌面主窗口可调用。 */
  registerGlobalShortcuts: (bindings: Array<{ id: string; accelerator: string }>) => Promise<GlobalShortcutRegistrationResult>
  /** 系统全局快捷键被按下：主进程回调命令 id，由渲染层执行对应命令 */
  onGlobalShortcut: (callback: (commandId: string) => void) => () => void
  webSearch: (query: string, count?: number) => Promise<WebSearchResult[] | { error: string }>
  webFetch: (url: string, maxLength?: number) => Promise<{ content: string; url: string } | { error: string }>
  apiFetchModels: (cfg: ApiConnConfig) => Promise<{ models: FetchedModel[] } | { error: string }>
  apiTestConnection: (cfg: ApiConnConfig) => Promise<{ ok: true; latencyMs: number } | { error: string }>
  /** 探测模型图片输入支持：发纯色 PNG 并验证回复内容（HTTP 200 不代表支持，需模型真的说出颜色）。
   *  supported: true=确认支持 / false=确认不支持 / null=无法判定（保持现值） */
  apiTestVision: (cfg: ApiConnConfig, modelId: string) => Promise<{ ok: true; supported: boolean | null; reply?: string } | { ok: false; status?: number; error: string }>
  apiChatStream: (cfg: ApiConnConfig, body: unknown) => Promise<{ requestId: string }>
  apiAbort: (requestId: string) => Promise<void>
  onApiChunk: (callback: (payload: ApiChunkPayload) => void) => () => void
  // ── Agent 宿主通道（批次 B · P3 注册，P4 渲染层薄客户端使用）──
  /** 渲染层 → 主进程 AgentHost 的指令下发；返回值只表示是否受理，运行结果走事件 */
  agentCommand: (cmd: AgentCommand) => Promise<AgentCommandResult>
  /** 当前运行模式：main = 编排在宿主，renderer = 仍由渲染层自跑（P6 前默认后者） */
  agentHostMode: () => Promise<'main' | 'renderer'>
  /**
   * 渲染层 → 主进程的设置快照推送（IM bot 的模型配置来源）。
   * 仅桌面模式可用：远程界面推送等于让持 token 者指定上游与 Key，主进程拒收，
   * 这里在 WebUI 分支直接不发（与 agent:push-settings 黑名单条目三层防御）。
   */
  pushAgentSettings: (settings: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>
  /** 重连取回运行态并按 sinceSeq 补发缺口事件 */
  agentSnapshot: (sessionId: string | undefined, sinceSeq: number) => Promise<AgentSnapshot>
  /** 会话删除时回收宿主运行态（fire-and-forget） */
  agentDropSession: (sessionId: string) => void
  /** 订阅宿主事件流；返回退订函数。payload 带单调 seq */
  onAgentEvent: (callback: (payload: { seq: number; event: AgentEvent }) => void) => () => void
  loadApiKeys: () => Promise<Record<string, string>>
  saveApiKey: (id: string, apiKey: string) => Promise<void>
  removeApiKey: (id: string) => Promise<void>
  voiceRecognitionStatus: () => Promise<boolean>
  recognizeVoice: (audio: Uint8Array, language: VoiceRecognitionLanguage) => Promise<{ text: string }>
  // ── Joule 账号（设备码登录；Key 只落主进程 safeStorage）──
  jouleStartLogin: () => Promise<JouleLoginResult>
  jouleCancelLogin: () => Promise<void>
  jouleLogout: () => Promise<void>
  jouleGetState: () => Promise<JouleStateSnapshot>
  jouleRefresh: () => Promise<JouleStateSnapshot>
  jouleOpenDashboard: (section?: string) => Promise<void>
  /** 账号快照推送；返回退订函数 */
  onJouleState: (callback: (snapshot: JouleStateSnapshot) => void) => () => void
  scanMemory: (workingDir: string) => Promise<MemoryEntry[]>
  scanAgents: (workingDir: string) => Promise<Array<{ filename: string; content: string; origin: 'user' | 'project' }>>
  readMemoryIndex: (workingDir: string) => Promise<{ content: string; wasTruncated: boolean; reason?: string }>
  writeMemoryFile: (workingDir: string, slug: string, frontmatter: string, content: string) => Promise<void>
  updateMemoryIndex: (workingDir: string, entryLine: string, slug: string) => Promise<void>
  searchMemoryFiles: (workingDir: string, query?: string, type?: string) => Promise<MemoryEntry[]>
  dbCreateSession: (row: SessionRow) => Promise<void>
  dbUpdateSessionTitle: (id: string, title: string, updatedAt: number) => Promise<void>
  dbDeleteSession: (id: string) => Promise<void>
  /** 归档 / 恢复会话（null = 恢复）；只改会话行，不走删除流程 */
  dbSetSessionArchived: (id: string, archivedAt: number | null) => Promise<void>
  dbGetAllSessions: () => Promise<SessionRow[]>
  dbGetRecents: () => Promise<string[]>
  dbGetRevision: () => Promise<number>
  dbSetRecents: (recents: string[]) => Promise<void>
  dbAddMessage: (row: MessageRow) => Promise<void>
  dbUpdateMessage: (id: string, content: string, toolCalls?: string, toolResults?: string, thinkingContent?: string | null, finishReason?: string | null) => Promise<void>
  dbGetMessages: (sessionId: string) => Promise<MessageRow[]>
  /** 对话正文搜索（跨有效会话，按最近活跃遍历）；命中带摘录与高亮起点 */
  dbSearchMessages: (query: string, limit?: number) => Promise<MessageSearchHit[]>
  /** 工作区文件内容搜索：只在 root 内遍历，返回逻辑路径、行号与摘录 */
  searchWorkspaceFiles: (request: { root: string; query: string; limit?: number }) => Promise<WorkspaceFileHit[]>
  dbDeleteMessagesBefore: (sessionId: string, beforeId: string) => Promise<void>
  dbClearMessages: (sessionId: string) => Promise<void>
  /** 原子压缩：单次写入内整体替换该会话的全部消息（compactSession 专用） */
  dbCompactMessages: (sessionId: string, rows: MessageRow[]) => Promise<void>
  /** 截断：删除 fromId 及其之后的全部消息（消息撤回的落库原语） */
  dbDeleteMessagesFrom: (sessionId: string, fromId: string) => Promise<void>
  /** 增量合并消息行指定列（回滚快照三列专用，不碰 content 等既有字段） */
  dbPatchMessage: (id: string, patch: Record<string, unknown>) => Promise<void>
  /**
   * 会话分叉：从锚点消息复制有序前缀到一个新会话，返回新会话 ID。
   * 锚点不存在、工具序列未闭合或历史已变化时整体拒绝，不产生半条会话。
   */
  dbForkSession: (request: {
    sessionId: string
    anchorMessageId: string
    expectedHistoryVersion?: string
  }) => Promise<{ sessionId: string; anchorMessageId: string }>
  /** 变更前快照正文落盘（<userData>/checkpoints/<sessionId>/<ref>） */
  ckptPut: (sessionId: string, ref: string, content: string) => Promise<void>
  /** 读快照正文；不存在返回 null */
  ckptGet: (sessionId: string, ref: string) => Promise<string | null>
  ckptRemove: (sessionId: string, refs: string[]) => Promise<void>
  /** 会话删除时整目录回收 */
  ckptRemoveSession: (sessionId: string) => Promise<void>
  // ── 工作流 journal（v2 后台运行的崩溃恢复面；写通道进远程黑名单，见 webui-server.ts）──
  workflowJournalPut: (entry: unknown) => Promise<void>
  workflowJournalList: () => Promise<unknown[]>
  workflowJournalSweep: () => Promise<void>
  // ── Git（编程模式：分支/审查/图谱；写操作通道全部进远程黑名单，见 webui-server.ts）──
  /** 仓库状态快照（summary + 未暂存/已暂存变更），面板与分支芯片共用 */
  gitGetStatus: (workDir: string, targetId?: string) => Promise<GitStatusResult>
  /** 单文件 diff（unified patch）；source 区分暂存与未暂存来源 */
  gitGetDiff: (workDir: string, path: string, source: GitDiffSource, targetId?: string) => Promise<GitDiffResult>
  /**
   * 「提交所选」的真实 diff 集合（提交说明生成用）。
   * 口径与 gitCommit 逐字对齐：所选路径的「工作区 vs HEAD」，不受暂存区状态影响。
   * 每个路径一条结果；二进制文件只回 availability='binary'，不带正文。
   */
  gitGetCommitDiff: (workDir: string, paths: string[], targetId?: string) => Promise<GitDiffResult[]>
  gitGetBranches: (workDir: string, targetId?: string) => Promise<GitBranchListResult>
  gitSwitchBranch: (workDir: string, branchName: string, targetId?: string) => Promise<GitBranchMutationResult>
  gitCreateBranchAndSwitch: (workDir: string, branchName: string, targetId?: string) => Promise<GitBranchMutationResult>
  /** 提交图谱分页；skip 为已取条数 */
  gitGetCommitGraph: (workDir: string, maxCount: number, skip: number, targetId?: string) => Promise<GitCommitGraphResult>
  /** 暂存指定文件（提交弹窗「提交所选」的前半步） */
  gitStagePaths: (workDir: string, paths: string[], targetId?: string) => Promise<void>
  /** 提交：paths 非空 = 先 add 所选再 `commit -- paths`（排除未选中的已暂存项）；空 = 纯 index 提交 */
  gitCommit: (workDir: string, message: string, paths: string[], targetId?: string) => Promise<GitCommitResult>
  /** push；无 upstream 时自动 --set-upstream 到首个远程 */
  gitPush: (workDir: string, targetId?: string) => Promise<GitPushResult>
  /** 提交身份（commit 前校验 user.name/email 是否已配置） */
  gitGetIdentity: (workDir: string, targetId?: string) => Promise<GitIdentity>
  // ── 每任务独立 Git worktree（创建/移除都在本机目录上跑 git，全部进远程黑名单）──
  gitWorktreePreview: (request: GitWorktreePreviewRequest) => Promise<GitWorktreePreviewResult>
  gitWorktreeCreate: (request: GitWorktreeCreateRequest) => Promise<GitWorktreeCreateResult>
  gitWorktreeGet: (sessionId: string) => Promise<GitWorktreeRecordResult>
  gitWorktreeCheckRemoval: (request: GitWorktreeRemovalCheckRequest) => Promise<GitWorktreeRemovalCheckResult>
  gitWorktreeRemove: (request: GitWorktreeRemoveRequest) => Promise<GitWorktreeRemoveResult>
  initClerkbox: (projectDir: string) => Promise<void>
  writeSkillMd: (projectDir: string, slug: string, content: string) => Promise<void>
  writeSkillDir: (projectDir: string, slug: string, files: Array<{ path: string; content: string }>) => Promise<void>
  removeSkillDir: (projectDir: string, slug: string) => Promise<void>
  skillsSearch: (query: string, page?: number, limit?: number) => Promise<string>
  fetchSkillMd: (githubUrl: string) => Promise<string>
  fetchSkillFromRepo: (githubUrl: string) => Promise<string>
  scanSkillDirs: (workingDir: string) => Promise<string>
  platform: string
  homeDir: string
  // WebUI 控制
  startWebUI: (lanAccess?: boolean, fileAccess?: boolean) => Promise<{ port: number; token: string; url: string } | { error: string }>
  stopWebUI: () => Promise<{ ok: boolean }>
  getWebUIStatus: () => Promise<{ running: boolean; url?: string }>
  remoteGetStatus: () => Promise<RemoteAccessStatus>
  remotePrepare: () => Promise<{ ok: true }>
  remoteEnable: (options: RemoteEnableOptions) => Promise<RemoteAccessStatus>
  remoteDisable: () => Promise<RemoteAccessStatus>
  remoteCreateInvite: () => Promise<RemoteAccessStatus>
  remoteApprovePair: (peerId: string, approved: boolean) => Promise<RemoteAccessStatus>
  remoteRevokeDevice: (deviceId: string) => Promise<RemoteAccessStatus>
  onRemoteStatus: (callback: (status: RemoteAccessStatus) => void) => () => void
  getLanAddresses: () => Promise<string[]>
  // IM 机器人（微信 / 飞书遥控）：整组桌面专属，WebUI 远程模式一律不可达（见 webui-server 黑名单）。
  // 凭据明文永不出主进程：列表只带 hasCredential 这类布尔与脱敏后的运行状态。
  botsList: () => Promise<BotListItem[]>
  botsUpsert: (bot: NewBot) => Promise<BotsIpcResult<BotConfig>>
  botsRemove: (id: string) => Promise<BotsIpcResult>
  botsSetEnabled: (id: string, enabled: boolean) => Promise<BotsIpcResult>
  botsRuntimeStatus: () => Promise<RuntimeStatus[]>
  /** 写入飞书应用凭据（微信不接受手填，只能扫码；主进程按渠道拒绝） */
  botsSetCredential: (botId: string, credential: BotCredentialInput) => Promise<BotsIpcResult>
  /** 清空该 bot 的聊天状态与绑定关系，保留配置与凭据 */
  botsResetBot: (botId: string) => Promise<BotsIpcResult>
  botsGenerateBindCode: (id: string) => Promise<BindCodeResult>
  botsUnbindActor: (actorKey: string) => Promise<BotsIpcResult>
  botsResetActor: (actorKey: string) => Promise<BotsIpcResult>
  botsWeixinQrStart: (botId: string) => Promise<{ ok: true; session: WeixinQrSession } | { ok: false; error: string }>
  botsWeixinQrPoll: (sessionId: string) => Promise<WeixinQrSession | null>
  botsWeixinQrStop: (sessionId: string) => Promise<void>
  /** 配置（机器人列表 / 绑定关系）变化；返回退订函数 */
  onBotsChanged: (callback: () => void) => () => void
  /** 运行状态全量快照；返回退订函数 */
  onBotsStatus: (callback: (statuses: RuntimeStatus[]) => void) => () => void
  /** 微信扫码登录状态机；返回退订函数 */
  onBotsWeixinQr: (callback: (event: WeixinQrEvent) => void) => () => void
  // 共享 KV 存储（Electron 与 WebUI 双模式同步持久化）
  kvGet: (key: string) => Promise<string | null>
  kvPatch: (patch: { name: string; base: string | null; value: string | null }) => Promise<{ value: string | null }>
  onRemoteWorkbenchCommand: (callback: (command: { id: string; action: 'scheduled.run'; taskId: string }) => void) => () => void
  remoteWorkbenchReply: (id: string, result: { runId?: string | null; error?: string }) => void
  kvSet: (key: string, value: string) => Promise<void>
  kvRemove: (key: string) => Promise<void>
  /** 定时任务：保持系统唤醒（true=阻止系统休眠；false=恢复默认） */
  setKeepAwake: (enable: boolean) => Promise<void>
  // MCP 服务器（Model Context Protocol）
  /** 全量同步服务器配置（主进程按需建立/断开连接），返回最新状态 */
  mcpSync: (servers: McpServerConfig[]) => Promise<McpServerStatus[]>
  /** 查询所有服务器当前状态 */
  mcpStatus: () => Promise<McpServerStatus[]>
  /** 测试一条配置（临时连接，完成后断开，不落入常驻连接池） */
  mcpTest: (server: McpServerConfig) => Promise<{ ok: true; toolCount: number; tools: Array<{ name: string; description: string }> } | { error: string }>
  /** 拉取所有已连接服务器提供的聚合工具清单（对话用） */
  mcpTools: () => Promise<McpToolInfo[]>
  /** 按 mcp__服务器__工具 全名调用工具 */
  mcpCallTool: (toolName: string, args: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>
  /** 订阅服务器状态变化；返回退订函数 */
  onMcpStatus: (callback: (statuses: McpServerStatus[]) => void) => () => void
  /** 拉取 MCP 插件市场服务器列表（mcp-cn.com 全量） */
  mcpSearch: () => Promise<{ servers: McpMarketServer[] } | { error: string }>
  // ── VIBE 氛围模式（玻璃特效 / 壁纸 / 系统媒体） ──
  /** 设置玻璃程度（0-100）。返回实际生效轨道：acrylic=系统亚克力 / transparent=全透明 / fallback=壁纸快照降级 */
  vibeGlassSet: (level: number) => Promise<{ track: VibeGlassTrack }>
  /** 关闭玻璃特效，恢复普通透明窗口 */
  vibeGlassClear: () => Promise<void>
  /** 读取当前桌面壁纸，返回 data URL（玻璃模式降级轨与 WebUI 模式使用） */
  vibeGetWallpaper: () => Promise<string | null>
  /** 获取系统正在播放的媒体状态（顺带确保主进程轮询助手已启动） */
  vibeMediaGetState: () => Promise<SystemMediaState | null>
  /** 发送媒体控制命令（播放/暂停/切歌/进度/音量） */
  vibeMediaCommand: (cmd: VibeMediaCommand) => Promise<boolean>
  /** 停止系统媒体轮询（离开系统音频模式时调用，主进程延迟回收） */
  vibeMediaStop: () => Promise<void>
  /** 订阅系统媒体状态变化（仅 Electron 模式有效，WebUI 需轮询）；返回退订函数 */
  onVibeMediaState: (callback: (state: SystemMediaState) => void) => () => void
  // 热土账号系统（登录 / 登出 / 数据段云同步）
  workspaceIsLocalSession: (sessionId: string) => Promise<boolean>
  accountLogin: () => Promise<{ ok: true; status: AccountStatus } | { error: string }>
  accountLogout: () => Promise<void>
  accountGetStatus: () => Promise<AccountStatus>
  accountSyncUpload: (kinds: AccountSyncKind[]) => Promise<{ results: AccountSyncResultItem[] }>
  accountSyncDownload: (kinds: AccountSyncKind[], force: boolean) => Promise<AccountSyncDownloadResult>
  /** 设置/修改同步加密密码（仅存本地 safeStorage；用于 models/mcp 段端到端加密） */
  accountSyncSetPassphrase: (passphrase: string) => Promise<{ ok: true } | { error: string }>
  /** 查询同步加密密码是否已设置 */
  accountSyncGetPassphraseStatus: () => Promise<SyncPassphraseStatus>
  agentMemoryStatus: () => Promise<AgentMemoryStatus>
  agentMemoryMigrate: (workingDir: string) => Promise<AgentMemoryMigrationResult>
  agentMemoryCapture: (input: AgentMemoryCaptureInput) => Promise<{ ok: boolean; error?: string }>
  agentMemorySearch: (query: string, workingDir?: string, sessionId?: string) => Promise<AgentMemorySearchResult[]>
  agentMemoryContext: (workingDir?: string) => Promise<AgentMemoryContext>
  agentMemorySave: (scope: 'user' | 'project', slug: string, content: string, workingDir?: string) => Promise<{ ok: boolean; error?: string }>
  // ── 工作区目标（任务在哪里运行；与设备配对无关，仅桌面主窗口可用） ──
  /** 列出已登记的目标及其链接状态 / 能力（含明确不支持的清单） */
  workspaceListTargets: () => Promise<WorkspaceTargetInfo[]>
  /** 列出本机已安装的 WSL 发行版（供用户选择；不触碰发行版内部） */
  workspaceListWslDistros: () => Promise<string[]>
  /** 读取 SSH 主机当前呈现的公钥指纹，供用户显式授权并钉住 */
  workspaceProbeHostKey: (target: WorkspaceTarget) => Promise<{ ok: true; fingerprint: string } | { ok: false; code: string }>
  /** 显式授权一个目标（SSH 目标必须已钉住主机指纹） */
  workspaceAuthorizeTarget: (target: WorkspaceTarget) => Promise<WorkspaceTargetInfo>
  workspaceRevokeTarget: (targetId: string) => Promise<void>
  /** 把会话绑定到某个目标（null = 本机） */
  workspaceSetSessionTarget: (sessionId: string, targetId: string | null) => Promise<void>
  // ── 内置终端（node-pty 真 TTY，仅桌面端） ──
  ptyCreate: (info: PtyCreateInfo) => Promise<{ ok: boolean }>
  ptyInput: (id: string, data: string) => void
  ptyResize: (id: string, cols: number, rows: number) => void
  ptyKill: (id: string) => Promise<void>
  /** 订阅终端输出流；返回退订函数 */
  onPtyData: (callback: (id: string, data: string) => void) => () => void
  /** 订阅终端退出事件；返回退订函数 */
  onPtyExit: (callback: (id: string, exitCode: number) => void) => () => void
  // ── 自动更新（版本号标签） ──
  /** 触发一次检测并返回当前状态（checking 锁住时直接返回快照） */
  updateCheck: () => Promise<UpdaterState>
  /** 重启安装（win/linux）；mac 由渲染端直接 openExternal 跳转 Release 页 */
  updateInstall: () => Promise<{ started: boolean }>
  /** agent 活跃心跳上报（streaming 变化时 + 定时） */
  updateAgentActivity: (active: boolean) => void
  /** 订阅更新状态推送；返回退订函数 */
  onUpdateState: (callback: (state: UpdaterState) => void) => () => void
  // ── 日志与诊断 ──
  /** 渲染进程日志转发到主进程落盘（fire-and-forget，不等回执） */
  logWrite: (level: 'debug' | 'info' | 'warn' | 'error', scope: string, message: string) => void
  /** 导出诊断日志（系统信息 + 近期日志尾部）到用户选择的位置；仅桌面端 */
  diagExport: () => Promise<{ ok: true; path: string } | { canceled: true } | { error: string }>
  // ── 文档工具（docx / xlsx / pdf 技能依赖的外部二进制；整组仅桌面端）──
  /** 列出工具：平台、版本、状态（官方管理版本 / 系统已装 / 无受支持构建 / 已禁用） */
  documentToolsList: () => Promise<DocumentToolInfo[]>
  /** 用户主动下载或更新到本平台最新官方构建（校验、暂存解包、原子切换） */
  documentToolsDownload: (toolId: string) => Promise<DocumentToolActionResult>
  /** 切换到某个已安装版本（只翻指针，不下载） */
  documentToolsActivate: (toolId: string, version: string) => Promise<DocumentToolActionResult>
  /** 回滚到上一个已安装版本 */
  documentToolsRollback: (toolId: string) => Promise<DocumentToolActionResult>
  /** 禁用 / 启用：禁用后解析路径一律不给，技能脚本必须拒绝使用 */
  documentToolsSetDisabled: (toolId: string, disabled: boolean) => Promise<DocumentToolActionResult>
  /** 分享：创建不可变选集（仅本机所有者）；原始令牌只在这里返回一次 */
  shareCreate: (payload: ShareCreatePayload) => Promise<ShareCreateResult>
  /** 分享：列出本机创建的分享（仅本机所有者） */
  shareList: () => Promise<ShareSummary[]>
  /** 分享：撤销（仅本机所有者）；撤销同时关闭正文与附件访问 */
  shareRevoke: (shareId: string) => Promise<void>
  /** 分享：凭令牌读取快照（每次都校验有效期与撤销状态） */
  shareRead: (token: string) => Promise<ShareSnapshot>
  /** 分享：凭令牌读取附件（同样每次校验有效期与撤销状态） */
  shareReadAttachment: (token: string, attachmentId: string) => Promise<ShareAttachmentReadResult>
  /** 分享：import 模式下经收件人确认后创建新会话；失败不留半个会话 */
  shareImport: (payload: ShareImportPayload) => Promise<ShareImportResult>
}

/** 模型 API 连接配置（主进程代理入参） */
export interface ApiConnConfig {
  /** Select the correct host-owned credential when a paired browser uses a saved provider. */
  providerId?: string
  baseUrl: string
  apiKey: string
  apiCompat: ApiCompat
}

/** 在线拉取到的一个模型 */
export interface FetchedModel {
  id: string
  label?: string
}

/** 流式分片事件负载 */
export interface ApiChunkPayload {
  requestId: string
  chunk?: string
  done?: boolean
  error?: string
}

/** pluginReadBundle 的返回：失败带错误码，不抛异常给渲染层 */
export type PluginBundleReadResult =
  | { ok: true; root: string; manifestRaw: string; files: Array<{ path: string; content: string }> }
  | { ok: false; error: { code: string; message: string } }

/** parseSkillFile IPC 返回类型 */
export interface ParseSkillFileResult {
  success: boolean
  name?: string
  description?: string
  icon?: string
  category?: string
  skillMdContent?: string
  /** 技能包含的所有文件（含 SKILL.md 与子目录文件）；path 相对解压根目录 */
  files?: Array<{ path: string; content: string }>
  error?: string
}

declare global {
  interface Window {
    clerkbox: ClerkBoxAPI
  }
}
