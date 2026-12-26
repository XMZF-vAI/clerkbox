import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { RemoteAccessStatus, RemoteEnableOptions } from '../src/remote/protocol'
import type { KnowledgeAPI } from '../src/types/knowledge'
import type { CommandTaskCall, CommandTaskRequest, CommandTaskSnapshot, CommandTaskStartResult } from '../src/types/command-task'
import type { SessionHookAuditRecord, SessionHookDefinition } from '../src/types/session-hooks'
import type {
  AccountStatus,
  AccountSyncDownloadResult,
  AccountSyncKind,
  AccountSyncResultItem,
  AgentMemoryCaptureInput,
  AgentMemoryContext,
  AgentMemoryMigrationResult,
  AgentMemorySearchResult,
  AgentMemoryStatus,
  ApiChunkPayload,
  ApiConnConfig,
  FetchedModel,
  GitBranchListResult,
  GitBranchMutationResult,
  GitCommitGraphResult,
  GitCommitResult,
  GitDiffResult,
  GitDiffSource,
  GitIdentity,
  GitPushResult,
  GitStatusResult,
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult,
  GitWorktreePreviewRequest,
  GitWorktreePreviewResult,
  GitWorktreeRecordResult,
  GitWorktreeRemovalCheckRequest,
  GitWorktreeRemovalCheckResult,
  GitWorktreeRemoveRequest,
  GitWorktreeRemoveResult,
  GlobalShortcutRegistrationResult,
  MessageRow,
  MessageSearchHit,
  PluginBundleReadResult,
  WorkspaceFileHit,
  SessionRow,
  SyncPassphraseStatus,
  SystemMediaState,
  TrayConfig,
  TrayLabels,
  UpdaterState,
  VoiceRecognitionLanguage,
  VibeGlassTrack,
  VibeMediaCommand,
  WebSearchResult,
} from '../src/types/ipc'
import type { MemoryEntry } from '../src/types/agent'
import type { JouleLoginResult, JouleStateSnapshot } from '../src/types/joule'
import type { McpServerConfig, McpServerStatus, McpToolInfo, McpMarketServer } from '../src/types/ipc'
import type { DocumentToolActionResult, DocumentToolInfo } from '../src/types/document-tools'
import type { WorkspaceTarget, WorkspaceTargetInfo } from '../src/types/workspace-target'
import type { ProjectPurgeDataInput, ProjectSaveInput } from '../src/types/project'
// IM 机器人的跨进程类型：纯 type import，编译后即被擦除，不给沙箱化 preload 引入任何运行时依赖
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
} from './im-bots/types'

