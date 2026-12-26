/**
 * useAgent：渲染层宿主的端口装配器（批次 B · P1）
 *
 * ReAct 编排逻辑已抽至 src/agent-core/loop.ts（进程无关）。
 * 本文件只负责：React 状态、store 订阅、把 zustand store / api-transport /
 * toolRegistry / QuestionCard 回调接成 AgentPorts，然后驱动 runReactLoop。
 * 受理结果与执行状态分离：动作返回是否受理，运行、停止和压缩状态按会话订阅。
 */
import { useCallback, useEffect } from 'react'
import { useSettingsStore } from '../stores/settings-store'
import { useChatStore, getSessionAbortController, setSessionAbortController, prepareCloudSession, type QueuedMessageItem } from '../stores/chat-store'
import { useTokenUsageStore } from '../stores/token-usage-store'
import { useSkillsStore } from '../stores/skills-store'
import { findSessionProject, useProjectStore } from '../stores/project-store'
import { resolveSessionProjectContext } from '../lib/project-model'
import type { SessionContext } from '../agent-core/session-context'
import { toolRegistry } from '../lib/tool-registry'
import { runSessionHook, runSessionHookBeforeTool, startRendererHookSession } from '../lib/session-hook-emit'
import { ipc, isWebUIMode } from '../lib/ipc-client'
import { buildMemoryPrompt } from '../lib/memory'
import { compactConversation, findKeepBoundaryIndex } from '../lib/compact'
import { computeContextUsage, getApiVisibleMessages, type ContextUsageInfo } from '../lib/context-usage'
import { estimateTokensForText } from '../lib/token-estimate'
import { SYSTEM_PROMPT } from '../lib/prompts'
import { findAgent } from '../lib/agent-registry'
import { useAgentRunsStore } from '../stores/agent-runs-store'
import { useWorkflowRunsStore } from '../stores/workflow-runs-store'
import { requestLocalPermission } from '../stores/permission-store'
import { syncDesktopHooks } from '../stores/session-hooks-store'
import { agentClient } from '../lib/agent-client'
import { hostQueue } from '../lib/host-queue'
import { useShallow } from 'zustand/react/shallow'
import { notifyIfNotViewing } from '../lib/notify'
import { openChatStream } from '../lib/api-transport'
import { requiresApiKey } from '../lib/provider-catalog'
import { createAdvisorModelPort } from '../lib/advisor-provider'
import { AdvisorError } from '../agent-core/advisor'
import { getAdvisorSelection } from '../lib/advisor-selection'
import { useJouleStore } from '../stores/joule-store'
import { canSelectJouleModel } from '../lib/joule-models'
import i18n from '../i18n'
import type { Message, MessageAttachment, MessageSkillSnapshot, TaskMode } from '../types/agent'
import { parseKnowledgeBaseIds } from '../types/knowledge'
import { normalizeHarnessMode } from '../lib/harness-modes'
import { useInteractiveStore, useTodoStore } from '../stores/interactive-store'
import { useGoalStore } from '../stores/goal-store'
import { buildRelevantSkillReminder } from '../lib/skill-matcher'
import { approveManagedWorkflow, createManagedWorkflowHost, makeId, runReactLoop } from '../agent-core/loop'
import { saveFileMutation } from '../lib/checkpoint-recorder'
import { SessionContextStore } from '../agent-core/session-context'
import type { AgentPorts, AgentSettings } from '../agent-core/ports'
import { abortWorkflowRunsForSession, getWorkflowRun, parseWorkflowRunTail, type WorkflowRun } from '../lib/workflow-runtime'
import { manageWorkflow, readWorkflowManagement, type WorkflowManagementList, type WorkflowManagementOperation, type WorkflowManagementResult } from '../lib/workflow-tools'
import { formatWorkflowRunReport, encodeWorkflowRunTail } from '../lib/workflow-runtime'
import { getRemoteConnection, isCloudRemoteMode } from '../remote/browser'

/**
 * 宿主拒绝理由 → 界面上看得懂的话。错误码原样回显等于把内部术语甩给用户，
 * 而这两个码恰恰是最容易让人以为「软件坏了」的：一个要说先去桌面客户端跑一次，
 * 一个要说审批只能在本地窗口点头。
 */
function hostRejectionText(error?: string): string {
  if (error === 'run-command-missing-settings') return i18n.t('agent.hostNeedsLocalRun')
  if (error === 'approval-local-only') return i18n.t('agent.approvalLocalOnly')
  if (error === 'compaction-busy') return i18n.t('agent.compactBusy')
  if (error === 'compaction-unavailable') return i18n.t('agent.compactUnavailable')
  return error || i18n.t('agent.busy')
}

/** 会话级 Agent 能力注册表：供 TitleBar 等 hook 外部组件调用当前会话的手动压缩 / 用量统计 */
export interface SessionAgentEntry {
  manualCompact: (instructions?: string) => Promise<boolean>
  getUsage: (messages: Message[], budget: number) => ContextUsageInfo
  listWorkflows: () => Promise<WorkflowManagementList>
  manageWorkflow: (operation: WorkflowManagementOperation) => Promise<WorkflowManagementResult>
  getSettings: () => AgentSettings
}
const sessionAgentRegistry = new Map<string, Set<SessionAgentEntry>>()
// 普通聊天、侧聊和定时任务宿主共享渲染进程的 per-session 运行态。
const sessionContexts = new SessionContextStore()
const queuedSendInFlight = new Set<string>()

function isCompatibilitySession(sessionId: string): boolean {
  const session = useChatStore.getState().sessions.find((item) => item.id === sessionId)
  return normalizeHarnessMode(session?.harnessMode) !== 'default'
}

function hasCompatibilityOnlyQueuedMetadata(item: QueuedMessageItem): boolean {
  return Boolean(item.taskMode || parseKnowledgeBaseIds(item.knowledgeBaseIds).length)
}

function withoutCompatibilityOnlyQueuedMetadata(item: QueuedMessageItem): QueuedMessageItem {
  const message = { ...item }
  delete message.taskMode
  delete message.knowledgeBaseIds
  return message
}

useChatStore.subscribe((state, previous) => {
  if (state.sessions !== previous.sessions &&
      (state.sessions.length !== previous.sessions.length ||
        state.sessions.some((session, index) => session.id !== previous.sessions[index]?.id))) {
    const sessions = new Set(state.sessions.map((session) => session.id))
    for (const id of sessionContexts.sessionIds()) {
      if (!sessions.has(id)) sessionContexts.delete(id)
    }
  }
  if (state.rewindRevisions === previous.rewindRevisions) return
  for (const id of sessionContexts.sessionIds()) {
    if (state.rewindRevisions[id] === previous.rewindRevisions[id]) continue
    const ctx = sessionContexts.peek(id)!
    ctx.tokenTracker.reset()
    ctx.readFiles.clear()
    ctx.beginRewindTurn(null)
    ctx.pendingSubagentNotifications.length = 0
    ctx.subagentRuns.clear()
  }
})

function abortRendererSession(sessionId: string, controller = getSessionAbortController(sessionId)): void {
  controller?.abort()
  abortWorkflowRunsForSession(sessionId)
  void ipc.cancelSessionCommands(sessionId).catch(() => undefined)
  const chat = useChatStore.getState()
  chat.setStreaming(false, sessionId)
  chat.setSessionStatus(sessionId, null)
  useInteractiveStore.getState().cancelQuestion(sessionId)
}
export function getSessionAgent(sessionId: string | null | undefined): SessionAgentEntry | undefined {
  const entries = sessionId ? sessionAgentRegistry.get(sessionId) : undefined
  return entries && [...entries].at(-1)
}

/** 渲染进程可得的系统环境信息（OS 版本从 userAgent 提取，避免新增 IPC） */
function getOsDescription(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  const win = /Windows NT ([\d.]+)/.exec(ua)
  if (win) {
    const nt = win[1]
    const version = nt === '10.0' ? '10/11' : nt
    return `Windows ${version}`
  }
  const mac = /Mac OS X ([\d_.]+)/.exec(ua)
  if (mac) return `macOS ${mac[1].replace(/_/g, '.')}`
  if (/Linux/.test(ua)) return 'Linux'
  return navigator.platform || 'unknown'
}

/** 平台感知的可用 shell 描述（与 prompts.ts 的 Shell selection 段口径一致）。
 *  必须取「宿主」平台：WebUI 模式下命令在服务端宿主执行，window.clerkbox 不存在，
 *  旧实现会兜底成 cmd.exe/PowerShell，误导模型在 Linux/macOS 宿主上用错 shell。 */
function getShellDescription(): string {
  const platform = ipc.platform()
  if (platform === 'darwin') return 'zsh, bash'
  if (platform === 'linux') return 'bash, sh'
  if (platform === 'win32') return 'cmd.exe, PowerShell'
  return 'sh (POSIX)'
}