contextBridge.exposeInMainWorld('clerkbox', {
  projectList: () => ipcRenderer.invoke('projectList'),
  projectListSummaries: () => ipcRenderer.invoke('projectListSummaries'),
  projectSave: (input: ProjectSaveInput) => ipcRenderer.invoke('projectSave', input),
  projectDelete: (id: string) => ipcRenderer.invoke('projectDelete', id),
  projectRestore: (id: string) => ipcRenderer.invoke('projectRestore', id),
  projectReorder: (orderedIds: string[]) => ipcRenderer.invoke('projectReorder', orderedIds),
  projectMoveSession: (sessionId: string, projectId: string | null) => ipcRenderer.invoke('projectMoveSession', sessionId, projectId),
  projectPurgeData: (input: ProjectPurgeDataInput) => ipcRenderer.invoke('projectPurgeData', input),
  // File system
  selectFolder: (): Promise<string | null> => ipcRenderer.invoke('selectFolder'),
  selectImageFile: (): Promise<string | null> => ipcRenderer.invoke('selectImageFile'),
  selectChatFiles: (): Promise<string[] | null> => ipcRenderer.invoke('selectChatFiles'),
  readImageFileBase64: (filePath: string): Promise<string> => ipcRenderer.invoke('readImageFileBase64', filePath),
  readFileBase64: (filePath: string): Promise<{ data: string; mimeType: string; size: number }> =>
    ipcRenderer.invoke('readFileBase64', filePath),
  knowledge: {
    listBases: () => ipcRenderer.invoke('knowledge:list-bases'),
    createBase: (name) => ipcRenderer.invoke('knowledge:create-base', name),
    listDocuments: (baseId) => ipcRenderer.invoke('knowledge:list-documents', baseId),
    importDocuments: (baseId) => ipcRenderer.invoke('knowledge:import-documents', baseId),
    onImportProgress: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof callback>[0]) => callback(progress)
      ipcRenderer.on('knowledge:import-progress', listener)
      return () => ipcRenderer.removeListener('knowledge:import-progress', listener)
    },
    removeDocument: (baseId, documentId) => ipcRenderer.invoke('knowledge:remove-document', baseId, documentId),
    preview: (documentId) => ipcRenderer.invoke('knowledge:preview', documentId),
    search: (baseIds, query) => ipcRenderer.invoke('knowledge:search', baseIds, query),
  } satisfies KnowledgeAPI,
  selectAudioFile: (): Promise<string | null> => ipcRenderer.invoke('selectAudioFile'),
  selectMusicFolder: (): Promise<string | null> => ipcRenderer.invoke('selectMusicFolder'),
  selectSkillFile: (): Promise<string | null> => ipcRenderer.invoke('selectSkillFile'),
  parseSkillFile: (filePath: string): Promise<{ success: boolean; name?: string; description?: string; icon?: string; category?: string; skillMdContent?: string; files?: Array<{ path: string; content: string }>; error?: string }> =>
    ipcRenderer.invoke('parseSkillFile', filePath),
  pluginReadBundle: (dir: string): Promise<PluginBundleReadResult> =>
    ipcRenderer.invoke('pluginReadBundle', dir),
  fileExists: (path: string): Promise<boolean> => ipcRenderer.invoke('fileExists', path),
  /** Electron 42 起 File.path 已移除，取 File 真实磁盘路径须用 webUtils.getPathForFile */
  getPathForFile: (file: File): string => {
    try { return webUtils.getPathForFile(file) } catch { return '' }
  },
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('openExternal', url),
  confirmDialog: (title: string, message: string): Promise<boolean> =>
    ipcRenderer.invoke('confirmDialog', title, message),
  /** 多选项确认框，返回被按下按钮的下标（-1 = 无效 / 已关闭） */
  confirmDialogWithOptions: (payload: { title: string; message: string; buttons: string[]; defaultIndex: number }): Promise<number> =>
    ipcRenderer.invoke('confirmDialogWithOptions', payload),
  readFile: (path: string): Promise<string> => ipcRenderer.invoke('readFile', path),
  writeFile: (path: string, content: string): Promise<void> =>
    ipcRenderer.invoke('writeFile', path, content),
  deleteFile: (path: string): Promise<void> =>
    ipcRenderer.invoke('deleteFile', path),
  listDir: (path: string): Promise<{ name: string; isDirectory: boolean; isFile: boolean }[]> =>
    ipcRenderer.invoke('listDir', path),

  // Window
  windowAction: (action: 'minimize' | 'maximize' | 'close'): void =>
    ipcRenderer.send('windowAction', action),
  isWindowMaximized: ipcRenderer.sendSync('isWindowMaximized') as boolean,
  onWindowStateChange: (callback: (isMaximized: boolean) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, isMaximized: boolean) => callback(isMaximized)
    ipcRenderer.on('windowStateChanged', listener)
    return () => ipcRenderer.removeListener('windowStateChanged', listener)
  },

  // 系统托盘（桌面端专属）：文案与配置由渲染层下发，托盘点选对话反向推送
  onTrayOpenSession: (callback: (sessionId: string) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, sessionId: string) => callback(sessionId)
    ipcRenderer.on('tray:open-session', listener)
    return () => ipcRenderer.removeListener('tray:open-session', listener)
  },
  setTrayLabels: (labels: TrayLabels): void => { ipcRenderer.send('tray:labels', labels) },
  setTrayConfig: (config: TrayConfig): void => { ipcRenderer.send('tray:config', config) },
  notifyTrayReady: (): void => { ipcRenderer.send('tray:renderer-ready') },

  // Updater（版本号标签自动更新）
  updateCheck: (): Promise<UpdaterState> => ipcRenderer.invoke('update:check'),
  updateInstall: (): Promise<{ started: boolean }> => ipcRenderer.invoke('update:install'),
  /** agent 活跃心跳上报（streaming 变化时 + 定时） */
  updateAgentActivity: (active: boolean): void => ipcRenderer.send('update:agent-activity', active),
  onUpdateState: (callback: (state: UpdaterState) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, state: UpdaterState) => callback(state)
    ipcRenderer.on('update:state', listener)
    return () => ipcRenderer.removeListener('update:state', listener)
  },

  onBrowserNewTab: (callback: (url: string) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, url: string) => callback(url)
    ipcRenderer.on('browser:new-tab', listener)
    return () => ipcRenderer.removeListener('browser:new-tab', listener)
  },

  // ── Agent 动作通道（Browser Use / Computer Use）──
  // invoke 侧：入参原样透传，形状由主进程 handler 的白名单校验收口（不是靠这里）
  agentBrowserCommand: (command: unknown): Promise<unknown> =>
    ipcRenderer.invoke('agentBrowser:command', command),
  agentBrowserReady: (): Promise<boolean> => ipcRenderer.invoke('agentBrowser:ready'),
  /** 内置浏览器设备预览与导出（setViewport / capturePng / exportPdf）；仅桌面主窗口可用 */
  browserViewportAction: (request: unknown): Promise<unknown> => ipcRenderer.invoke('browserViewport:action', request),
  /** 请渲染层打开 Agent 浏览器标签（只在 AI 真的发出浏览器命令时由工具层发起）。
   *  sessionId 是**正在执行任务的那个会话** —— 用户可能正看着另一个对话，
   *  渲染层据此只开在目标分片，不夺取当前视图。 */
  agentBrowserEnsurePanel: (sessionId?: string): Promise<boolean> => ipcRenderer.invoke('agentBrowser:ensurePanel', sessionId),
  onAgentBrowserEnsurePanel: (callback: (sessionId: string | null) => void): (() => void) => {
    const listener = (_e: unknown, sessionId: string | null) => callback(sessionId)
    ipcRenderer.on('agentBrowser:ensurePanel', listener)
    return () => ipcRenderer.removeListener('agentBrowser:ensurePanel', listener)
  },
  computerUseCommand: (action: unknown, sessionLabel?: string): Promise<unknown> =>
    ipcRenderer.invoke('computerUse:command', action, sessionLabel ?? null),
  /** 一次运行结束：让「正在操控你的电脑」浮块退场（浮块在整段操控期内常驻，不逐动作熄） */
  endComputerUseControl: (): Promise<boolean> => ipcRenderer.invoke('computerUse:endControl'),
  /** 用户按 Esc 叫停了电脑操控。渲染层据此中止当前运行并让 agent 知道原因 */
  onComputerUseUserStopped: (callback: () => void): (() => void) => {
    const listener = () => callback()
    ipcRenderer.on('computerUse:userStopped', listener)
    return () => ipcRenderer.removeListener('computerUse:userStopped', listener)
  },
  /** Agent 浏览器刚发生了一次操作：渲染层据此点亮标签的呼吸图标（5s 滑动窗口由渲染层管） */
  onAgentBrowserOperation: (callback: (event: { tabId: string; generation: number }) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: { tabId: string; generation: number }) => callback(event)
    ipcRenderer.on('agentBrowser:operation', listener)
    return () => ipcRenderer.removeListener('agentBrowser:operation', listener)
  },
  onComputerUseOperation: (callback: (event: { phase: 'scheduled' | 'active' | 'idle' }) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: { phase: 'scheduled' | 'active' | 'idle' }) => callback(event)
    ipcRenderer.on('computerUse:operation', listener)
    return () => ipcRenderer.removeListener('computerUse:operation', listener)
  },

  // Shell
  executeCommand: (
    command: string,
    cwd?: string,
    sessionId?: string,
    timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut?: boolean }> =>
    ipcRenderer.invoke('executeCommand', command, cwd, sessionId, timeoutMs),
  executeCommandWithShell: (
    command: string,
    cwd: string | undefined,
    shellType: string,
    sessionId?: string,
    timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut?: boolean }> =>
    ipcRenderer.invoke('executeCommandWithShell', command, cwd, shellType, sessionId, timeoutMs),
  cancelSessionCommands: (sessionId: string): Promise<{ killed: number }> =>
    ipcRenderer.invoke('cancelSessionCommands', sessionId),
  startCommandTask: (request: CommandTaskRequest): Promise<CommandTaskStartResult> =>
    ipcRenderer.invoke('startCommandTask', request),
  cancelCommandTaskCall: (call: CommandTaskCall): Promise<boolean> =>
    ipcRenderer.invoke('cancelCommandTaskCall', call),
  waitForCommandTask: (sessionId: string, taskId: string): Promise<CommandTaskSnapshot | undefined> =>
    ipcRenderer.invoke('waitForCommandTask', sessionId, taskId),
  listCommandTasks: (sessionId: string): Promise<CommandTaskSnapshot[]> =>
    ipcRenderer.invoke('listCommandTasks', sessionId),
  stopCommandTask: (sessionId: string, taskId: string): Promise<boolean> =>
    ipcRenderer.invoke('stopCommandTask', sessionId, taskId),
  onCommandTaskChanged: (callback: (task: CommandTaskSnapshot) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, task: CommandTaskSnapshot) => callback(task)
    ipcRenderer.on('command-task:changed', listener)
    return () => { ipcRenderer.removeListener('command-task:changed', listener) }
  },
  syncDesktopSessionHooks: (snapshot: { hooks: SessionHookDefinition[]; trustedDirectories: string[] }): Promise<void> =>
    ipcRenderer.invoke('session-hooks:sync', snapshot),
  listDesktopSessionHookAudit: (): Promise<SessionHookAuditRecord[]> =>
    ipcRenderer.invoke('session-hooks:list-audit'),
  onDesktopSessionHookAudit: (callback: (record: SessionHookAuditRecord) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, record: SessionHookAuditRecord) => callback(record)
    ipcRenderer.on('session-hooks:audit', listener)
    return () => { ipcRenderer.removeListener('session-hooks:audit', listener) }
  },

  // 系统全局快捷键（scope: 'global'）：注册由主进程 globalShortcut 完成，按下后回调命令 id
  registerGlobalShortcuts: (bindings: Array<{ id: string; accelerator: string }>): Promise<GlobalShortcutRegistrationResult> =>
    ipcRenderer.invoke('shortcuts:register-global', bindings),
  onGlobalShortcut: (callback: (commandId: string) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, commandId: string) => callback(commandId)
    ipcRenderer.on('shortcut:triggered', listener)
    return () => { ipcRenderer.removeListener('shortcut:triggered', listener) }
  },

  // Web
  webSearch: (query: string, count?: number): Promise<WebSearchResult[] | { error: string }> =>
    ipcRenderer.invoke('webSearch', query, count),
  webFetch: (url: string, maxLength?: number): Promise<{ content: string; url: string } | { error: string }> =>
    ipcRenderer.invoke('webFetch', url, maxLength),

  // 模型 API 代理（主进程 fetch，绕开渲染进程同源策略）
  apiFetchModels: (cfg: ApiConnConfig): Promise<{ models: FetchedModel[] } | { error: string }> =>
    ipcRenderer.invoke('apiFetchModels', cfg),
  apiTestConnection: (cfg: ApiConnConfig): Promise<{ ok: true; latencyMs: number } | { error: string }> =>
    ipcRenderer.invoke('apiTestConnection', cfg),
  apiTestVision: (cfg: ApiConnConfig, modelId: string): Promise<{ ok: true; supported: boolean | null; reply?: string } | { ok: false; status?: number; error: string }> =>
    ipcRenderer.invoke('apiTestVision', cfg, modelId),
  apiChatStream: (cfg: ApiConnConfig, body: unknown): Promise<{ requestId: string }> =>
    ipcRenderer.invoke('apiChatStream', cfg, body),
  apiAbort: (requestId: string): Promise<void> => ipcRenderer.invoke('apiAbort', requestId),
  /** 订阅流式分片；返回退订函数 */
  onApiChunk: (
    callback: (payload: ApiChunkPayload) => void
  ): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: ApiChunkPayload) => callback(payload)
    ipcRenderer.on('apiChunk', listener)
    return () => ipcRenderer.removeListener('apiChunk', listener)
  },

  // ── Agent 宿主通道（批次 B · P3）：指令下发 / 事件订阅 / 重连快照 ──
  agentCommand: (cmd: unknown): Promise<{ ok: boolean; error?: string; plan?: unknown; outcome?: unknown }> =>
    ipcRenderer.invoke('agent:command', cmd),
  agentHostMode: (): Promise<'main' | 'renderer'> => ipcRenderer.invoke('agent:host-mode'),
  agentSnapshot: (sessionId: string | undefined, sinceSeq: number): Promise<unknown> =>
    ipcRenderer.invoke('agent:snapshot', sessionId, sinceSeq),
  /**
   * 渲染层 → 主进程的设置快照推送：IM bot 的模型配置来源（renderer 宿主模式下
   * 本地 run 不经过主进程）。主进程只认本地窗口（event===null 拒收），远程不可达
   * （webui 黑名单 + handler 双保险）。失败静默：推送失败只影响 bot，不影响本地对话。
   */
  pushAgentSettings: (settings: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('agent:push-settings', settings),
  /** 会话被删除时通知宿主回收运行态（环、消息镜像、含 apiKey 的设置快照） */
  agentDropSession: (sessionId: string): void => ipcRenderer.send('agent:drop-session', sessionId),
  /** 订阅宿主事件流；返回退订函数。payload 带单调 seq，缺口即需重连补发 */
  onAgentEvent: (
    callback: (payload: { seq: number; event: unknown }) => void
  ): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: { seq: number; event: unknown }) => callback(payload)
    ipcRenderer.on('agent:event', listener)
    return () => ipcRenderer.removeListener('agent:event', listener)
  },

  // Credentials are encrypted by Electron's OS-backed safeStorage in the main process.
  loadApiKeys: (): Promise<Record<string, string>> => ipcRenderer.invoke('loadApiKeys'),
  saveApiKey: (id: string, apiKey: string): Promise<void> => ipcRenderer.invoke('saveApiKey', id, apiKey),
  removeApiKey: (id: string): Promise<void> => ipcRenderer.invoke('removeApiKey', id),
  voiceRecognitionStatus: (): Promise<boolean> => ipcRenderer.invoke('voiceRecognitionStatus'),
  recognizeVoice: (audio: Uint8Array, language: VoiceRecognitionLanguage): Promise<{ text: string }> =>
    ipcRenderer.invoke('recognizeVoice', audio, language),

  // Joule 账号（设备码授权）。Key 只在登录完成时随结果返回一次，主进程另存 safeStorage。
  jouleStartLogin: (): Promise<JouleLoginResult> => ipcRenderer.invoke('jouleStartLogin'),
  jouleCancelLogin: (): Promise<void> => ipcRenderer.invoke('jouleCancelLogin'),
  jouleLogout: (): Promise<void> => ipcRenderer.invoke('jouleLogout'),
  jouleGetState: (): Promise<JouleStateSnapshot> => ipcRenderer.invoke('jouleGetState'),
  jouleRefresh: (): Promise<JouleStateSnapshot> => ipcRenderer.invoke('jouleRefresh'),
  jouleOpenDashboard: (section?: string): Promise<void> => ipcRenderer.invoke('jouleOpenDashboard', section),
  onJouleState: (callback: (snapshot: JouleStateSnapshot) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, snapshot: JouleStateSnapshot) => callback(snapshot)
    ipcRenderer.on('joule:state', listener)
    return () => ipcRenderer.removeListener('joule:state', listener)
  },

  // MCP servers
  mcpSync: (servers: McpServerConfig[]): Promise<McpServerStatus[]> =>
    ipcRenderer.invoke('mcpSync', servers),
  mcpStatus: (): Promise<McpServerStatus[]> => ipcRenderer.invoke('mcpStatus'),
  mcpTest: (server: McpServerConfig): Promise<{ ok: true; toolCount: number; tools: Array<{ name: string; description: string }> } | { error: string }> =>
    ipcRenderer.invoke('mcpTest', server),
  mcpTools: (): Promise<McpToolInfo[]> => ipcRenderer.invoke('mcpTools'),
  mcpCallTool: (toolName: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }> =>
    ipcRenderer.invoke('mcpCallTool', toolName, args),
  onMcpStatus: (callback: (statuses: McpServerStatus[]) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, statuses: McpServerStatus[]) => callback(statuses)
    ipcRenderer.on('mcp:statusChanged', listener)
    return () => ipcRenderer.removeListener('mcp:statusChanged', listener)
  },
  mcpSearch: (): Promise<{ servers: McpMarketServer[] } | { error: string }> =>
    ipcRenderer.invoke('mcpSearch'),

  // Memory system
  scanMemory: (workingDir: string): Promise<MemoryEntry[]> =>
    ipcRenderer.invoke('scanMemory', workingDir),
  scanAgents: (workingDir: string) => ipcRenderer.invoke('scanAgents', workingDir),
  readMemoryIndex: (workingDir: string): Promise<{ content: string; wasTruncated: boolean; reason?: string }> =>
    ipcRenderer.invoke('readMemoryIndex', workingDir),
  writeMemoryFile: (workingDir: string, slug: string, frontmatter: string, content: string): Promise<void> =>
    ipcRenderer.invoke('writeMemoryFile', workingDir, slug, frontmatter, content),
  updateMemoryIndex: (workingDir: string, entryLine: string, slug: string): Promise<void> =>
    ipcRenderer.invoke('updateMemoryIndex', workingDir, entryLine, slug),
  searchMemoryFiles: (workingDir: string, query?: string, type?: string): Promise<MemoryEntry[]> =>
    ipcRenderer.invoke('searchMemoryFiles', workingDir, query, type),

  // Database
  dbCreateSession: (row: SessionRow): Promise<void> => ipcRenderer.invoke('dbCreateSession', row),
  dbUpdateSessionTitle: (id: string, title: string, updatedAt: number): Promise<void> =>
    ipcRenderer.invoke('dbUpdateSessionTitle', id, title, updatedAt),
  dbDeleteSession: (id: string): Promise<void> => ipcRenderer.invoke('dbDeleteSession', id),
  dbSetSessionArchived: (id: string, archivedAt: number | null): Promise<void> =>
    ipcRenderer.invoke('dbSetSessionArchived', id, archivedAt),
  dbGetAllSessions: (): Promise<SessionRow[]> => ipcRenderer.invoke('dbGetAllSessions'),
  dbGetRecents: (): Promise<string[]> => ipcRenderer.invoke('dbGetRecents'),
  dbGetRevision: (): Promise<number> => ipcRenderer.invoke('dbGetRevision'),
  dbSetRecents: (recents: string[]): Promise<void> => ipcRenderer.invoke('dbSetRecents', recents),
  dbAddMessage: (row: MessageRow): Promise<void> => ipcRenderer.invoke('dbAddMessage', row),
  dbUpdateMessage: (
    id: string,
    content: string,
    toolCalls?: string,
    toolResults?: string,
    thinkingContent?: string | null,
    finishReason?: string | null
  ): Promise<void> =>
    ipcRenderer.invoke('dbUpdateMessage', id, content, toolCalls, toolResults, thinkingContent, finishReason),
  dbGetMessages: (sessionId: string): Promise<MessageRow[]> =>
    ipcRenderer.invoke('dbGetMessages', sessionId),
  dbSearchMessages: (query: string, limit?: number): Promise<MessageSearchHit[]> =>
    ipcRenderer.invoke('dbSearchMessages', query, limit),
  searchWorkspaceFiles: (request: { root: string; query: string; limit?: number }): Promise<WorkspaceFileHit[]> =>
    ipcRenderer.invoke('searchWorkspaceFiles', request),
  dbDeleteMessagesBefore: (sessionId: string, beforeId: string): Promise<void> =>
    ipcRenderer.invoke('dbDeleteMessagesBefore', sessionId, beforeId),
  dbClearMessages: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('dbClearMessages', sessionId),
  dbCompactMessages: (sessionId: string, rows: MessageRow[]): Promise<void> =>
    ipcRenderer.invoke('dbCompactMessages', sessionId, rows),
  // ── 消息撤回 / 改动回滚 ──
  dbDeleteMessagesFrom: (sessionId: string, fromId: string): Promise<void> =>
    ipcRenderer.invoke('dbDeleteMessagesFrom', sessionId, fromId),
  dbPatchMessage: (id: string, patch: Record<string, unknown>): Promise<void> =>
    ipcRenderer.invoke('dbPatchMessage', id, patch),
  dbForkSession: (request: {
    sessionId: string
    anchorMessageId: string
    expectedHistoryVersion?: string
  }): Promise<{ sessionId: string; anchorMessageId: string }> =>
    ipcRenderer.invoke('dbForkSession', request),
  ckptPut: (sessionId: string, ref: string, content: string): Promise<void> =>
    ipcRenderer.invoke('ckptPut', sessionId, ref, content),
  ckptGet: (sessionId: string, ref: string): Promise<string | null> =>
    ipcRenderer.invoke('ckptGet', sessionId, ref),
  ckptRemove: (sessionId: string, refs: string[]): Promise<void> =>
    ipcRenderer.invoke('ckptRemove', sessionId, refs),
  ckptRemoveSession: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('ckptRemoveSession', sessionId),
  // ── 工作流 journal（v2 后台运行的崩溃恢复面）──
  workflowJournalPut: (entry: unknown): Promise<void> =>
    ipcRenderer.invoke('workflowJournalPut', entry),
  workflowJournalList: (): Promise<unknown[]> =>
    ipcRenderer.invoke('workflowJournalList'),
  workflowJournalSweep: (): Promise<void> =>
    ipcRenderer.invoke('workflowJournalSweep'),

  // ── Git（编程模式：分支/审查/图谱）──
  gitGetStatus: (workDir: string, targetId?: string): Promise<GitStatusResult> => ipcRenderer.invoke('gitGetStatus', workDir, targetId),
  gitGetDiff: (workDir: string, path: string, source: GitDiffSource, targetId?: string): Promise<GitDiffResult> =>
    ipcRenderer.invoke('gitGetDiff', workDir, path, source, targetId),
  gitGetCommitDiff: (workDir: string, paths: string[], targetId?: string): Promise<GitDiffResult[]> =>
    ipcRenderer.invoke('gitGetCommitDiff', workDir, paths, targetId),
  gitGetBranches: (workDir: string, targetId?: string): Promise<GitBranchListResult> => ipcRenderer.invoke('gitGetBranches', workDir, targetId),
  gitSwitchBranch: (workDir: string, branchName: string, targetId?: string): Promise<GitBranchMutationResult> =>
    ipcRenderer.invoke('gitSwitchBranch', workDir, branchName, targetId),
  gitCreateBranchAndSwitch: (workDir: string, branchName: string, targetId?: string): Promise<GitBranchMutationResult> =>
    ipcRenderer.invoke('gitCreateBranchAndSwitch', workDir, branchName, targetId),
  gitGetCommitGraph: (workDir: string, maxCount: number, skip: number, targetId?: string): Promise<GitCommitGraphResult> =>
    ipcRenderer.invoke('gitGetCommitGraph', workDir, maxCount, skip, targetId),
  gitStagePaths: (workDir: string, paths: string[], targetId?: string): Promise<void> =>
    ipcRenderer.invoke('gitStagePaths', workDir, paths, targetId),
  gitCommit: (workDir: string, message: string, paths: string[], targetId?: string): Promise<GitCommitResult> =>
    ipcRenderer.invoke('gitCommit', workDir, message, paths, targetId),
  gitPush: (workDir: string, targetId?: string): Promise<GitPushResult> => ipcRenderer.invoke('gitPush', workDir, targetId),
  gitGetIdentity: (workDir: string, targetId?: string): Promise<GitIdentity> => ipcRenderer.invoke('gitGetIdentity', workDir, targetId),

  // ── 每任务独立 Git worktree（创建/移除都在本机目录上跑 git，全部进远程黑名单）──
  gitWorktreePreview: (request: GitWorktreePreviewRequest): Promise<GitWorktreePreviewResult> =>
    ipcRenderer.invoke('gitWorktreePreview', request),
  gitWorktreeCreate: (request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult> =>
    ipcRenderer.invoke('gitWorktreeCreate', request),
  gitWorktreeGet: (sessionId: string): Promise<GitWorktreeRecordResult> =>
    ipcRenderer.invoke('gitWorktreeGet', sessionId),
  gitWorktreeCheckRemoval: (request: GitWorktreeRemovalCheckRequest): Promise<GitWorktreeRemovalCheckResult> =>
    ipcRenderer.invoke('gitWorktreeCheckRemoval', request),
  gitWorktreeRemove: (request: GitWorktreeRemoveRequest): Promise<GitWorktreeRemoveResult> =>
    ipcRenderer.invoke('gitWorktreeRemove', request),

  // Skill operations
  initClerkbox: (projectDir: string): Promise<void> => ipcRenderer.invoke('initClerkbox', projectDir),
  writeSkillMd: (projectDir: string, slug: string, content: string): Promise<void> =>
    ipcRenderer.invoke('writeSkillMd', projectDir, slug, content),
  writeSkillDir: (projectDir: string, slug: string, files: Array<{ path: string; content: string }>): Promise<void> =>
    ipcRenderer.invoke('writeSkillDir', projectDir, slug, files),
  removeSkillDir: (projectDir: string, slug: string): Promise<void> =>
    ipcRenderer.invoke('removeSkillDir', projectDir, slug),

  // Skills Marketplace
  skillsSearch: (query: string, page?: number, limit?: number): Promise<string> =>
    ipcRenderer.invoke('skillsSearch', query, page, limit),
  fetchSkillMd: (githubUrl: string): Promise<string> => ipcRenderer.invoke('fetchSkillMd', githubUrl),
  fetchSkillFromRepo: (githubUrl: string): Promise<string> => ipcRenderer.invoke('fetchSkillFromRepo', githubUrl),
  scanSkillDirs: (workingDir: string): Promise<string> => ipcRenderer.invoke('scanSkillDirs', workingDir),

  // Platform
  // The sandboxed preload cannot access OS APIs directly.
  platform: ipcRenderer.sendSync('getPlatform'),
  homeDir: ipcRenderer.sendSync('getHomeDir'),

  // WebUI 控制
  startWebUI: (lanAccess?: boolean, fileAccess?: boolean): Promise<{ port: number; token: string; url: string } | { error: string }> =>
    ipcRenderer.invoke('startWebUI', lanAccess === true, fileAccess === true),
  stopWebUI: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('stopWebUI'),
  getWebUIStatus: (): Promise<{ running: boolean; url?: string }> => ipcRenderer.invoke('getWebUIStatus'),
  remoteGetStatus: (): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remoteGetStatus'),
  remotePrepare: (): Promise<{ ok: true }> => ipcRenderer.invoke('remotePrepare'),
  remoteEnable: (options: RemoteEnableOptions): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remoteEnable', options),
  remoteDisable: (): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remoteDisable'),
  remoteCreateInvite: (): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remoteCreateInvite'),
  remoteApprovePair: (peerId: string, approved: boolean): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remoteApprovePair', peerId, approved),
  remoteRevokeDevice: (deviceId: string): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remoteRevokeDevice', deviceId),
  onRemoteStatus: (callback: (status: RemoteAccessStatus) => void): (() => void) => {
    const listener = (_event: unknown, status: RemoteAccessStatus) => callback(status)
    ipcRenderer.on('remote:status', listener)
    return () => ipcRenderer.removeListener('remote:status', listener)
  },
  getLanAddresses: (): Promise<string[]> => ipcRenderer.invoke('getLanAddresses'),

  // ── IM 机器人（微信 / 飞书遥控）──
  // 这一组全部是桌面专属管理面：bots:upsert 改配置、bots:generateBindCode 签发绑定凭据，
  // 因此整组在 WebUI 的 /api/invoke 黑名单里（见 electron/webui-server.ts）。
  // 渲染层拿不到凭据明文：主进程只回 hasCredential 这类布尔与脱敏后的状态。
  botsList: (): Promise<BotListItem[]> => ipcRenderer.invoke('bots:list'),
  botsUpsert: (bot: NewBot): Promise<BotsIpcResult<BotConfig>> => ipcRenderer.invoke('bots:upsert', bot),
  botsRemove: (id: string): Promise<BotsIpcResult> => ipcRenderer.invoke('bots:remove', id),
  botsSetEnabled: (id: string, enabled: boolean): Promise<BotsIpcResult> =>
    ipcRenderer.invoke('bots:setEnabled', id, enabled),
  botsRuntimeStatus: (): Promise<RuntimeStatus[]> => ipcRenderer.invoke('bots:runtimeStatus'),
  botsSetCredential: (botId: string, credential: BotCredentialInput): Promise<BotsIpcResult> =>
    ipcRenderer.invoke('bots:setCredential', botId, credential),
  botsResetBot: (botId: string): Promise<BotsIpcResult> => ipcRenderer.invoke('bots:resetBot', botId),
  botsGenerateBindCode: (id: string): Promise<BindCodeResult> => ipcRenderer.invoke('bots:generateBindCode', id),
  botsUnbindActor: (actorKey: string): Promise<BotsIpcResult> => ipcRenderer.invoke('bots:unbindActor', actorKey),
  botsResetActor: (actorKey: string): Promise<BotsIpcResult> => ipcRenderer.invoke('bots:resetActor', actorKey),
  botsWeixinQrStart: (botId: string): Promise<{ ok: true; session: WeixinQrSession } | { ok: false; error: string }> =>
    ipcRenderer.invoke('bots:weixinQrStart', botId),
  botsWeixinQrPoll: (sessionId: string): Promise<WeixinQrSession | null> =>
    ipcRenderer.invoke('bots:weixinQrPoll', sessionId),
  botsWeixinQrStop: (sessionId: string): Promise<void> => ipcRenderer.invoke('bots:weixinQrStop', sessionId),
  onBotsChanged: (callback: () => void): (() => void) => {
    const listener = () => callback()
    ipcRenderer.on('bots:changed', listener)
    return () => ipcRenderer.removeListener('bots:changed', listener)
  },
  onBotsStatus: (callback: (status: RuntimeStatus[]) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, status: RuntimeStatus[]) => callback(status)
    ipcRenderer.on('bots:status', listener)
    return () => ipcRenderer.removeListener('bots:status', listener)
  },
  onBotsWeixinQr: (callback: (event: WeixinQrEvent) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: WeixinQrEvent) => callback(event)
    ipcRenderer.on('bots:weixinQr', listener)
    return () => ipcRenderer.removeListener('bots:weixinQr', listener)
  },

  // 共享 KV 存储（Electron 与 WebUI 双模式同步持久化）
  kvGet: (key: string): Promise<string | null> => ipcRenderer.invoke('kvGet', key),
  kvPatch: (patch: { name: string; base: string | null; value: string | null }): Promise<{ value: string | null }> => ipcRenderer.invoke('remote:state.patch', patch),
  onRemoteWorkbenchCommand: (callback: (command: { id: string; action: 'scheduled.run'; taskId: string }) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, command: { id: string; action: 'scheduled.run'; taskId: string }) => callback(command)
    ipcRenderer.on('remote:workbench-command', listener)
    return () => ipcRenderer.removeListener('remote:workbench-command', listener)
  },
  remoteWorkbenchReply: (id: string, result: { runId?: string | null; error?: string }): void => { ipcRenderer.send('remote:workbench-reply', id, result) },
  kvSet: (key: string, value: string): Promise<void> => ipcRenderer.invoke('kvSet', key, value),
  kvRemove: (key: string): Promise<void> => ipcRenderer.invoke('kvRemove', key),
  // 定时任务：保持系统唤醒（阻止系统休眠）
  setKeepAwake: (enable: boolean): Promise<void> => ipcRenderer.invoke('setKeepAwake', enable),

  // VIBE 氛围模式（玻璃特效 / 壁纸 / 系统媒体）
  vibeGlassSet: (level: number): Promise<{ track: VibeGlassTrack }> =>
    ipcRenderer.invoke('vibeGlassSet', level),
  vibeGlassClear: (): Promise<void> => ipcRenderer.invoke('vibeGlassClear'),
  vibeGetWallpaper: (): Promise<string | null> => ipcRenderer.invoke('vibeGetWallpaper'),
  vibeMediaGetState: (): Promise<SystemMediaState | null> => ipcRenderer.invoke('vibeMediaGetState'),
  vibeMediaCommand: (cmd: VibeMediaCommand): Promise<boolean> => ipcRenderer.invoke('vibeMediaCommand', cmd),
  vibeMediaStop: (): Promise<void> => ipcRenderer.invoke('vibeMediaStop'),
  onVibeMediaState: (callback: (state: SystemMediaState) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, state: SystemMediaState) => callback(state)
    ipcRenderer.on('vibe:mediaState', listener)
    return () => ipcRenderer.removeListener('vibe:mediaState', listener)
  },

  // 热土账号系统（登录 / 登出 / 数据段云同步）
  accountLogin: (): Promise<{ ok: true; status: AccountStatus } | { error: string }> =>
    ipcRenderer.invoke('accountLogin'),
  accountLogout: (): Promise<void> => ipcRenderer.invoke('accountLogout'),
  accountGetStatus: (): Promise<AccountStatus> => ipcRenderer.invoke('accountGetStatus'),
  accountSyncUpload: (kinds: AccountSyncKind[]): Promise<{ results: AccountSyncResultItem[] }> =>
    ipcRenderer.invoke('accountSyncUpload', kinds),
  accountSyncDownload: (kinds: AccountSyncKind[], force: boolean): Promise<AccountSyncDownloadResult> =>
    ipcRenderer.invoke('accountSyncDownload', kinds, force),
  accountSyncSetPassphrase: (passphrase: string): Promise<{ ok: true } | { error: string }> =>
    ipcRenderer.invoke('accountSyncSetPassphrase', passphrase),
  accountSyncGetPassphraseStatus: (): Promise<SyncPassphraseStatus> =>
    ipcRenderer.invoke('accountSyncGetPassphraseStatus'),
  agentMemoryStatus: (): Promise<AgentMemoryStatus> => ipcRenderer.invoke('agentMemoryStatus'),
  agentMemoryMigrate: (workingDir: string): Promise<AgentMemoryMigrationResult> =>
    ipcRenderer.invoke('agentMemoryMigrate', workingDir),
  agentMemoryCapture: (input: AgentMemoryCaptureInput): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('agentMemoryCapture', input),
  agentMemorySearch: (query: string, workingDir?: string, sessionId?: string): Promise<AgentMemorySearchResult[]> =>
    ipcRenderer.invoke('agentMemorySearch', query, workingDir, sessionId),
  agentMemoryContext: (workingDir?: string): Promise<AgentMemoryContext> =>
    ipcRenderer.invoke('agentMemoryContext', workingDir),
  agentMemorySave: (scope: 'user' | 'project', slug: string, content: string, workingDir?: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('agentMemorySave', scope, slug, content, workingDir),

  // 工作区目标（任务在哪里运行；与设备配对无关，仅桌面主窗口可用）
  workspaceListTargets: (): Promise<WorkspaceTargetInfo[]> =>
    ipcRenderer.invoke('workspaceListTargets'),
  workspaceListWslDistros: (): Promise<string[]> =>
    ipcRenderer.invoke('workspaceListWslDistros'),
  workspaceProbeHostKey: (target: WorkspaceTarget): Promise<{ ok: true; fingerprint: string } | { ok: false; code: string }> =>
    ipcRenderer.invoke('workspaceProbeHostKey', target),
  workspaceAuthorizeTarget: (target: WorkspaceTarget): Promise<WorkspaceTargetInfo> =>
    ipcRenderer.invoke('workspaceAuthorizeTarget', target),
  workspaceRevokeTarget: (targetId: string): Promise<void> =>
    ipcRenderer.invoke('workspaceRevokeTarget', targetId),
  workspaceSetSessionTarget: (sessionId: string, targetId: string | null): Promise<void> =>
    ipcRenderer.invoke('workspaceSetSessionTarget', sessionId, targetId),
  workspaceIsLocalSession: (sessionId: string): Promise<boolean> =>
    ipcRenderer.invoke('workspaceIsLocalSession', sessionId),

  // 工作台内置终端（node-pty 真 TTY）
  ptyCreate: (info: { id: string; cwd?: string; cols?: number; rows?: number; targetId?: string }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('ptyCreate', info),
  ptyInput: (id: string, data: string): void => {
    ipcRenderer.send('ptyInput', id, data)
  },
  ptyResize: (id: string, cols: number, rows: number): void => {
    ipcRenderer.send('ptyResize', id, cols, rows)
  },
  ptyKill: (id: string): Promise<void> => ipcRenderer.invoke('ptyKill', id),
  onPtyData: (callback: (id: string, data: string) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, id: string, data: string) => callback(id, data)
    ipcRenderer.on('pty:data', listener)
    return () => ipcRenderer.removeListener('pty:data', listener)
  },
  onPtyExit: (callback: (id: string, exitCode: number) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, id: string, exitCode: number) => callback(id, exitCode)
    ipcRenderer.on('pty:exit', listener)
    return () => ipcRenderer.removeListener('pty:exit', listener)
  },

  // 日志与诊断：渲染进程日志转发主进程落盘（fire-and-forget）；导出诊断包（桌面端）
  logWrite: (level: 'debug' | 'info' | 'warn' | 'error', scope: string, message: string): void => {
    ipcRenderer.send('log:write', level, scope, message)
  },
  diagExport: (): Promise<{ ok: true; path: string } | { canceled: true } | { error: string }> =>
    ipcRenderer.invoke('diagExport'),

  // ── 文档工具（docx / xlsx / pdf 技能依赖的外部二进制；整组在 WebUI 黑名单里，仅桌面端）──
  documentToolsList: (): Promise<DocumentToolInfo[]> => ipcRenderer.invoke('documentTools:list'),
  documentToolsDownload: (toolId: string): Promise<DocumentToolActionResult> => ipcRenderer.invoke('documentTools:download', toolId),
  documentToolsActivate: (toolId: string, version: string): Promise<DocumentToolActionResult> => ipcRenderer.invoke('documentTools:activate', toolId, version),
  documentToolsRollback: (toolId: string): Promise<DocumentToolActionResult> => ipcRenderer.invoke('documentTools:rollback', toolId),
  documentToolsSetDisabled: (toolId: string, disabled: boolean): Promise<DocumentToolActionResult> => ipcRenderer.invoke('documentTools:setDisabled', toolId, disabled),
})