export function useAgent(sessionId: string) {
  // Agent 只订阅请求构造和上下文预算所需的设置，减少设置页/主题等变化带来的重建。
  const settings = useSettingsStore(useShallow((s) => ({
    model: s.model,
    apiCompat: s.apiCompat,
    activeProviderId: s.activeProviderId,
    activeModelId: s.activeModelId,
    providers: s.providers,
    temperature: s.temperature,
    maxTokens: s.maxTokens,
    reasoningEffort: s.reasoningEffort,
    enableThinking: s.enableThinking,
    thinkingBudget: s.thinkingBudget,
    approvalMode: s.approvalMode,
    baseUrl: s.baseUrl,
    apiKey: s.apiKey,
    directFetch: s.directFetch,
    maxInputTokens: s.maxInputTokens,
    agentsMdEnabled: s.agentsMdEnabled,
    claudeMdCompat: s.claudeMdCompat,
    browserUseEnabled: s.browserUseEnabled,
    computerUseEnabled: s.computerUseEnabled,
    interfaceMode: s.interfaceMode,
    generalResponseDetail: s.generalResponseDetail,
    codingResponseDetail: s.codingResponseDetail,
  })))
  // store 动作是稳定引用，逐个 selector 订阅：避免整店订阅导致聊天流式期间
  // （chat-store 每 ~50ms 变更一次）本 hook 及挂载它的 ChatPage 整树重渲染。
  const addMessage = useChatStore((s) => s.addMessage)
  const updateMessage = useChatStore((s) => s.updateMessage)
  const setStreaming = useChatStore((s) => s.setStreaming)
  const compactSession = useChatStore((s) => s.compactSession)
  const setSessionStatus = useChatStore((s) => s.setSessionStatus)
  const error = useChatStore((s) => s.sessionErrors[sessionId])
  const setError = useCallback((message: string | null) => {
    if (useChatStore.getState().sessions.some((session) => session.id === sessionId)) {
      useChatStore.getState().setSessionError(sessionId, message ?? undefined)
    }
  }, [sessionId])
  /** 手动压缩进行中（/压缩 命令）：输入栏即时反馈 + 锁定，防止压缩期间并发发送 */
  const isCompacting = useChatStore((s) => s.compactingSessionIds.has(sessionId))
  const isStopping = useChatStore((s) => s.stoppingSessionIds.has(sessionId))

  // Agent 动作能力（Browser/Computer Use）推给工具注册表：关掉的族不进模型可见的
  // 工具列表，也进不了执行路径。放 effect 而不是 makePorts 里 —— makePorts 是
  // useMemo，在渲染期做副作用会破坏 React 的纯渲染假设。
  useEffect(() => {
    if (isCloudRemoteMode()) return
    toolRegistry.setAgentActionCapabilities({
      browser: settings.browserUseEnabled,
      computer: settings.computerUseEnabled,
    })
  }, [settings.browserUseEnabled, settings.computerUseEnabled])

  /** 端口装配：把渲染层的 store / IPC / 工具注册表接成 agent-core 的依赖束。
   *  settings 是本次渲染的快照（与旧实现的闭包捕获语义一致）。 */
  const makePorts = useCallback((): AgentPorts => ({
    sessionId,
    settings,
    model: {
      stream: (body, signal) => openChatStream(
        {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          apiCompat: settings.apiCompat || 'openai',
          directFetch: settings.directFetch,
        },
        body,
        signal
      ),
    },
    tools: {
      definitions: (harnessMode, allowBackgroundCommands) => toolRegistry.getDefinitionsForMode(harnessMode, allowBackgroundCommands),
      execute: (name, args, ctx) => toolRegistry.execute(name, args, ctx),
      findAgent: (agentType, workingDir) => findAgent(agentType, workingDir),
    },
    store: {
      getSession: (sid) => useChatStore.getState().sessions.find((s) => s.id === sid),
      addMessage: (sid, msg) => useChatStore.getState().addMessage(sid, msg),
      updateMessage: (sid, msgId, updates) => useChatStore.getState().updateMessage(sid, msgId, updates),
      setStatus: (sid, status) => useChatStore.getState().setSessionStatus(sid, status),
      compact: (sid, messages, boundaryMessageId) => useChatStore.getState().compactSession(sid, messages, boundaryMessageId),
    },
    permission: {
      // 权限三期：所有审批默认走对话内卡片（confirmInChat 已对所有 reason 开放）。
      // 这里保留原生确认框实现，仅作为宿主不接管时的 fallback（例如 WebUI 只读视图、
      // 或未来某个端口不装配 confirmInChat）。日常路径不再出现系统弹窗造成的观感割裂。
      confirm: async (request) => {
        // Agent 动作（浏览器 / 桌面）单独一套三选项：
        // 一个任务里连续十几个写动作，两按钮框等于每一步都要人点一次，且无处可放
        // 「以后都别问」。默认项落在「本会话始终允许」上 —— 按一次回车就覆盖整个任务。
        if (request.reason === 'browser-control' || request.reason === 'computer-control') {
          const choice = await ipc.confirmDialogWithOptions({
            title: request.title,
            message: request.body,
            buttons: [
              i18n.t('chat.permission.allowSessionCapability'),
              i18n.t('chat.permission.allowOnce'),
              i18n.t('chat.permission.deny'),
            ],
            defaultIndex: 0,
          })
          if (choice === 0) return { approved: true, scope: 'session' }
          if (choice === 1) return { approved: true, scope: 'once' }
          return { approved: false, scope: 'once' }
        }
        // 命令执行 / 文件写入：保持既有两按钮语义，不受 Agent 动作需求影响
        return { approved: await ipc.confirmDialog(request.title, request.body), scope: 'once' }
      },
      // 对话内确认：所有权限 reason 统一挂进 permission-store 的本地待批队列，
      // 由 PermissionApprovalCard 渲染同一张卡（富预览 / 写文件 diff / 流程图 /
      // 键盘 1/2/3）。用户点完 resolveLocalPermission 兑现 promise，loop 继续。
      confirmInChat: async (request, signal) => {
        return requestLocalPermission({ sessionId, requestId: makeId(), ...request }, signal)
      },
    },
    ui: {
      askQuestion: (sid, questions) => useInteractiveStore.getState().requestQuestion(sid, questions),
      setTodos: (sid, items) => useTodoStore.getState().setTodos(sid, items),
      notify: (sid, kind, message) => notifyIfNotViewing(sid, kind, message),
      recordUsage: (entry) => useTokenUsageStore.getState().recordUsage(entry),
      agentMemoryCapture: async (payload) => { await ipc.agentMemoryCapture(payload) },
      addSubAgentRun: (sid, run) => useAgentRunsStore.getState().addSubAgentRun(sid, run),
      appendSubAgentMessage: (sid, runId, msg) => useAgentRunsStore.getState().appendSubAgentMessage(sid, runId, msg),
      updateSubAgentMessage: (sid, runId, msgId, updates) => useAgentRunsStore.getState().updateSubAgentMessage(sid, runId, msgId, updates),
      completeSubAgentRun: (sid, runId, result) => useAgentRunsStore.getState().completeSubAgentRun(sid, runId, result),
      abortSubAgentRun: (sid, runId) => useAgentRunsStore.getState().abortSubAgentRun(sid, runId),
      failSubAgentRun: (sid, runId, errMsg) => useAgentRunsStore.getState().failSubAgentRun(sid, runId, errMsg),
      patchSubAgentRun: (sid, runId, patch) => useAgentRunsStore.getState().patchSubAgentRun(sid, runId, patch),
    },
    goal: {
      get: (sid) => isCompatibilitySession(sid) ? undefined : useGoalStore.getState().bySession[sid],
      setGoal: (sid, condition) => {
        if (!isCompatibilitySession(sid)) useGoalStore.getState().setGoal(sid, condition)
      },
      updateGoal: (sid, patch) => {
        if (!isCompatibilitySession(sid)) useGoalStore.getState().updateGoal(sid, patch)
      },
    },
    skills: {
      catalog: () => useSkillsStore.getState().getSkillCatalog(),
    },
    // 变更前快照：与主进程宿主共用 checkpoint-recorder，分类规则只有一份
    checkpoint: {
      save: (sid, mutation) => saveFileMutation(sid, mutation),
    },
    // 工作流 journal：渲染层宿主经 IPC 落盘（fire-and-forget，失败只打日志）。
    // 主进程宿主在 agent-host 里直写文件；测试宿主不装配则跳过。
    workflowJournal: {
      put: (run) => {
        const record = run as WorkflowRun
        void ipc.workflowJournalPut({
          runId: record.id,
          sessionId: record.sessionId,
          toolCallId: record.toolCallId,
          assistantMessageId: record.assistantMessageId,
          name: record.name,
          status: record.status,
          payload: record,
          savedAt: Date.now(),
        }).catch((err) => console.error('[workflow-journal] put failed:', err))
      },
    },
    env: {
      // 宿主平台（WebUI 下命令在服务端执行，navigator.platform 是浏览器客户端平台，
      // 会误导模型）。ipc.platform() 由 /api/platform 返回宿主 process.platform。
      platform: ipc.platform() || (typeof navigator !== 'undefined' ? navigator.platform : 'unknown'),
      osDescription: getOsDescription(),
      shellDescription: getShellDescription(),
      // Vite 注入的开发态标记（agent-core 侧不能直接用 import.meta，主进程为 CommonJS）
      isDev: (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV ?? false,
      homeDir: () => ipc.homeDir(),
      readFile: (path) => ipc.readFile(path),
      readImageAsDataUrl: async (path, mimeType) => {
        try {
          const { data } = await ipc.readFileBase64(path)
          return `data:${mimeType || 'image/png'};base64,${data}`
        } catch {
          return null
        }
      },
      // 渲染层宿主：按宿主平台选 shell（WebUI 下 ipc.platform() 返回服务端宿主平台，
      // 非浏览器客户端平台）。Windows=cmd.exe，macOS/Linux=/bin/sh。
      runShell: (command, cwd) =>
        ipc.executeCommandWithShell(command, cwd, ipc.platform() === 'win32' ? 'cmd' : 'sh'),
      buildMemoryPrompt: (workingDir, homeDir) => buildMemoryPrompt(workingDir, homeDir),
    },
    emit: () => { /* P1 渲染层宿主直写 store；P3 起接 'agent:event' 通道 */ },
    // 工作流实时看板：渲染层没有事件通道，直接写 store（主进程宿主走 emit）
    workflowProgress: (_sid, toolCallId, snapshot) =>
      useWorkflowRunsStore.getState().update(toolCallId, snapshot),
  }), [sessionId, settings])

  /** Main send message function with full ReAct loop.
   *  返回 true 表示运行真正开始（排队消息 flush 据此决定是否放回队首）。 */
  const sendMessage = useCallback(
    async (content: string, attachments?: MessageAttachment[], taskMode?: TaskMode, skills?: MessageSkillSnapshot[], suppressSessionHooks = false, selectedKnowledgeBaseIds?: string[]): Promise<boolean> => {
      const requestedKnowledgeBaseIds = parseKnowledgeBaseIds(selectedKnowledgeBaseIds)
      const unsupportedCompatibilityFeature = taskMode || requestedKnowledgeBaseIds.length > 0 || /^\/(spec|plan|goal)(?:\s|$)/i.test(content.trim())
      if (unsupportedCompatibilityFeature && isCompatibilitySession(sessionId)) {
        setError(i18n.t('chat.compatibilityCommandUnsupported'))
        return false
      }
      const knowledgeBaseIds = isWebUIMode || isCloudRemoteMode() ? [] : requestedKnowledgeBaseIds
      if (isCloudRemoteMode() && getRemoteConnection().state !== 'connected') {
        setError(i18n.t('remoteAccess.cloudDisconnected'))
        return false
      }
      // Prevent concurrent sends on the same session（per-session 粒度，不阻塞其他会话并发）
      if (useChatStore.getState().rewindingSessionIds.has(sessionId) || getSessionAbortController(sessionId)) {
        setError(i18n.t('agent.busy'))
        return false
      }

      // 先问模式，再决定用哪套守卫：宿主模式下的凭据留在主进程（设置快照），
      // 浏览器视图手里没有 Key 是常态而不是错配——把本地凭据守卫排在前面，
      // 就会把「交给宿主跑」的远程界面谎报成「缺少 API 密钥」。
      let hostMode: boolean
      try {
        hostMode = (await agentClient.ensureMode()) === 'main'
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return false
      }
      if (!useChatStore.getState().sessions.some((session) => session.id === sessionId)) return false
      if (useChatStore.getState().rewindingSessionIds.has(sessionId) || getSessionAbortController(sessionId)) {
        setError(i18n.t('agent.busy'))
        return false
      }
      const currentCompatibilityMode = isCompatibilitySession(sessionId)
      if (currentCompatibilityMode && unsupportedCompatibilityFeature) {
        setError(i18n.t('chat.compatibilityCommandUnsupported'))
        return false
      }
      if (!hostMode) {
        if (useChatStore.getState().compactingSessionIds.has(sessionId)) {
          setError(i18n.t('agent.compactBusy'))
          return false
        }
        if (!settings.baseUrl) {
          setError(i18n.t('agent.needBaseUrl'))
          return false
        }
        // 本地部署（Ollama / LM Studio 等）无需 Key，不能在这里一刀切拦掉
        const activeProvider = settings.providers.find((p) => p.id === settings.activeProviderId)
        if (!settings.apiKey && requiresApiKey(settings.baseUrl, activeProvider?.presetId)) {
          setError(i18n.t('agent.needApiKey'))
          return false
        }
      }

      // 宿主模式（批次 B · P4）：把这一轮整个交给主进程 AgentHost
      // ——界面状态一律靠事件回流，本地不再跑循环。
      if (hostMode) {
        const cloudRemote = isCloudRemoteMode()
        if (cloudRemote || !isWebUIMode) {
          try { await prepareCloudSession(sessionId, !isWebUIMode) } catch {
            setError(i18n.t(cloudRemote ? 'remoteAccess.cloudSessionUnavailable' : 'agent.commandUnknown'))
            return false
          }
        }
        let skipSessionHooks = suppressSessionHooks
        if (!cloudRemote && !isWebUIMode && !skipSessionHooks) {
          try {
            await syncDesktopHooks()
          } catch (error) {
            console.warn('[session-hooks] skipping hooks for this run after sync failure:', error)
            skipSessionHooks = true
          }
        }
        const hostCompatibilityMode = isCompatibilitySession(sessionId)
        if (hostCompatibilityMode && unsupportedCompatibilityFeature) {
          setError(i18n.t('chat.compatibilityCommandUnsupported'))
          return false
        }
        if (!hostCompatibilityMode && taskMode === 'goal' && content.trim()) useGoalStore.getState().setGoal(sessionId, content.trim())
        const catalog = hostCompatibilityMode ? [] : useSkillsStore.getState().getSkillCatalog()
        try {
          const res = await agentClient.send({
            type: 'run',
            sessionId,
            content,
            attachments,
            ...(!hostCompatibilityMode ? { taskMode } : {}),
            skills,
            ...(!hostCompatibilityMode && knowledgeBaseIds.length ? { knowledgeBaseIds } : {}),
            ...(skipSessionHooks ? { suppressSessionHooks: true } : {}),
            settings,
            ...(!hostCompatibilityMode && !cloudRemote && !isWebUIMode ? { advisorSelection: getAdvisorSelection(sessionId) ?? null } : {}),
            ...(!hostCompatibilityMode ? {
              skillCatalog: catalog,
              skillReminder: buildRelevantSkillReminder(content, catalog) ?? undefined,
              goal: useGoalStore.getState().bySession[sessionId],
              todos: useTodoStore.getState().bySession[sessionId] ?? [],
            } : {}),
          })
          if (!res.ok) setError(hostRejectionText(res.error))
          else setError(null)
          return res.ok
        } catch {
          // ACK 丢失不等于未受理：只读恢复运行态，绝不自动重发或回队。
          // 对账后再写提示，避免快照把这条不确定反馈立即覆盖掉。
          await agentClient.resync(sessionId).catch(() => undefined)
          setError(i18n.t('agent.commandUnknown'))
          return false
        }
      }

      setError(null)
      setStreaming(true, sessionId)
      // 标记 per-session 工作状态（侧边栏 loading 圈依据此显示）
      setSessionStatus(sessionId, 'working')

      const controller = new AbortController()
      setSessionAbortController(sessionId, controller)
      const ctx = sessionContexts.get(sessionId)
      const currentSession = useChatStore.getState().sessions.find((s) => s.id === sessionId)
      applySessionProjectRunContext(ctx, currentSession, sessionId)
      // 供电脑操控浮层的副标题显示「哪个对话在动手」
      ctx.sessionTitle = currentSession?.title
      // 记录本次运行的任务工作流模式（/spec /plan /goal；工具权限检查与提示词注入都会读取）。
      // /goal 是会话级目标：设定后跨消息持续生效，后续普通消息也按 goal 模式注入语境。
      if (!currentCompatibilityMode && taskMode === 'goal' && content.trim()) {
        useGoalStore.getState().setGoal(sessionId, content.trim())
      }
      const goalActive = !currentCompatibilityMode && useGoalStore.getState().bySession[sessionId]?.status === 'active'
      ctx.activeTaskMode = currentCompatibilityMode ? null : taskMode ?? (goalActive ? 'goal' : null)
      // 记录是否是用户主动 abort，用于决定是否发"异常停下"通知
      let abortedByUser = false

      // Add user message
      const userMsg: Message = {
        id: makeId(),
        role: 'user',
        content,
        timestamp: Date.now(),
        // 附件随消息入内存 + 持久化（仅在非空时携带）
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        // 任务工作流随消息记录（气泡内展示 + 重启后可见）
        ...(!currentCompatibilityMode && taskMode ? { taskMode } : {}),
        ...(skills && skills.length > 0 ? { skills } : {}),
        ...(!currentCompatibilityMode && knowledgeBaseIds.length ? { knowledgeBaseIds } : {}),
      }
      addMessage(sessionId, userMsg)

      // Get all messages for context.
      // addMessage 已同步把 userMsg 追加进会话，session.messages 里已包含它；
      // 旧实现再拼一次 userMsg，导致每次 API 请求体带两份重复用户消息（token 双花）。
      const chatStore = useChatStore.getState()
      const session = chatStore.sessions.find((s) => s.id === sessionId)
      const contextMessages = session?.messages ?? [userMsg]

      // 相关技能提醒：按本条消息内容对全部已安装技能做词面匹配（命中才注入，
      // 未命中不注入任何内容）。与用户手动激活（skills 快照）互补。
      const skillReminder = currentCompatibilityMode
        ? undefined
        : buildRelevantSkillReminder(content, useSkillsStore.getState().getSkillCatalog()) ?? undefined

      // 受理后立即返回；生成结果通过会话状态回流，不能让输入框等待整轮执行。
      void (async () => {
        try {
          const ports = makePorts()
          if (!currentCompatibilityMode && knowledgeBaseIds.length && !session?.kind && await ipc.workspaceIsLocalSession(sessionId).catch(() => false)) {
            ports.searchKnowledge = async (query) => {
              if (!await ipc.workspaceIsLocalSession(sessionId) || !ipc.knowledge) return []
              return ipc.knowledge.search(knowledgeBaseIds, query)
            }
          }
          const advisorSelection = !currentCompatibilityMode && !isWebUIMode && !session?.kind ? getAdvisorSelection(sessionId) : undefined
          if (advisorSelection && await ipc.workspaceIsLocalSession(sessionId).catch(() => false)) {
            ports.advisor = createAdvisorModelPort(
              useSettingsStore.getState().providers,
              advisorSelection,
              canSelectJouleModel(useJouleStore.getState()),
              async (provider, body, signal) => {
                if (!await ipc.workspaceIsLocalSession(sessionId) || getAdvisorSelection(sessionId) !== advisorSelection || signal.aborted) {
                  throw new AdvisorError('unavailable', 'Advisor is unavailable')
                }
                const current = useSettingsStore.getState().providers.find(({ id }) => id === provider.id)
                if (!current || current.baseUrl !== provider.baseUrl || current.apiCompat !== provider.apiCompat) {
                  throw new AdvisorError('unavailable', 'Advisor provider changed')
                }
                return openChatStream(current, body, signal)
              },
              ports.settings.enableThinking,
            )
          }
          if (!isWebUIMode && !suppressSessionHooks && !session?.kind) {
            ports.sessionHooks = runSessionHook
            ports.sessionHookBeforeTool = runSessionHookBeforeTool
            const hookContext = { sessionId, workingDir: session?.workingDir || session?.defaultWorkDir || '' }
            void startRendererHookSession(hookContext, controller.signal)
              .catch(() => undefined)
              .then(() => {
                if (!controller.signal.aborted) {
                  return runSessionHook('user.message.submitted', { ...hookContext, messageId: userMsg.id }, controller.signal)
                }
              })
              .catch(() => undefined)
          }
          if (!controller.signal.aborted) await runReactLoop(ports, ctx, contextMessages, controller, currentCompatibilityMode ? undefined : taskMode, skillReminder)
        } catch (err) {
          if (controller.signal.aborted) {
            abortedByUser = true
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          setError(msg)
          addMessage(sessionId, {
            id: makeId(),
            role: 'assistant',
            content: i18n.t('agent.sendFailed', { message: msg }),
            timestamp: Date.now(),
          })
          setSessionStatus(sessionId, 'error')
          notifyIfNotViewing(sessionId, 'error', msg.slice(0, 200))
        } finally {
          ctx.requestWorkingDir = undefined
          ctx.requestAdditionalDirectories = undefined
          ctx.activeTaskMode = null
          if (getSessionAbortController(sessionId) === controller) {
            setSessionAbortController(sessionId, null)
          }
          useChatStore.getState().setStreaming(false, sessionId)
          if (abortedByUser || controller.signal.aborted) {
            setSessionStatus(sessionId, null)
          } else {
            const cur = useChatStore.getState().sessionStatus[sessionId]
            if (cur === 'working') {
              setSessionStatus(sessionId, null)
              notifyIfNotViewing(sessionId, 'done')
            }
            if (useChatStore.getState().sessionStatus[sessionId] !== 'error') {
              if (useChatStore.getState().queuedMessages[sessionId]?.length) scheduleQueuedFlush()
              else ctx.requestWake?.()
            }
          }
        }
      })()
      return true
    },
    [sessionId, settings, makePorts, addMessage, updateMessage, setStreaming, setSessionStatus]
  )

  // ── 排队消息：AI 运行中用户发送 → 输入框上方组件 → run 正常结束后 FIFO 逐条自动发出 ──
  // flush 直接闭包引用 sendMessage（deps 含 sessionId）：闭包内 sessionId 与 sendMessage
  // 的目标会话天然一致。不能用"最新渲染实例"的 ref——后台会话的 run 收尾触发 flush 时，
  // hook 的 sessionId 可能已切走，ref 方案会把 A 会话的排队消息发进 B 会话。

  /** 稍后尝试发出队首排队消息。守卫不满足时静默跳过，由对应的收尾点再次触发：
   *  - run 进行中 → 该 run 正常结束的 finally 再触发
   *  - 压缩进行中 → manualCompact 的 finally 再触发
   *  - 会话已删除 / 队列已空 → 无事发生 */
  const scheduleQueuedFlush = useCallback((delayMs = 150) => {
    window.setTimeout(() => {
      const state = useChatStore.getState()
      if (!state.sessions.some((s) => s.id === sessionId)) return
      if (queuedSendInFlight.has(sessionId)) return
      if (state.streamingSessionIds.has(sessionId)) return
      if (getSessionAbortController(sessionId)) return
      if (state.compactingSessionIds.has(sessionId)) return
      if (state.rewindingSessionIds.has(sessionId)) return
      // 宿主独占它的队列，renderer 不能从镜像弹出并绕回 run 指令。
      if (agentClient.getState().mode === 'main') return
      const next = state.dequeueQueuedMessage(sessionId)
      if (!next) return
      const hasUnsupportedMetadata = isCompatibilitySession(sessionId) && hasCompatibilityOnlyQueuedMetadata(next)
      const sendable = hasUnsupportedMetadata ? withoutCompatibilityOnlyQueuedMetadata(next) : next
      void sendMessage(sendable.content, sendable.attachments, sendable.taskMode ?? undefined, sendable.skills, false, sendable.knowledgeBaseIds).then((ok) => {
        // 发送未真正开始（配置缺失等入口守卫拦截）：放回队首等下次触发，不丢消息
        if (!ok) {
          useChatStore.getState().requeueQueuedMessage(sessionId, next)
        } else if (hasUnsupportedMetadata) {
          setError(i18n.t('chat.compatibilityCommandUnsupported'))
        }
      }).catch(() => useChatStore.getState().requeueQueuedMessage(sessionId, next))
    }, delayMs)
  }, [sessionId, sendMessage])

  /** 立即发送排队消息：中断当前运行 → 等待旧 run 收尾释放 → 受理后移出队列。
   *  剩余排队消息由新 run 正常结束后的自动 flush 继续 FIFO 逐条发出。 */
  const sendQueuedNow = useCallback(
    async (item: QueuedMessageItem) => {
      if (isCloudRemoteMode() && getRemoteConnection().state !== 'connected') return false
      if (queuedSendInFlight.has(sessionId) || useChatStore.getState().rewindingSessionIds.has(sessionId)) return false
      queuedSendInFlight.add(sessionId)
      try {
        const mode = await agentClient.ensureMode()
        if (useChatStore.getState().rewindingSessionIds.has(sessionId)) return false
        if (mode === 'main') {
          // 宿主模式：中断当前轮、把这条提到队首并发出，全部由宿主执行；
          // 本地队列只是视图，随宿主的 queue.snapshot 回灌，绝不在这里各自删一份
          const result = await hostQueue.flush(sessionId, item.id)
          if (result.status !== 'accepted') {
            setError(i18n.t(result.status === 'unknown' ? 'agent.commandUnknown' : 'agent.queueSendFailed'))
            return false
          }
          return true
        }
        if (!useChatStore.getState().queuedMessages[sessionId]?.some((queued) => queued.id === item.id)) return false
        const ctrl = getSessionAbortController(sessionId)
        if (ctrl) {
          sessionContexts.peek(sessionId)?.promoteForegroundSubagents(ctrl)
          abortRendererSession(sessionId, ctrl)
          // 等旧 run 收尾释放 controller（abort 后流式立刻抛错，通常 <300ms；5s 兜底）
          for (let i = 0; i < 100; i++) {
            if (!getSessionAbortController(sessionId)) break
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
        }
        // 手动压缩中：等压缩收尾（压缩不占 controller；30s 兜底防极端挂死）
        for (let i = 0; i < 300; i++) {
          if (!useChatStore.getState().compactingSessionIds.has(sessionId)) break
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        const state = useChatStore.getState()
        if (!state.queuedMessages[sessionId]?.some((queued) => queued.id === item.id)) return false
        if (getSessionAbortController(sessionId) || state.compactingSessionIds.has(sessionId)) {
          setError(i18n.t('agent.queueSendFailed'))
          return false
        }
        const hasUnsupportedMetadata = isCompatibilitySession(sessionId) && hasCompatibilityOnlyQueuedMetadata(item)
        const sendable = hasUnsupportedMetadata ? withoutCompatibilityOnlyQueuedMetadata(item) : item
        const accepted = await sendMessage(sendable.content, sendable.attachments, sendable.taskMode ?? undefined, sendable.skills, false, sendable.knowledgeBaseIds)
        if (accepted) useChatStore.getState().removeQueuedMessage(sessionId, item.id)
        if (accepted && hasUnsupportedMetadata) setError(i18n.t('chat.compatibilityCommandUnsupported'))
        return accepted
      } catch {
        setError(i18n.t('agent.commandUnknown'))
        return false
      } finally {
        queuedSendInFlight.delete(sessionId)
      }
    },
    [sessionId, sendMessage]
  )

  /** 手动压缩上下文（/压缩 命令触发）：
   *  编排与 reactLoop 内的自动压缩完全一致（占位提示 → compactConversation → 双消息数组 → 原子持久化 → 重置计数），
   *  仅两处差异：trigger 标记为 'manual'、支持可选自定义指令（留空则行为等同自动压缩）。 */
  const manualCompact = useCallback(
    async (customInstructions?: string): Promise<boolean> => {
      if (isCloudRemoteMode() && getRemoteConnection().state !== 'connected') return false
      if (useChatStore.getState().rewindingSessionIds.has(sessionId)) return false
      // 同 abort：压缩也必须先问实模式。凭未解析的 null 落回本地路径，会与宿主
      // 同时对同一会话做原子重写（compactMessages 是整段覆盖，两边各写一次就互相踩）
      let hostMode: boolean
      try {
        hostMode = (await agentClient.ensureMode()) === 'main'
      } catch {
        setError(i18n.t('agent.commandUnknown'))
        return false
      }
      if (useChatStore.getState().rewindingSessionIds.has(sessionId)) return false
      if (hostMode) {
        // 宿主模式：压缩由宿主的同一套编排执行，占位提示与结果都走事件回流
        try {
          const result = await agentClient.send({ type: 'manual.compact', sessionId, instructions: customInstructions })
          if (!result.ok) setError(hostRejectionText(result.error))
          else setError(null)
          return result.ok
        } catch {
          setError(i18n.t('agent.commandUnknown'))
          void agentClient.resync(sessionId)
          return false
        }
      }
      // 重入防护 + Agent 运行中忽略（避免与 ReAct 循环中途的消息状态冲突）
      if (useChatStore.getState().compactingSessionIds.has(sessionId) || getSessionAbortController(sessionId)) {
        setError(i18n.t('agent.compactBusy'))
        return false
      }
      if (!settings.baseUrl) {
        setError(i18n.t('agent.needBaseUrl'))
        return false
      }
      const activeProvider = settings.providers.find((p) => p.id === settings.activeProviderId)
      if (!settings.apiKey && requiresApiKey(settings.baseUrl, activeProvider?.presetId)) {
        setError(i18n.t('agent.needApiKey'))
        return false
      }

      const session = useChatStore.getState().sessions.find((s) => s.id === sessionId)
      const conversationMessages = session?.messages ?? []
      if (conversationMessages.length === 0) {
        setError(i18n.t('agent.compactUnavailable'))
        return false
      }

      const ctx = sessionContexts.get(sessionId)
      setError(null)
      useChatStore.getState().setCompacting(sessionId, true)

      // ── 压缩过程展示：插入"正在压缩上下文"占位消息（同自动压缩路径） ──
      const compactingId = makeId()
      addMessage(sessionId, {
        id: compactingId,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        _isCompacting: true,
      })
      void (async () => {
        try {
          const compactionResult = await compactConversation(
            conversationMessages,
            settings,
            ctx.readFiles,
            customInstructions?.trim() || undefined,
            'manual'
          )
          // Recompute the keep boundary (same logic as inside compactConversation)
          const keepStartIndex = findKeepBoundaryIndex(conversationMessages)
          const keptMessages = conversationMessages.slice(keepStartIndex)
          // 被压缩的历史消息（压缩点之前）——用户仍要在界面上看到它们，故保留但不发给 API
          const summarizedMessages = conversationMessages.slice(0, keepStartIndex)

          // 界面/DB 消息：完整保留全部历史，压缩组件（边界 + 摘要）插在压缩点位置。
          // 手动压缩不接续对话循环，无需构建 API 子集。
          const newMessages = [
            ...summarizedMessages,
            compactionResult.boundaryMessage,
            compactionResult.summaryMessage,
            ...keptMessages,
            ...compactionResult.fileAttachments,
          ]

          // Sync to store and DB（保留全部历史）
          if (!useChatStore.getState().sessions.some((current) => current.id === sessionId)) return
          compactSession(sessionId, newMessages, compactionResult.boundaryMessage.id)

          // Clear the read file state (it's now in file attachments)
          ctx.readFiles = new Map()
          // Reset the token tracker after compaction so stale usage cannot retrigger auto-compact.
          ctx.tokenTracker.reset()

          console.log(`[compact] Manually compacted: ${compactionResult.preCompactTokenCount} → ${compactionResult.postCompactTokenCount} tokens, ${compactionResult.boundaryMessage.compactMetadata?.messagesSummarized} messages summarized`)
        } catch (err) {
          console.error('[compact] Manual compaction failed:', err)
          // 失败：把"正在压缩"占位消息改为可见提示，避免残留空白占位
          updateMessage(sessionId, compactingId, {
            content: i18n.t('chat.compactFailed'),
            _isCompacting: false,
          })
        } finally {
          useChatStore.getState().setCompacting(sessionId, false)
          // 压缩期间入队的排队消息：压缩完成后（无论成败）继续自动发送
          scheduleQueuedFlush()
        }
      })()
      return true
    },
    [sessionId, settings, addMessage, updateMessage, compactSession]
  )

  /** 上下文用量统计（TitleBar 环形指示器面板）：
   *  总量与自动压缩判定同源（tokenTracker.getTokenCount），预算与阈值口径同 reactLoop 的 autoCompactThreshold。
   *  注意：先过滤为 API 实际发送的消息子集，压缩后旧历史不计入总量/细分。 */
  const getContextUsage = useCallback(
    (messages: Message[], budget: number): ContextUsageInfo => {
      // API 实际发送的消息子集（摘要 + 边界之后的消息）
      const apiMessages = getApiVisibleMessages(messages)
      // 空会话（无可发送消息）强制为 0：残留 lastUsage 会让空会话的指示器
      // 凭空显示上一场对话的用量弧
      const ctx = sessionContexts.get(sessionId)
      const total = apiMessages.length === 0 ? 0 : ctx.tokenTracker.getTokenCount(apiMessages)
      return computeContextUsage(apiMessages, total, budget, estimateTokensForText(SYSTEM_PROMPT))
    },
    [sessionId]
  )

  // 注册到模块级注册表（切换会话/卸载时清理），供 TitleBar 的上下文用量面板调用
  useEffect(() => {
    const entry: SessionAgentEntry = {
      manualCompact,
      getUsage: getContextUsage,
      listWorkflows: () => {
        const session = useChatStore.getState().sessions.find((item) => item.id === sessionId)
        return readWorkflowManagement(sessionId, session?.workingDir || session?.defaultWorkDir || '')
      },
      getSettings: () => makePorts().settings,
      manageWorkflow: (operation) => {
        const ports = makePorts()
        const ctx = sessionContexts.get(sessionId)
        const available = () => useChatStore.getState().sessions.some((session) => session.id === sessionId)
        const provider = settings.providers.find((item) => item.id === settings.activeProviderId)
        if ((operation.kind === 'launch' || operation.kind === 'resume' || operation.kind === 'amend') &&
            (!settings.baseUrl || (!settings.apiKey && requiresApiKey(settings.baseUrl, provider?.presetId)))) {
          return Promise.resolve({ ok: false, error: 'run-command-missing-settings' })
        }
        const session = useChatStore.getState().sessions.find((item) => item.id === sessionId)
        const workingDir = session?.workingDir || session?.defaultWorkDir || ctx.requestWorkingDir || ''
        return manageWorkflow(sessionId, workingDir, operation,
          (name, script, workingDir, saved) => approveManagedWorkflow(ports, name, script, workingDir, saved),
          (workingDir, key) => createManagedWorkflowHost(ports, ctx, workingDir, key, available),
          available)
      },
    }
    const entries = sessionAgentRegistry.get(sessionId) ?? new Set<SessionAgentEntry>()
    entries.add(entry)
    sessionAgentRegistry.set(sessionId, entries)
    return () => {
      entries.delete(entry)
      if (!entries.size) sessionAgentRegistry.delete(sessionId)
    }
  }, [sessionId, manualCompact, getContextUsage, makePorts, settings])

  // ── v2 后台工作流：空闲唤醒 ──
  // 工作流在会话空闲时 settle → ctx.requestWake() → 这里发起一次「无用户消息的续跑」：
  // initialMessages 用现有会话消息，run 的迭代顶部 drain 会把通知队列注入模型，
  // 模型向用户总结工作流结果。运行中 settle 的通知不唤醒（活跃 run 的下一轮迭代顶
  // 自然消费）；主进程宿主在 agent-host 的 buildPorts 里装配同语义的 wakeIdleSession，
  // 两种宿主模式都不再出现「跑完没反应」。
  const wakeSession = useCallback(async (): Promise<void> => {
    const state = useChatStore.getState()
    if (!state.sessions.some((s) => s.id === sessionId)) return
    if (queuedSendInFlight.has(sessionId) || state.queuedMessages[sessionId]?.length) return
    if (state.streamingSessionIds.has(sessionId)) return
    if (getSessionAbortController(sessionId)) return
    if (state.compactingSessionIds.has(sessionId)) return
    if (state.rewindingSessionIds.has(sessionId)) return
    const ctx = sessionContexts.get(sessionId)
    if (ctx.pendingSubagentNotifications.length === 0) return
    // 模式与配置守卫与 sendMessage 同口径；任一不满足时通知静留队列，等下条消息
    if ((await agentClient.ensureMode()) !== 'renderer') return
    if (!settings.baseUrl) return
    const activeProvider = settings.providers.find((p) => p.id === settings.activeProviderId)
    if (!settings.apiKey && requiresApiKey(settings.baseUrl, activeProvider?.presetId)) return
    // await 之后重查一次：模式询问的间隙里用户可能刚好发出新消息
    const recheck = useChatStore.getState()
    if (queuedSendInFlight.has(sessionId) || recheck.queuedMessages[sessionId]?.length) return
    if (recheck.streamingSessionIds.has(sessionId) || getSessionAbortController(sessionId)) return
    if (recheck.compactingSessionIds.has(sessionId)) return
    if (recheck.rewindingSessionIds.has(sessionId)) return
    if (ctx.pendingSubagentNotifications.length === 0) return
    const currentSession = recheck.sessions.find((s) => s.id === sessionId)
    if (!currentSession) return

    const controller = new AbortController()
    setSessionAbortController(sessionId, controller)
    applySessionProjectRunContext(ctx, currentSession, sessionId)
    ctx.sessionTitle = currentSession.title
    ctx.activeTaskMode = null
    setStreaming(true, sessionId)
    setSessionStatus(sessionId, 'working')
    let completed = false
    try {
      await runReactLoop(makePorts(), ctx, currentSession.messages, controller, undefined, undefined)
      completed = !controller.signal.aborted
    } catch {
      // 唤醒轮失败不打扰用户：通知留在队列，随下一条用户消息注入
    } finally {
      ctx.requestWorkingDir = undefined
      ctx.requestAdditionalDirectories = undefined
      ctx.activeTaskMode = null
      if (getSessionAbortController(sessionId) === controller) setSessionAbortController(sessionId, null)
      useChatStore.getState().setStreaming(false, sessionId)
      const cur = useChatStore.getState().sessionStatus[sessionId]
      if (cur === 'working') {
        setSessionStatus(sessionId, null)
        notifyIfNotViewing(sessionId, 'done')
      }
      if (completed) {
        if (useChatStore.getState().queuedMessages[sessionId]?.length) scheduleQueuedFlush()
        else if (ctx.pendingSubagentNotifications.length > 0) ctx.requestWake?.()
      }
    }
  }, [sessionId, settings, makePorts, setStreaming, setSessionStatus, scheduleQueuedFlush])

  // 多个界面可共用会话，卸载时只回收当前界面的唤醒入口。
  useEffect(() => {
    const ctx = sessionContexts.get(sessionId)
    const unregister = ctx.registerWakeListener(() => { void wakeSession() })
    if (ctx.pendingSubagentNotifications.length > 0) void wakeSession()
    return unregister
  }, [sessionId, wakeSession])

  // ── v2 工作流 journal 水合 ──
  // 启动时读一次：running 的一律改判 aborted（进程没了工作流就没了，本期不做续跑，
  // 但卡片不能永远空转），并按 assistantMessageId 把消息里卡在 running 的尾巴补成终态。
  // 终态快照不回灌 store——settle 时的尾巴更新已落库，这里只修崩溃留下的残局。
  useEffect(() => {
    if (isCloudRemoteMode()) return
    let cancelled = false
    void (async () => {
      try {
        if (await agentClient.ensureMode() === 'main') return
        const entries = (await ipc.workflowJournalList()) as Array<{
          runId: string; sessionId: string; toolCallId?: string; assistantMessageId?: string
          name: string; status: string; payload: unknown; savedAt: number
        }>
        for (const entry of entries) {
          if (cancelled) return
          if (entry.status !== 'running' || getWorkflowRun(entry.runId)) continue
          const run = entry.payload as WorkflowRun
          const interrupted: WorkflowRun = {
            ...run,
            status: 'aborted',
            error: run.error ?? i18n.t('agent.workflowInterrupted'),
            endedAt: run.endedAt ?? Date.now(),
            pendingInputs: undefined,
            steps: (run.steps ?? []).map((s) =>
              s.status === 'running' ? { ...s, status: 'aborted' as const, endedAt: s.endedAt ?? Date.now() } : s),
          }
          if (entry.assistantMessageId && entry.toolCallId) {
            const session = useChatStore.getState().sessions.find((s) => s.id === entry.sessionId)
            const message = session?.messages.find((m) => m.id === entry.assistantMessageId)
            const tail = message?.toolResults?.find((r) => r.toolCallId === entry.toolCallId)
            if (tail && message?.toolResults && parseWorkflowRunTail(tail.content).run?.status === 'running') {
              useChatStore.getState().updateMessage(entry.sessionId, entry.assistantMessageId, {
                toolResults: message.toolResults.map((r) =>
                  r.toolCallId === entry.toolCallId
                    ? { ...r, content: formatWorkflowRunReport(interrupted) + encodeWorkflowRunTail(interrupted) }
                    : r),
              })
            }
          }
          // journal 回写改判结果，避免下次启动重复修
          void ipc.workflowJournalPut({
            runId: entry.runId, sessionId: entry.sessionId, toolCallId: entry.toolCallId,
            assistantMessageId: entry.assistantMessageId, name: entry.name,
            status: interrupted.status, payload: interrupted, savedAt: Date.now(),
          }).catch(() => { /* 恢复面写不进去就放弃，消息尾巴已经补过 */ })
        }
      } catch {
        // WebUI（403）或目录不存在：没有恢复面可用，静默跳过
      }
    })()
    return () => { cancelled = true }
  }, [])

  const abort = useCallback(async (): Promise<boolean> => {
    if (isCloudRemoteMode() && getRemoteConnection().state !== 'connected') return false
    const state = useChatStore.getState()
    if (state.stoppingSessionIds.has(sessionId)) return false
    state.setStopping(sessionId, true)
    try {
      if ((await agentClient.ensureMode()) !== 'main') {
        abortRendererSession(sessionId)
        setError(null)
        return true
      }
      const result = await agentClient.send({ type: 'abort', sessionId })
      if (!result.ok) {
        setError(i18n.t('agent.stopFailed'))
        void agentClient.resync(sessionId)
        return false
      }
      if (!isCloudRemoteMode()) void ipc.cancelSessionCommands(sessionId).catch(() => undefined)
      useInteractiveStore.getState().cancelQuestion(sessionId)
      setError(null)
      return true
    } catch {
      setError(i18n.t('agent.commandUnknown'))
      void agentClient.resync(sessionId)
      return false
    } finally {
      useChatStore.getState().setStopping(sessionId, false)
    }
  }, [sessionId])

  return { sendMessage, abort, manualCompact, isCompacting, isStopping, error, sendQueuedNow, requestQueuedFlush: scheduleQueuedFlush }
}

/** 把会话所属项目的绑定 cwd 与其他源目录登记到本次运行的 SessionContext */
function applySessionProjectRunContext(ctx: SessionContext, session: import('../types/agent').Session | undefined, sessionId: string): void {
  void useProjectStore.getState().init().then(() => {
    const project = findSessionProject(session?.projectId)
    if (!project || ctx.requestWorkingDir === undefined) return
    const resolved = resolveSessionProjectContext(project, session ?? {})
    if (resolved.additionalDirectories.length > 0) ctx.requestAdditionalDirectories = resolved.additionalDirectories
  }).catch(() => undefined)
  const project = findSessionProject(session?.projectId)
  const resolved = resolveSessionProjectContext(project, session ?? {})
  ctx.requestWorkingDir = resolved.workingDir || session?.defaultWorkDir || ''
  ctx.requestAdditionalDirectories = resolved.additionalDirectories
  if (session && !session.workingDir && resolved.workingDir) {
    useChatStore.setState((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, workingDir: resolved.workingDir } : s)),
    }))
  }
}
