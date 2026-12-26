/**
 * AgentHost（批次 B · P3）：ReAct 编排移入 Electron 主进程。
 *
 * 解决的问题：渲染层崩溃 / F5 / 关窗到托盘不再终止任务；UI 退化为视图 + 指令下发器。
 * 宿主在运行期独占消息落库（双写必然造成状态错位），渲染层靠事件流归并视图。
 *
 * 三条红线：
 * 1. 权限 fail-closed——挂起等回执，超时或无可用窗口一律拒绝，UI 离线绝不能成为放行条件；
 * 2. 事件带单调 seq 入每会话环形缓冲（上限 500），缺口按 sinceSeq 补发，溢出改发 resync
 *    让渲染层整会话重拉，绝不"补不出来就当没发生"；
 * 3. 运行模式开关默认 renderer，P6 才切 main——一条环境变量即可回滚整条路径。
 *
 * electron 的 app 只在函数内取（require）：本模块要能被 vitest 在 node 环境下加载。
 */
import { app, ipcMain } from 'electron'
import { callKnowledge } from './knowledge-client'
import { parseKnowledgeBaseIds } from '../src/types/knowledge'
import type { BrowserWindow } from 'electron'
import os from 'os'
import fs from 'fs/promises'
import path from 'path'
import { abortChatStream, startChatStream, type ApiConnConfig } from './api-proxy'
import { handlerRegistry } from './webui-server'
import type { ChatStore } from './db'
import { ipc, setIpcHostBridge } from '../src/lib/ipc-client'
import { toolRegistry } from '../src/lib/tool-registry'
import { findAgent } from '../src/lib/agent-registry'
import { buildMemoryPrompt, MAX_MEMORY_BYTES, MAX_MEMORY_LINES } from '../src/lib/memory'
import { compactConversation, findKeepBoundaryIndex } from '../src/lib/compact'
import { normalizeHarnessMode } from '../src/lib/harness-modes'
import { buildPermissionPreview, formatPermissionAuditContent, type PermissionDecision } from '../src/lib/permission-preview'
import i18n from '../src/i18n'
import { approveManagedWorkflow, createManagedWorkflowHost, makeId, runReactLoop } from '../src/agent-core/loop'
import { SessionContextStore, abortSessionSubagents, abortSubagentLocal, steerSubagentLocal } from '../src/agent-core/session-context'
import { getProjectService } from './project-store'
import { resolveSessionProjectContext } from '../src/lib/project-model'
import { createSeqCounter } from '../src/agent-core/protocol'
import type { AgentCommand, AgentCommandResult, AgentEvent, AgentSnapshot } from '../src/agent-core/protocol'
import type { AgentPermissionRequest, AgentPorts, AgentSettings, PermissionApproval } from '../src/agent-core/ports'
import type { MessageRow, SessionRow } from '../src/types/ipc'
import { deriveSessionTitle, mapMessageRows, messageRewindPatch, messageToRow, messageUpdateArgs, NEW_SESSION_TITLE } from '../src/lib/chat-row'
import type { Message, RewindScope, Session, SubAgentRun, TodoItem, TokenUsage } from '../src/types/agent'
import { buildRewindPlan, isRewindableUserMessage } from '../src/lib/rewind'
import { buildRewindIo, executeRewind } from '../src/lib/rewind-service'
import { saveFileMutation } from '../src/lib/checkpoint-recorder'
import { abortWorkflowRunsForSession, getWorkflowRun, listRunningWorkflowRuns, stopWorkflowRun } from '../src/lib/workflow-runtime'
import { manageWorkflow, readWorkflowManagement } from '../src/lib/workflow-tools'
import { getWorkflowJournal } from './workflow-journal'
import type { QueuedMessageItem } from '../src/stores/chat-store'
import type { RemotePrincipal } from '../src/remote/protocol'
import { assertRemoteActive, resolveRemoteWorkspacePath } from './remote-host-dispatcher'
import { workspaceTargets } from './workspace-targets'
import { assertCapability, targetCapabilities } from '../src/agent-core/workspace-target'
import type { AgentWorkspacePort } from '../src/agent-core/ports'
import { emitDesktopSessionHook, emitDesktopSessionHookBeforeTool } from './session-hook-host'
import { getState as getJouleState } from './joule-account'
import { canUseAdvisorProvider, createAdvisorModelPort, type AdvisorSelection } from '../src/lib/advisor-provider'
import { AdvisorError } from '../src/agent-core/advisor'
import { canSelectJouleModel } from '../src/lib/joule-models'

/** 审批挂起上限（计划 §3.3）：超时即拒绝 */
const PERMISSION_TIMEOUT_MS = 120_000
/** 提问挂起上限：用户不答时让本轮收尾，而不是永久占着 run */
const QUESTION_TIMEOUT_MS = 600_000
const EVENT_RING_LIMIT = 500
/** 环溢出触发的 resync 合并窗口：溢出会连续发生（环就卡在上限上），
 *  每事件发一次等于让渲染层每帧整会话重拉一次 */
const RESYNC_COALESCE_MS = 1_000
/** 渲染层尚未升级为带快照的薄客户端时，main 模式受理 run 会明确拒绝而不是猜配置 */
const MISSING_SETTINGS = 'run-command-missing-settings'
/** Legacy folder-scoped devices retain their original, smaller tool grant. */
const PAIRED_REMOTE_TOOLS = new Set([
  'read_file', 'read_image', 'write_file', 'search_replace', 'list_dir', 'search_files', 'search_content',
  'execute_command', 'web_search', 'web_fetch', 'question', 'todowrite',
])

export type AgentHostMode = 'main' | 'renderer'
let runtimeAgentHostMode: AgentHostMode | null = null

/** Public remote access requires a single host engine for local and remote views. */
export function setRuntimeAgentHostMode(mode: AgentHostMode | null): void {
  runtimeAgentHostMode = mode
}

export interface AgentCommandMeta {
  remote?: boolean
  wake?: boolean
  /** Set by the IPC handler after validating the sender and its main frame. */
  localDesktop?: boolean
  suppressSessionHooks?: boolean
  advisorSelection?: AdvisorSelection
  /** Constructed only by the paired desktop connection, never read from command JSON. */
  pairedRemote?: RemotePrincipal
  /** Resolved by the paired dispatcher using host credentials; never deserialized from browser JSON. */
  trustedRemoteSettings?: AgentSettings
}

/**
 * 运行模式：环境变量优先（回滚演练与调试用），其次用户 KV，默认 renderer。
 * P3~P5 期间恒为 renderer，P6 才把默认值切到 main。
 */
export function resolveAgentHostMode(): AgentHostMode {
  if (runtimeAgentHostMode) return runtimeAgentHostMode
  const fromEnv = String(process.env.CLERKBOX_AGENT_HOST || '').trim().toLowerCase()
  if (fromEnv === 'main' || fromEnv === 'renderer') return fromEnv
  try {
    const handler = handlerRegistry.get('kvGet')
    const raw = handler ? handler(null, 'agentHostMode') : null
    if (raw === 'main' || raw === '"main"') return 'main'
  } catch {
    /* KV 尚未就绪：按默认值走 */
  }
  return 'renderer'
}

/** 宿主模式安装：让渲染层那套 ipc 调用面在主进程原地生效（直调 handler，零 IPC 往返） */
export function installAgentHostBridge(): void {
  setIpcHostBridge({
    async invoke<T>(method: string, args: unknown[]): Promise<T> {
      const handler = handlerRegistry.get(method)
      if (!handler) throw new Error(`agent-host: unknown handler '${method}'`)
      return (await handler(null, ...args)) as T
    },
    startChatStream: (cfg, body, requestId, emit) => {
      startChatStream(cfg, body, requestId, (payload) => emit(payload as never), 'host')
    },
    abortChatStream: (requestId) => abortChatStream(requestId),
  })
}

type RunStatus = 'idle' | 'working' | 'awaiting'

/**
 * 主进程原生的模型流端口：直调 api-proxy 的 startChatStream，与 apiChatStream handler
 * 是同一条实现，零 IPC。
 *
 * 为什么不能用渲染层的 openChatStream：那条路靠 ipcRenderer 订阅 'apiChunk' 事件收分片——
 * 这段代码跑在主进程时订阅两侧都不成立（invoke 能通是因为宿主桥直调 handlerRegistry，
 * 但事件永远只推给窗口），于是流静默挂死：占位的 assistant 消息 0 字节、run 永不收尾。
 * bot 是第一个在 main 宿主里跑模型的角色（P6 前桌面端都是 renderer 宿主），所以只在
 * 微信遥控链路上暴露。internal 的请求超时与空闲超时都由 startChatStream 自带。
 */
function hostModelStream(
  cfg: { baseUrl: string; apiKey: string; apiCompat: ApiConnConfig['apiCompat'] },
  body: unknown,
  signal: AbortSignal
): Promise<AsyncIterable<string>> {
  type ChunkPayload = { chunk?: string; done?: boolean; error?: string }
  const queue: ChunkPayload[] = []
  let waiter: (() => void) | null = null
  const enqueue = (payload: ChunkPayload) => {
    queue.push(payload)
    const wake = waiter
    waiter = null
    wake?.()
  }
  const requestId = `host-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  startChatStream(cfg as ApiConnConfig, body, requestId, enqueue, 'host')

  const onAbort = () => {
    abortChatStream(requestId)
    enqueue({ done: true })
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })

  return Promise.resolve({
    async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          if (queue.length === 0) {
            if (signal.aborted) return
            await new Promise<void>((resolve) => { waiter = resolve })
            continue
          }
          const payload = queue.shift()!
          if (payload.error) throw new Error(payload.error)
          if (payload.done) return
          if (payload.chunk) yield payload.chunk
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
  })
}

/** 消息集合是否一致（按 id 与顺序）：压缩提交前用它复核开头那份快照有没有过期 */
function sameMessageSet(a: Message[], b: Message[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id) return false
  }
  return true
}

interface HostSession {
  sessionId: string
  advisorSelection?: AdvisorSelection
  seq: ReturnType<typeof createSeqCounter>
  ring: { seq: number; event: AgentEvent }[]
  /** 上一次因环溢出广播 resync 的时刻（合并窗口用） */
  lastResyncAt: number
  run?: { runId: string; controller: AbortController; startedAt: number; origin: AgentCommandMeta }
  status: RunStatus
  error?: string
  queue: QueuedMessageItem[]
  /** Queue admission can await remote path checks; reserve the head before yielding. */
  flushing?: boolean
  queueOrigins: Map<string, AgentCommandMeta>
  /** 近期入队身份：回执丢失后重复确认同一条不能重复执行。 */
  receivedQueueIds: Set<string>
  pendingPermissions: Map<string, {
    /** 回给 loop 的审批结果：带范围，loop 才知道要不要记会话级放行 */
    resolve: (v: PermissionApproval) => void
    timer: NodeJS.Timeout
    event: AgentEvent
    /** 审批原文：留痕与「本会话允许」都要用它，光有渲染好的 preview 字符串不够 */
    request: AgentPermissionRequest
    grantKey: string
    /** 挂起起点：IM 侧续时会话用它算总上限，不能让一条没人答的审批无限期占着 run */
    requestedAt: number
  }>
  /** 会话级放行集合（grantKey）：批过一次就不再打扰，无人看管的后台 run 也不会卡到超时 */
  sessionGrants: Set<string>
  pendingQuestions: Map<string, { resolve: (v: Record<string, string[]>) => void; timer: NodeJS.Timeout; event: AgentEvent }>
  /** 运行期由宿主持有、靠事件回流渲染层的会话状态 */
  todos: TodoItem[]
  goal: Record<string, unknown> | null
  subRuns: Map<string, SubAgentRun>
  /** 运行期消息镜像：StorePort 的 updateMessage 只有 id，需要回查原消息 */
  messages: Map<string, Message>
  lastUsage?: TokenUsage
  /** 手动压缩进行中：与 run 共用同一把会话锁，压缩期间的新任务只能排队 */
  compacting?: boolean
  /** 撤回受理时同步占锁；读库、文件恢复与截断期间禁止新的运行或压缩写入。 */
  rewinding?: boolean
  /** run 收尾不等于异步落库已完成，撤回必须等这些写入结清后再取历史。 */
  pendingWrites: Set<Promise<void>>
  /** 会话已被删除：此后所有写入与事件都必须停手，否则会凭空把会话复活 */
  dropped?: boolean
  desktopHookWorkingDir?: string
}

function updateAdvisorSelection(session: HostSession, selection: AdvisorSelection | null): void {
  if (!selection || typeof selection.providerId !== 'string' || !selection.providerId ||
      typeof selection.modelId !== 'string' || !selection.modelId) {
    session.advisorSelection = undefined
    return
  }
  const current = session.advisorSelection
  if (current?.providerId === selection.providerId && current.modelId === selection.modelId) return
  session.advisorSelection = { providerId: selection.providerId, modelId: selection.modelId }
}

/** getSession 端口是同步签名，宿主侧用这份缓存承载异步读到的会话字段（工作目录 / harness 等） */
const sessionCache = new Map<string, Session | undefined>()

export class AgentSessionManager {
  private readonly sessions = new Map<string, HostSession>()
  private readonly droppedSessions = new Set<string>()
  private readonly contexts = new SessionContextStore()
  /** 宿主不读渲染层的 zustand persist（localStorage），故设置与技能目录靠首次 run 下发后复用 */
  private readonly snapshots = new Map<string, Extract<AgentCommand, { type: 'run' }>>()
  private readonly snapshotOrigins = new Map<string, AgentCommandMeta>()
  private remoteApprovalProbe: () => boolean = () => false
  /**
   * 最近一次「本地窗口」run 实际生效的设置快照（跨会话）。
   *
   * 为什么需要它：IM bot 自己从不携带凭据（否则等于让聊天对端指定上游地址与 Key），
   * 而它新建的会话从来没有本会话快照，于是「桌面无数对话、手机上第一次发任务」必然撞空。
   * 取全局最近一份本地快照是这里唯一诚实的来源——它一定是用户自己在界面上配过并跑过的。
   * 只在 !meta.remote 时读写，远程路径一律不看这份，所以不存在「远程换来一个别的上游」。
   */
  private lastLocalSettings?: AgentSettings

  constructor(private readonly store: ChatStore) {}

  private session(sessionId: string): HostSession {
    let s = this.sessions.get(sessionId)
    if (!s) {
      s = {
        sessionId,
        seq: createSeqCounter(),
        ring: [],
        lastResyncAt: 0,
        status: 'idle',
        queue: [],
        queueOrigins: new Map(),
        receivedQueueIds: new Set(),
        pendingPermissions: new Map(),
        sessionGrants: new Set(),
        pendingQuestions: new Map(),
        todos: [],
        goal: null,
        subRuns: new Map(),
        messages: new Map(),
        pendingWrites: new Set(),
      }
      this.sessions.set(sessionId, s)
    }
    return s
  }

  /**
   * 入环 + 广播。
   * 溢出分支曾经把触发事件留在环里却只广播 resync，而环被裁后长度恰好等于上限，
   * 于是此后每一个事件都「溢出」——真事件再也不发，渲染层只收到一串 resync；
   * 一段 30s 的流式回答（约 20 事件/秒）就能长期卡进这个状态。
   * 现在：事件无条件广播，裁剪只在合并窗口外发一次 resync 让渲染层整会话重拉。
   */
  private emit(s: HostSession, event: AgentEvent): void {
    // 会话已删：事件再发出去就是渲染层凭空重建一个已被用户删掉的会话
    if (s.dropped) return
    const seq = s.seq.next()
    s.ring.push({ seq, event })
    this.broadcast({ seq, event })
    const trimmed = s.ring.length - EVENT_RING_LIMIT
    if (trimmed <= 0) return
    s.ring.splice(0, trimmed)
    const now = Date.now()
    if (now - s.lastResyncAt < RESYNC_COALESCE_MS) return
    s.lastResyncAt = now
    this.pushAndBroadcast(s, { type: 'resync', sessionId: s.sessionId, reason: 'ring-overflow' })
  }

  private pushAndBroadcast(s: HostSession, event: AgentEvent): void {
    const seq = s.seq.next()
    s.ring.push({ seq, event })
    this.broadcast({ seq, event })
  }

  private broadcast(payload: { seq: number; event: AgentEvent }): void {
    for (const win of liveWindows()) {
      try {
        win.webContents.send('agent:event', payload)
      } catch {
        /* 窗口正在销毁：事件仍在环里，重连按 sinceSeq 补发 */
      }
    }
    // WebUI 远程订阅者（SSE）：与本地窗口同源同序，客户端侧靠 seq 去重与补发
    for (const sink of eventSinks) {
      try {
        sink(payload)
      } catch {
        /* 某个远程连接正在断开 */
      }
    }
  }

  private hasLiveWindow(): boolean {
    return liveWindows().length > 0
  }

  private async loadMessages(sessionId: string): Promise<Message[]> {
    return mapMessageRows((await this.store.getMessages(sessionId)) as unknown as MessageRow[])
  }

  private trackWrite(s: HostSession, write: Promise<unknown>, label: string): void {
    const pending = write.then(() => undefined, (err) => {
      console.error(`[agent-host] ${label} failed:`, err)
    }).finally(() => s.pendingWrites.delete(pending))
    s.pendingWrites.add(pending)
  }

  /** 与渲染层 createEmptySession 同一口径：老行缺 default_work_dir 时按创建时间确定性回填 */
  private static backfillDefaultWorkDir(row: SessionRow): string {
    const home = os.homedir()
    const d = new Date(row.created_at)
    const pad = (n: number) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    return process.platform === 'win32' ? `${home}\\clerkbox-work\\${stamp}` : `${home}/clerkbox-work/${stamp}`
  }

  private async refreshSession(sessionId: string): Promise<Session | undefined> {
    const rows = (await this.store.getAllSessions()) as unknown as SessionRow[]
    const row = rows.find((r) => r.id === sessionId)
    if (!row) {
      sessionCache.set(sessionId, undefined)
      return undefined
    }
    const session: Session = {
      id: row.id,
      title: row.title,
      messages: [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      harnessMode: normalizeHarnessMode(row.harness_mode),
      projectId: row.project_id ?? null,
      workingDir: row.working_dir || undefined,
      defaultWorkDir: row.default_work_dir || AgentSessionManager.backfillDefaultWorkDir(row),
    }
    sessionCache.set(sessionId, session)
    return session
  }

  /** 宿主独占运行期写入：先落库再广播，渲染层看到的消息都已持久 */
  private persistMessage(s: HostSession, message: Message): void {
    // 会话已删：迟到的写入会重建用户已经删掉的会话与消息
    if (s.dropped) return
    s.messages.set(message.id, message)
    this.trackWrite(s, this.store.addMessage(messageToRow(message, s.sessionId) as never), 'addMessage')
    // 首条用户消息定标题：本地路径由渲染层做同一件事，宿主模式必须宿主自己来做，
    // 否则无人看管跑完的后台会话会全留成「新会话」。标题规则与渲染层共用一个函数。
    if (message.role === 'user') {
      const cached = sessionCache.get(s.sessionId)
      if (cached && cached.title === NEW_SESSION_TITLE) {
        cached.title = deriveSessionTitle(message.content)
        void this.store.updateSessionTitle(s.sessionId, cached.title, Date.now()).catch((err) => {
          console.error('[agent-host] updateSessionTitle failed:', err)
        })
      }
    }
    this.emit(s, { type: 'message.added', sessionId: s.sessionId, message })
  }

  /**
   * 空闲唤醒（主进程宿主版）：后台子代理/工作流 settle 后由 ctx.requestWake 触发。
   *
   * 与渲染层 wakeSession 同语义但更轻——复用 startRun 的 wake 分支（不落 user 消息、
   * 以现有历史起步），把守卫放在这里：正在跑 / 通知队列为空 / 无设置快照一律不唤醒。
   * 唤醒轮失败也不打扰用户：通知留在队列，随下一条用户消息注入。
   */
  private wakeIdleSession(s: HostSession): void {
    if (s.dropped || s.rewinding || s.compacting) return
    if (s.flushing || s.queue.length > 0) { void this.flushQueue(s); return }
    const ctx = this.contexts.get(s.sessionId)
    if (s.run || ctx.pendingSubagentNotifications.length === 0) return
    const cmd = this.snapshots.get(s.sessionId)
    if (!cmd?.settings) return
    void this.startRun(s, { ...cmd, content: '' }, { ...this.snapshotOrigins.get(s.sessionId), wake: true }).catch(() => undefined)
  }

  /**
   * 会话的工作区目标端口：任务在哪里运行。
   *
   * 与设备配对无关——配对决定谁操控宿主，这里决定文件/shell/终端/Git 落在哪个目标上。
   * 未登记目标时是本机目标，行为与改动前一致。
   */
  private workspacePort(sessionId: string): AgentWorkspacePort {
    const targetId = workspaceTargets.sessionTarget(sessionId)
    const target = targetId ? workspaceTargets.require(targetId) : workspaceTargets.local()
    return {
      target,
      linkState: workspaceTargets.linkState(target.id),
      capabilities: () => targetCapabilities(target),
      assertCapability: (capability) => assertCapability(target, capability),
    }
  }

  private buildPorts(s: HostSession, cmd: Extract<AgentCommand, { type: 'run' }>, settings: AgentSettings, origin = s.run?.origin): AgentPorts {
    const sessionId = s.sessionId
    const ctx = this.contexts.get(sessionId)
    const workspace = this.workspacePort(sessionId)
    const knowledgeBaseIds = origin?.localDesktop && !origin.remote && !origin.pairedRemote && !origin.wake
      && workspace.target.kind === 'local' && !sessionCache.get(sessionId)?.kind
      ? parseKnowledgeBaseIds(cmd.knowledgeBaseIds) : []
    // 唤醒入口常驻：ctx 是会话级单例，后台任务可能在两轮 run 之间 settle
    ctx.requestWake = () => this.wakeIdleSession(s)

    return {
      sessionId,
      settings,
      ...(knowledgeBaseIds.length ? { searchKnowledge: async (query: string) => {
        if (this.workspacePort(sessionId).target.kind !== 'local') return []
        return callKnowledge(app.getPath('userData'), 'search', knowledgeBaseIds, query)
      } } : {}),
      model: {
        stream: (body, signal) => hostModelStream(
          {
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            apiCompat: settings.apiCompat || 'openai',
          },
          body,
          signal
        ),
      },
      tools: {
        definitions: (harnessMode, allowBackgroundCommands) => {
          const definitions = toolRegistry.getDefinitionsForMode(harnessMode, allowBackgroundCommands)
          return origin?.pairedRemote && origin.pairedRemote.scope !== 'desktop'
            ? definitions.filter((tool) => PAIRED_REMOTE_TOOLS.has(tool.name))
            : definitions
        },
        execute: async (name, args, toolCtx) => {
          const principal = origin?.pairedRemote
          if (principal) {
            assertRemoteActive(principal)
            if (!principal.control) throw new Error('remote-control-disabled')
            if (principal.scope !== 'desktop') {
              if (name === 'search_memory' || name === 'save_memory') throw new Error('remote-global-memory-disabled')
              if (name.startsWith('app_')) throw new Error('remote-app-management-disabled')
              if (!PAIRED_REMOTE_TOOLS.has(name)) throw new Error('remote-tool-unavailable')
            }
            // A model-generated path must obey the same workspace boundary as direct file requests.
            // Shell remains an explicitly approved local tool, not an OS filesystem sandbox.
            for (const key of ['path', 'cwd', 'workingDir', 'directory', 'file_path']) {
              if (typeof args[key] === 'string') await resolveRemoteWorkspacePath(principal, args[key] as string, true)
            }
          }
          return toolRegistry.execute(name, args, toolCtx)
        },
        findAgent: (agentType, workingDir) => origin?.pairedRemote && origin.pairedRemote.scope !== 'desktop' ? Promise.resolve(null) : findAgent(agentType, workingDir),
      },
      store: {
        getSession: () => sessionCache.get(sessionId),
        addMessage: (_sid, message) => this.persistMessage(s, message),
        updateMessage: (_sid, msgId, updates) => {
          if (s.dropped) return
          const prev = s.messages.get(msgId)
          let deltaText: string | null = null
          if (prev) {
            const next = { ...prev, ...updates }
            s.messages.set(msgId, next)
            // 落库参数走 chat-row 的同一份编码：手抄一份列顺序正是这个模块要避免的漂移
            this.trackWrite(s, this.store.updateMessage(...messageUpdateArgs(next)), 'updateMessage')
            // 回滚快照三列不在这份编码里（dbUpdateMessage 是位置参数签名），走增量补丁通道
            const patch = messageRewindPatch(next)
            if (patch) {
              this.trackWrite(s, this.store.patchMessage(msgId, patch as never), 'patchMessage(rewind)')
            }
            // 流式正文改走 stream.delta：updateMessage 携带的是「已累计的全文」，
            // 按 20fps 把全文跨进程推一遍是 O(n²) 的字节量（4000 字回答能推到兆级）。
            // 只有纯正文、且确为前缀延长时才发增量；其余（思考块、收尾覆盖、改写）仍走全量，
            // 漏帧由 resync 兜底。
            const content = updates.content
            if (
              Object.keys(updates).length === 1 &&
              typeof content === 'string' &&
              content.length > prev.content.length &&
              content.startsWith(prev.content)
            ) {
              deltaText = content.slice(prev.content.length)
            }
          }
          if (deltaText !== null) {
            this.emit(s, { type: 'stream.delta', sessionId, messageId: msgId, text: deltaText })
            return
          }
          this.emit(s, { type: 'message.updated', sessionId, messageId: msgId, updates })
        },
        setStatus: (_sid, status) => {
          // SessionStatus 是渲染层的三态；宿主只关心运行态与错误串
          if (status === 'working') s.status = 'working'
          else if (status === 'confirm-danger') s.status = 'awaiting'
          else s.status = 'idle'
          this.emit(s, { type: 'run.status', sessionId, status: s.status, error: s.error })
        },
        compact: (_sid, messages, boundaryMessageId) => {
          if (s.dropped) return
          this.trackWrite(s, this.store.compactMessages(sessionId, messages.map((m) => messageToRow(m, sessionId)) as never), 'compact')
          s.messages = new Map(messages.map((m) => [m.id, m]))
          ctx.readFiles = new Map()
          // 原子重写整段历史：逐条广播既贵又易错，让渲染层整会话重拉。
          this.emit(s, { type: 'resync', sessionId, reason: `compacted:${boundaryMessageId}` })
        },
      },
      permission: {
        confirm: (request, signal) => this.requestPermission(s, request, settings.approvalMode, origin?.pairedRemote, signal),
      },
      ui: {
        askQuestion: (_sid, questions) => this.requestQuestion(s, questions),
        setTodos: (_sid, items) => {
          s.todos = items
          this.emit(s, { type: 'todos.updated', sessionId, items })
        },
        notify: (_sid, kind, message) => {
          console.log(`[agent-host][notify] ${kind}: ${message ?? ''}`)
          this.emit(s, { type: 'notify', sessionId, kind, message })
        },
        // 上下文用量指示器的 ContextUsageInfo 需要分类明细（渲染层由 tokenTracker + 消息算得）。
        // P3 先在宿主留档，P4 决定是随快照取回还是在事件里带上，避免此处造出对不上的数字。
        recordUsage: (entry) => {
          if (entry.kind !== 'advisor') s.lastUsage = entry.usage
        },
        agentMemoryCapture: async (payload) => {
          if (origin?.pairedRemote && origin.pairedRemote.scope !== 'desktop') return
          await ipc.agentMemoryCapture(payload)
        },
        addSubAgentRun: (_sid, run) => {
          s.subRuns.set(run.id, run)
          this.emit(s, { type: 'subagent.updated', sessionId, run })
        },
        appendSubAgentMessage: (_sid, runId, msg) => {
          const run = s.subRuns.get(runId)
          if (!run) return
          // 消息级增量事件：整 run 重发的字节量随消息数平方增长，会挤爆事件环触发
          // 全量 resync（旧实现的 O(n²) 镜像）。run 级状态补丁才走 subagent.updated。
          s.subRuns.set(runId, { ...run, messages: [...run.messages, msg] })
          this.emit(s, { type: 'subagent.message.appended', sessionId, runId, message: msg })
        },
        updateSubAgentMessage: (_sid, runId, msgId, updates) => {
          const run = s.subRuns.get(runId)
          if (!run) return
          s.subRuns.set(runId, { ...run, messages: run.messages.map((m) => (m.id === msgId ? { ...m, ...updates } : m)) })
          this.emit(s, { type: 'subagent.message.updated', sessionId, runId, messageId: msgId, updates })
        },
        completeSubAgentRun: (_sid, runId, result) => this.patchSubRun(s, runId, { status: 'completed', result, finishedAt: Date.now() }),
        abortSubAgentRun: (_sid, runId) => this.patchSubRun(s, runId, { status: 'aborted', finishedAt: Date.now() }),
        failSubAgentRun: (_sid, runId, error) => this.patchSubRun(s, runId, { status: 'failed', error, finishedAt: Date.now() }),
        patchSubAgentRun: (_sid, runId, patch) => this.patchSubRun(s, runId, patch),
      },
      goal: {
        get: () => s.goal as never,
        setGoal: (_sid, condition) => {
          s.goal = { condition, status: 'active', createdAt: Date.now() }
          this.emit(s, { type: 'goal.updated', sessionId, goal: s.goal as never })
        },
        updateGoal: (_sid, patch) => {
          s.goal = { ...(s.goal ?? {}), ...(patch as Record<string, unknown>) }
          this.emit(s, { type: 'goal.updated', sessionId, goal: s.goal as never })
        },
      },
      skills: {
        catalog: () => cmd.skillCatalog ?? [],
      },
      // 变更前快照：正文经 ipc 门面落进 userData/checkpoints（宿主桥接直调 handler，零往返），
      // 索引回到 loop 挂在本轮锚点用户消息上。分类规则与渲染层共用 checkpoint-recorder。
      checkpoint: {
        save: (sid, mutation) => saveFileMutation(sid, mutation),
      },
      // 工作流 journal：宿主在主进程，直写文件（与渲染层同一个 WorkflowJournal 实现）。
      // journal 未初始化（测试环境）时跳过——恢复面缺失只影响崩溃恢复，不影响运行。
      workflowJournal: {
        put: (run) => {
          const record = run as import('../src/lib/workflow-runtime').WorkflowRun
          try {
            void getWorkflowJournal().put({
              runId: record.id,
              sessionId: record.sessionId,
              toolCallId: record.toolCallId,
              assistantMessageId: record.assistantMessageId,
              name: record.name,
              status: record.status,
              payload: record,
              savedAt: Date.now(),
            })
          } catch {
            /* journal 未初始化：跳过 */
          }
        },
      },
      // Agent 动作能力开关：主进程有一份独立的 toolRegistry 单例，必须在这里同样注入一次，
      // 否则宿主模式下这些工具对模型不可见，而渲染层那边却是开着的
      ...(cmd.settings
        ? (() => {
            toolRegistry.setAgentActionCapabilities({
              browser: cmd.settings.browserUseEnabled === true,
              computer: cmd.settings.computerUseEnabled === true,
            })
            return {}
          })()
        : {}),
      env: {
        platform: process.platform,
        osDescription: describeOs(),
        shellDescription: process.platform === 'win32' ? 'PowerShell, cmd' : 'zsh, bash',
        isDev: !isPackaged(),
        // An empty home also gives remote runs a separate memory-cache key from local runs.
        homeDir: () => origin?.pairedRemote && origin.pairedRemote.scope !== 'desktop' ? '' : os.homedir(),
        readFile: (path) => fs.readFile(path, 'utf-8'),
        readImageAsDataUrl: async (imagePath, mimeType) => {
          try {
            const principal = origin?.pairedRemote
            if (!principal) return `data:${mimeType || 'image/png'};base64,${(await fs.readFile(imagePath)).toString('base64')}`
            assertRemoteActive(principal)
            if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) return null
            const resolved = await resolveRemoteWorkspacePath(principal, imagePath)
            const handle = await fs.open(resolved, 'r')
            try {
              const stat = await handle.stat()
              if (!stat.isFile() || stat.size > 10 * 1024 * 1024) return null
              const bytes = await handle.readFile()
              if (bytes.length > 10 * 1024 * 1024) return null
              await resolveRemoteWorkspacePath(principal, resolved)
              assertRemoteActive(principal)
              return `data:${mimeType};base64,${bytes.toString('base64')}`
            } finally { await handle.close() }
          } catch {
            return null
          }
        },
        // 主进程宿主：按宿主平台选 shell。Windows 用 cmd.exe，macOS/Linux 用 /bin/sh
        // （executeCommandWithShell 在 POSIX 上会把 cmd/powershell 兜底到 /bin/sh，
        // 但这里直接传 'sh' 更明确，避免依赖兜底）。
        runShell: (command, cwd) =>
          ipc.executeCommandWithShell(command, cwd, process.platform === 'win32' ? 'cmd' : 'sh'),
        buildMemoryPrompt: async (workingDir, homeDir) => {
          const principal = origin?.pairedRemote
          if (!principal || principal.scope === 'desktop') {
            if (principal) assertRemoteActive(principal)
            return buildMemoryPrompt(workingDir, homeDir)
          }
          // Read only the granted project's index. The ordinary builder reads private
          // user memory and cloud context, so it must never serve a paired browser.
          const directory = await resolveRemoteWorkspacePath(principal, workingDir)
          const index = path.join(directory, '.clerkbox', 'memory', 'MEMORY.md')
          let resolved: string
          try { resolved = await resolveRemoteWorkspacePath(principal, index) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error }
          const handle = await fs.open(resolved, 'r')
          try {
            const stat = await handle.stat()
            if (!stat.isFile() || stat.size > MAX_MEMORY_BYTES) return ''
            const bytes = Buffer.alloc(MAX_MEMORY_BYTES + 1)
            const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
            if (bytesRead > MAX_MEMORY_BYTES) return ''
            await resolveRemoteWorkspacePath(principal, resolved)
            assertRemoteActive(principal)
            const content = bytes.subarray(0, bytesRead).toString('utf8').split(/\r?\n/).slice(0, MAX_MEMORY_LINES).join('\n').trim()
            return content ? `# Project memory\nOnly this workspace's memory index is available. Read referenced files within the workspace using read_file.\n\n${content}` : ''
          } finally { await handle.close() }
        },
      },
      workspace,
      ...(workspace.target.kind === 'local' && origin?.localDesktop && !origin.remote && !origin.pairedRemote &&
          !origin.wake && !origin.suppressSessionHooks && !cmd.suppressSessionHooks
        ? { sessionHooks: emitDesktopSessionHook, sessionHookBeforeTool: emitDesktopSessionHookBeforeTool } : {}),
      emit: (event) => this.emit(s, event),
    }
  }

  private patchSubRun(s: HostSession, runId: string, patch: Partial<SubAgentRun>): void {
    const run = s.subRuns.get(runId)
    if (!run) return
    const next = { ...run, ...patch }
    s.subRuns.set(runId, next)
    this.emit(s, { type: 'subagent.updated', sessionId: s.sessionId, run: next })
  }

  /**
   * fail-closed：无可用窗口立即拒绝；挂起超时同样拒绝。
   * 但"拒绝"不是唯一的静默路径——批过一次的目标进会话放行集合，后续直接批准，
   * 否则无人看管的后台 run 会一次次撞上 120s 超时被拒。
   */
  private requestPermission(
    s: HostSession,
    request: AgentPermissionRequest,
    mode: AgentSettings['approvalMode'],
    principal?: AgentCommandMeta['pairedRemote'],
    signal?: AbortSignal,
  ): Promise<PermissionApproval> {
    if (signal?.aborted || s.dropped) return Promise.resolve({ approved: false, scope: 'once' })
    const sessionId = s.sessionId
    const preview = buildPermissionPreview(request.tool, request.args, { workingDir: request.workingDir })
    if (principal && (!principal.isActive() || !principal.control)) return Promise.resolve({ approved: false, scope: 'once' })
    if ((!principal || (principal.scope === 'desktop' && principal.approve)) && s.sessionGrants.has(preview.grantKey)) {
      console.log(`[agent-host] 会话级放行命中：${request.tool} ${preview.target}`)
      return Promise.resolve({ approved: true, scope: 'session' })
    }
    if (!this.hasLiveWindow() && !this.remoteApprovalProbe()) {
      console.warn('[agent-host] 无可用窗口，危险操作按拒绝处理（fail-closed）:', request.title)
      this.writeAudit(s, request, 'deny')
      return Promise.resolve({ approved: false, scope: 'once' })
    }
    const requestId = makeId()
    const event: AgentEvent = {
      type: 'permission.requested',
      sessionId,
      requestId,
      preview: request.body,
      risk: request.risk,
      mode: mode === 'manual' || mode === 'auto' || mode === 'full' ? mode : 'manual',
      tool: request.tool,
      args: request.args,
      reason: request.reason,
      workingDir: request.workingDir,
    }
    return new Promise<PermissionApproval>((resolve) => {
      const onAbort = () => this.settlePermission(s, requestId, false, false, 'once')
      const timer = setTimeout(() => {
        if (!s.pendingPermissions.has(requestId)) return
        console.warn(`[agent-host] 审批超时 ${Math.round(PERMISSION_TIMEOUT_MS / 1000)}s，按拒绝处理: ${request.title}`)
        this.settlePermission(s, requestId, false, true, 'once')
      }, PERMISSION_TIMEOUT_MS)
      s.pendingPermissions.set(requestId, {
        resolve: (approval) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(approval)
        },
        timer,
        event,
        request,
        grantKey: preview.grantKey,
        requestedAt: Date.now(),
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.emit(s, event)
    })
  }

  /**
   * 延长一条挂起审批的等待时间。
   *
   * 为什么需要：PERMISSION_TIMEOUT_MS 的 120 秒是按「人坐在电脑前、卡片就在眼前」定的。
   * 审批改到 IM 里回答之后，用户在手机上看到消息、打字回一句「确定」，往返几十秒是常态，
   * 按原来的表走就会出现「用户已经点了同意、回来发现早被超时拒绝了」——
   * 这比不给 IM 审批更糟，因为它静默改变了执行结果。
   *
   * 上限 maxWaitMs 是硬闸：延长只能到「首次挂起 + maxWaitMs」为止，
   * 于是没人回答的审批仍然一定会收尾，绝不会把一轮 run 永久挂住。
   * 返回 false 表示这条审批已经不在了（批过 / 超时过 / 会话被回收），调用方据此提示用户。
   */
  extendPermissionWait(sessionId: string, requestId: string, extendMs: number, maxWaitMs: number): boolean {
    const s = this.sessions.get(sessionId)
    const pending = s?.pendingPermissions.get(requestId)
    if (!s || !pending) return false
    const deadline = pending.requestedAt + maxWaitMs
    const remaining = Math.min(Date.now() + extendMs, deadline) - Date.now()
    if (remaining <= 0) return false
    clearTimeout(pending.timer)
    pending.timer = setTimeout(() => {
      if (!s.pendingPermissions.has(requestId)) return
      console.warn(`[agent-host] 审批等待 ${Math.round(maxWaitMs / 1000)}s 上限到点，按拒绝处理`)
      this.settlePermission(s, requestId, false, true, 'once')
    }, remaining)
    pending.timer.unref?.()
    return true
  }

  /** 审批的唯一收尾点：解除挂起、留痕、广播 settled、回到 working，四者不允许分头漏 */
  private settlePermission(
    s: HostSession,
    requestId: string,
    approved: boolean,
    timedOut: boolean,
    scope: 'once' | 'session'
  ): void {
    const pending = s.pendingPermissions.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    s.pendingPermissions.delete(requestId)
    pending.resolve({ approved, scope })
    if (approved && scope === 'session') s.sessionGrants.add(pending.grantKey)
    const decision: PermissionDecision = approved ? (scope === 'session' ? 'allow_session' : 'allow_once') : 'deny'
    this.writeAudit(s, pending.request, decision)
    this.emit(s, { type: 'permission.settled', sessionId: s.sessionId, requestId, approved, timedOut })
    if (s.run) {
      s.status = 'working'
      this.emit(s, { type: 'run.status', sessionId: s.sessionId, status: s.status })
    }
  }

  /** 审批结果作为 system 留痕行进对话流（与渲染层本地路径同一个编码，宿主独占运行期写入） */
  private writeAudit(s: HostSession, request: AgentPermissionRequest, decision: PermissionDecision): void {
    const preview = buildPermissionPreview(request.tool, request.args, { workingDir: request.workingDir })
    const at = Date.now()
    this.persistMessage(s, {
      id: makeId(),
      role: 'system',
      content: formatPermissionAuditContent({
        decision,
        tool: request.tool,
        target: preview.target,
        risk: preview.risk,
        at,
      }),
      timestamp: at,
    })
  }

  private requestQuestion(s: HostSession, questions: unknown[]): Promise<Record<string, string[]>> {
    const sessionId = s.sessionId
    if (!this.hasLiveWindow()) return Promise.resolve({})
    const requestId = makeId()
    const event: AgentEvent = { type: 'question.requested', sessionId, requestId, question: questions }
    this.emit(s, event)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.settleQuestion(s, requestId, {}, true)
      }, QUESTION_TIMEOUT_MS)
      s.pendingQuestions.set(requestId, { resolve, timer, event })
    })
  }

  private settleQuestion(s: HostSession, requestId: string, answers: Record<string, string[]>, timedOut: boolean): void {
    const pending = s.pendingQuestions.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    s.pendingQuestions.delete(requestId)
    pending.resolve(answers)
    this.emit(s, { type: 'question.settled', sessionId: s.sessionId, requestId, timedOut })
  }

  /** 渲染层 → 宿主的指令入口。返回值只表示是否受理，运行结果一律走事件（rewind 两条例外：同步回计划/结果）。 */
  async handleCommand(cmd: AgentCommand, meta: AgentCommandMeta = {}): Promise<AgentCommandResult> {
    const principal = meta.pairedRemote
    if (principal) {
      if (!principal.isActive()) return { ok: false, error: 'remote-disconnected' }
      if (!principal.control) return { ok: false, error: 'remote-control-disabled' }
      if (cmd.type === 'permission.resolve' && (!principal.approve || (principal.scope !== 'desktop' && cmd.scope !== undefined && cmd.scope !== 'once'))) return { ok: false, error: 'remote-approval-disabled' }
      const rows = await this.store.getAllSessions()
      const row = rows.find((item) => item.id === cmd.sessionId)
      const dir = row?.working_dir || row?.default_work_dir
      if (!row || (typeof dir !== 'string' && principal.scope !== 'desktop')) return { ok: false, error: 'remote-session-unavailable' }
      if (principal.scope !== 'desktop') try { await resolveRemoteWorkspacePath(principal, dir as string, true) } catch { return { ok: false, error: 'remote-outside-workspace' } }
    }
    // 远程通道（WebUI /api/invoke 传 event=null）可回执提问，必须留痕便于事后追责
    if (meta.remote && cmd.type === 'question.resolve') {
      console.log(`[agent-host][audit] remote question.resolve session=${cmd.sessionId} request=${cmd.requestId}`)
    }
    // 危险操作审批只认本地窗口：远程界面能看（SSE/snapshot 里有待批卡片的状态），
    // 但不能替本地用户点头——否则 token 泄漏就等同于「攻击者自批自跑」。
    if (meta.remote && !principal && cmd.type === 'permission.resolve') {
      return { ok: false, error: 'approval-local-only' }
    }
    // 撤回/回滚同样是本地专属：它会删消息、删文件，远程持 token 者不该有这个权力。
    // agent:command 目前在远程黑名单里，这道门是给「以后有人放开那扇门」准备的第二层。
    if ((meta.remote || principal) && principal?.scope !== 'desktop' && (cmd.type === 'rewind.apply' || cmd.type === 'rewind.preview')) {
      return { ok: false, error: 'rewind-local-only' }
    }
    if (this.droppedSessions.has(cmd.sessionId)) {
      if (cmd.type === 'permission.resolve' || cmd.type === 'question.resolve') return { ok: false, error: 'stale-request' }
      return { ok: false, error: 'session-dropped' }
    }
    const localDesktop = meta.localDesktop && !meta.remote && !principal && !meta.wake
    if (cmd.type === 'advisor.configure' && !localDesktop) return { ok: false, error: 'advisor-local-only' }
    const s = this.session(cmd.sessionId)
    const advisorSelection = (selection: AdvisorSelection | null | undefined) => {
      if (!localDesktop || selection === undefined) return undefined
      updateAdvisorSelection(s, selection)
      return s.advisorSelection
    }
    switch (cmd.type) {
      case 'advisor.configure':
        updateAdvisorSelection(s, cmd.selection)
        return { ok: true }
      case 'run':
        return this.startRun(s, cmd, { ...meta, advisorSelection: advisorSelection(cmd.advisorSelection) })
      case 'abort': {
        if (!s.run) return { ok: false, error: 'no-run' }
        s.run.controller.abort()
        for (const id of s.pendingQuestions.keys()) this.settleQuestion(s, id, {}, false)
        // 停止会话 = 停止该会话所有在跑的后台工作流（兑现 create_workflow 描述的承诺）
        abortWorkflowRunsForSession(s.sessionId)
        // 中断语义（计划 §5.4）：停模型流 + 杀本会话仍在跑的 shell + 清运行态，缺一不可
        void ipc.cancelSessionCommands(s.sessionId).catch(() => { /* 主进程未注册该 handler 时无害 */ })
        return { ok: true }
      }
      case 'queue.enqueue':
        if (s.dropped) return { ok: false, error: 'session-dropped' }
        if (s.receivedQueueIds.has(cmd.item.id) || s.queue.some((item) => item.id === cmd.item.id)) return { ok: true }
        if (principal && !this.snapshots.has(s.sessionId)) {
          if (!this.lastLocalSettings) return { ok: false, error: MISSING_SETTINGS }
          this.snapshots.set(s.sessionId, { type: 'run', sessionId: s.sessionId, content: '', settings: this.lastLocalSettings })
          this.snapshotOrigins.set(s.sessionId, meta)
        }
        s.receivedQueueIds.add(cmd.item.id)
        s.queueOrigins.set(cmd.item.id, { ...meta, advisorSelection: advisorSelection(cmd.advisorSelection) })
        if (s.receivedQueueIds.size > 1000) {
          const oldest = s.receivedQueueIds.values().next().value
          if (oldest) s.receivedQueueIds.delete(oldest)
        }
        this.setQueue(s, [...s.queue, cmd.item])
        // 入队时原 run 可能刚好结束；由真源处理空闲放行，renderer 不再另发一轮。
        void this.flushQueue(s)
        return { ok: true }
      case 'queue.remove':
        if (!s.queue.some((item) => item.id === cmd.id)) return { ok: false, error: 'queue-item-missing' }
        this.setQueue(s, s.queue.filter((item) => item.id !== cmd.id))
        return { ok: true }
      case 'queue.flush': {
        if (s.rewinding) return { ok: false, error: 'session-busy' }
        if (!s.queue.length) return { ok: false, error: 'queue-item-missing' }
        if (cmd.id && !s.queue.some((item) => item.id === cmd.id)) return { ok: false, error: 'queue-item-missing' }
        if (!this.snapshots.get(s.sessionId)?.settings) return { ok: false, error: MISSING_SETTINGS }
        // 「立即发送」指定某一条时先把它提到队首，否则只能按 FIFO 发第一条
        if (cmd.id) {
          const index = s.queue.findIndex((item) => item.id === cmd.id)
          if (index > 0) {
            const next = [...s.queue]
            const [picked] = next.splice(index, 1)
            if (picked) this.setQueue(s, [picked, ...next])
          }
        }
        // 立即发送队首：先中断当前 run 并等它释放，与渲染层 sendQueuedNow 语义一致
        if (s.run) {
          const current = s.run
          this.contexts.peek(s.sessionId)?.promoteForegroundSubagents(current.controller)
          current.controller.abort()
          for (const id of s.pendingQuestions.keys()) this.settleQuestion(s, id, {}, false)
          abortWorkflowRunsForSession(s.sessionId)
          void ipc.cancelSessionCommands(s.sessionId).catch(() => undefined)
          for (let i = 0; i < 100 && s.run === current; i++) await new Promise((r) => setTimeout(r, 50))
        }
        void this.flushQueue(s)
        return { ok: true }
      }
      case 'permission.resolve': {
        if (!s.pendingPermissions.has(cmd.requestId)) return { ok: false, error: 'stale-request' }
        this.settlePermission(s, cmd.requestId, cmd.approved === true, false, principal ? 'once' : cmd.scope ?? 'once')
        return { ok: true }
      }
      case 'question.resolve': {
        const pending = s.pendingQuestions.get(cmd.requestId)
        if (!pending) return { ok: false, error: 'stale-request' }
        this.settleQuestion(s, cmd.requestId, (cmd.payload ?? {}) as Record<string, string[]>, false)
        return { ok: true }
      }
      case 'manual.compact':
        if (s.dropped) return { ok: false, error: 'session-dropped' }
        if (s.run || s.compacting || s.rewinding) return { ok: false, error: 'compaction-busy' }
        if (!this.snapshots.get(s.sessionId)?.settings) return { ok: false, error: 'compaction-unavailable' }
        // 受理时同步占锁；异步读库不能给第二条指令留下并发窗口。
        s.compacting = true
        this.emit(s, { type: 'compaction.status', sessionId: s.sessionId, compacting: true })
        void this.manualCompact(s, cmd.instructions)
        return { ok: true }
      case 'rewind.preview':
        return this.rewind(s, cmd.anchorMessageId, cmd.scope, false)
      case 'rewind.apply':
        return this.rewind(s, cmd.anchorMessageId, cmd.scope, true, cmd.expectedHistoryVersion)
      case 'subagent.stop': {
        // 单子代理取消：只中止该 run 的循环，父轮与其它子代理不受影响。
        // 本地注册表查不到 = 该 run 不在本进程运行（已终态或跨进程），如实回执。
        const stopped = abortSubagentLocal(cmd.sessionId, cmd.runId)
        return stopped ? { ok: true } : { ok: false, error: 'subagent-not-running' }
      }
      case 'workflow.stop': {
        // 单工作流取消（运行看板的停止按钮）：只中止该 run，不影响会话。
        const workflowStopped = getWorkflowRun(cmd.runId)?.sessionId === s.sessionId && stopWorkflowRun(cmd.runId)
        return workflowStopped ? { ok: true } : { ok: false, error: 'workflow-not-running' }
      }
      case 'workflow.list': {
        if (meta.remote || principal) return { ok: false, error: 'workflow-local-only' }
        const session = await this.refreshSession(s.sessionId)
        if (s.dropped || !session) return { ok: false, error: 'workflow-unavailable' }
        return { ok: true, workflows: await readWorkflowManagement(s.sessionId, session.workingDir || session.defaultWorkDir || '') }
      }
      case 'workflow.manage': {
        if (meta.remote || principal) return { ok: false, error: 'workflow-local-only' }
        const session = await this.refreshSession(s.sessionId)
        if (s.dropped || !session || s.rewinding || s.compacting) return { ok: false, error: 'workflow-unavailable' }
        const previous = this.snapshots.get(s.sessionId)
        const settings = cmd.settings ?? this.lastLocalSettings ?? previous?.settings
        if (!settings) return { ok: false, error: MISSING_SETTINGS }
        const base = { ...previous, type: 'run' as const, sessionId: s.sessionId, content: '', settings }
        const ports = this.buildPorts(s, base, settings, meta)
        const available = () => !s.dropped && !s.rewinding && !s.compacting
        const result = await manageWorkflow(s.sessionId, session.workingDir || session.defaultWorkDir || '', cmd.operation,
          (name, script, workingDir, saved) => approveManagedWorkflow(ports, name, script, workingDir, saved),
          (workingDir, key) => createManagedWorkflowHost(ports, this.contexts.get(s.sessionId), workingDir, key, () => !s.dropped),
          available)
        if (!s.dropped && result.ok && (!previous || !s.run)) {
          this.snapshots.set(s.sessionId, base)
          this.snapshotOrigins.set(s.sessionId, meta)
          this.wakeIdleSession(s)
        }
        return result
      }
      case 'subagent.steer': {
        const steered = steerSubagentLocal(cmd.sessionId, cmd.runId, cmd.text)
        return steered ? { ok: true } : { ok: false, error: 'subagent-not-running' }
      }
      default:
        return { ok: false, error: 'unknown-command' }
    }
  }

  /**
   * 消息撤回 / 改动回滚（宿主是唯一写者）。
   *
   * 为什么必须走宿主而不是渲染层本地删：宿主持有 messages 镜像与 500 条事件环，
   * 渲染层直接 dbDeleteMessagesFrom 之后，一次重连就会把已删的消息整批回放回来。
   * 成功后统一广播 resync，让渲染层整会话重拉 —— 与 compact 同一套收口。
   */
  private async rewind(
    s: HostSession,
    anchorMessageId: string,
    scope: RewindScope,
    apply: boolean,
    expectedHistoryVersion?: string
  ): Promise<AgentCommandResult> {
    const sessionId = s.sessionId
    if (s.dropped) return { ok: false, error: 'session-dropped' }
    if (apply) {
      const ctx = this.contexts.peek(sessionId)
      const backgroundRunning = [...(ctx?.subagentRuns.values() ?? [])].some((run) => run.running)
        || listRunningWorkflowRuns(sessionId).length > 0
      // 不通过 abort 抢占：run 的 finally 会自动 flush 队列，等停的空隙可能另起一轮。
      // 必须在第一次 await 前占锁，双击撤回、压缩与新 run 都看同一份互斥状态。
      if (s.rewinding || s.run || s.compacting || s.queue.length > 0 || backgroundRunning) {
        return { ok: false, error: 'session-busy' }
      }
      s.rewinding = true
    }
    const assertPresent = () => {
      if (s.dropped) throw new Error('session-dropped')
    }
    const io = buildRewindIo(sessionId, {
      addNoticeRow: async (message) => {
        assertPresent()
        await this.store.addMessage(messageToRow(message, sessionId) as never)
        assertPresent()
        s.messages.set(message.id, message)
      },
    })
    // DB 变更走本 manager 的 store，并在提交前再核对删除状态；文件 IO 仍复用公共实现。
    io.truncate = async (fromId) => {
      assertPresent()
      await this.store.deleteMessagesFrom(sessionId, fromId)
    }
    io.markReverted = async (messageId) => {
      assertPresent()
      await this.store.patchMessage(messageId, { files_reverted: 1 })
    }

    try {
      if (apply) {
        // 前一轮 fire-and-forget 的落库可能还在飞；先结清，防止截断后迟到的 addMessage 复活尾段。
        while (s.pendingWrites.size > 0) await Promise.all([...s.pendingWrites])
        assertPresent()
        const outcome = await executeRewind(io, {
          getMessages: () => this.loadMessages(sessionId),
          anchorMessageId,
          scope,
          expectedHistoryVersion,
          abortActiveRun: async () => !s.dropped && !s.run && !s.compacting,
          isCancelled: () => !!s.dropped,
        })
        if (s.dropped) return { ok: false, error: 'session-dropped' }
        if (outcome.ok) {
          s.messages.clear()
          try {
            const messages = await this.loadMessages(sessionId)
            s.messages = new Map(messages.map((message) => [message.id, message]))
          } catch (err) {
            // 提交已经完成，镜像重读失败也必须清旧环并通知重拉，不能回放被截断的分支。
            console.error('[agent-host] reload after rewind failed:', err)
          }
          assertPresent()
          s.status = 'idle'
          s.error = undefined
          if (scope !== 'workspace') {
            const ctx = this.contexts.peek(sessionId)
            if (ctx) {
              ctx.tokenTracker.reset()
              ctx.readFiles.clear()
              ctx.beginRewindTurn(null)
              ctx.pendingSubagentNotifications.length = 0
              ctx.subagentRuns.clear()
            }
            s.subRuns.clear()
            s.lastUsage = undefined
          }
          // seq 保持单调，但旧分支的 message/stream 事件必须整环清掉；重连只可回放 resync。
          s.ring = []
          s.lastResyncAt = 0
          this.emit(s, { type: 'resync', sessionId, reason: `rewind:${scope}` })
        }
        return { ok: outcome.ok, error: outcome.error, outcome }
      }

      const messages = await this.loadMessages(sessionId)
      assertPresent()
      const fromIndex = messages.findIndex((m) => m.id === anchorMessageId)
      if (fromIndex < 0 || !isRewindableUserMessage(messages[fromIndex]!)) return { ok: false, error: 'no-checkpoint' }
      const plan = await buildRewindPlan({
        messages,
        fromIndex,
        scope,
        readFile: io.readFile,
        readSnapshot: io.readSnapshot,
      })
      assertPresent()
      return { ok: true, plan }
    } catch (err) {
      if (s.dropped) return { ok: false, error: 'session-dropped' }
      console.error('[agent-host] rewind failed:', err)
      return { ok: false, error: 'write-failed' }
    } finally {
      if (apply) {
        s.rewinding = false
        // 执行期间新收到的消息照常排队，锁释放后才允许发送。
        if (!s.error) void this.flushQueue(s)
      }
    }
  }

  private setQueue(s: HostSession, items: QueuedMessageItem[]): void {
    if (s.dropped) return
    const ids = new Set(items.map((item) => item.id))
    for (const id of s.queueOrigins.keys()) if (!ids.has(id)) s.queueOrigins.delete(id)
    s.queue = items
    this.emit(s, { type: 'queue.snapshot', sessionId: s.sessionId, items })
  }

  private async startRun(
    s: HostSession,
    cmd: Extract<AgentCommand, { type: 'run' }>,
    meta: AgentCommandMeta = {},
    queueId?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    // 会话已删：不再受理任何新运行（否则会在已删除的会话上重建一整套运行态）
    if (s.dropped) return { ok: false, error: 'session-dropped' }
    // 设置快照：宿主不读渲染层 persist，凭据只存在于本地窗口下发的那份快照里。
    // 因此远程 run 一律**忽略**命令自带的 settings（否则等于让远程端指定上游地址与 Key），
    // 改用本会话最近一次本地快照；没有快照就明确拒绝，而不是拿远程自带的配置去跑。
    // 本地 run 自带 settings 时用自带的；不带（IM bot 就是这种）时先查本会话历史快照，
    // 再退到全局最近本地快照——bot 新建的会话没有前者，只有后者能让它开箱即用。
    const cached = this.snapshots.get(s.sessionId)
    const principal = meta.pairedRemote
    if (principal) {
      if (!principal.isActive()) return { ok: false, error: 'remote-disconnected' }
      if (!principal.control) return { ok: false, error: 'remote-control-disabled' }
      const rows = await this.store.getAllSessions()
      const row = rows.find((item) => item.id === s.sessionId)
      const cwd = row?.working_dir || row?.default_work_dir
      if (!row || (typeof cwd !== 'string' && principal.scope !== 'desktop')) return { ok: false, error: 'remote-session-unavailable' }
      if (principal.scope !== 'desktop') try { await resolveRemoteWorkspacePath(principal, cwd as string, true) } catch { return { ok: false, error: 'remote-outside-workspace' } }
    }
    // A local delete/removal may land while the paired path check is awaiting IO.
    if (s.dropped) return { ok: false, error: 'session-dropped' }
    if (queueId && !s.queue.some((item) => item.id === queueId)) return { ok: false, error: 'queue-item-missing' }
    const base = principal ? (meta.trustedRemoteSettings ?? this.lastLocalSettings ?? cached?.settings) : meta.remote
      ? cached?.settings
      : (cmd.settings ?? cached?.settings ?? this.lastLocalSettings)
    if (!base) return { ok: false, error: MISSING_SETTINGS }
    // 远程触发的运行永远按 manual 档门控：危险操作只能由本地窗口批准。
    // full / auto 档在本地是用户自己的选择，落到远程就变成「持 token 即可以用户身份跑 shell」。
    const settings: AgentSettings = principal?.scope === 'desktop'
      ? { ...base, ...(!principal.approve ? { approvalMode: 'manual' as const, permissionRules: [] } : {}) }
      : (meta.remote || principal)
      ? { ...base, approvalMode: 'manual', ...(principal ? { permissionRules: [], browserUseEnabled: false, computerUseEnabled: false } : {}) }
      : base
    const { advisorSelection: _selection, ...runCommand } = cmd
    const resolvedCmd: Extract<AgentCommand, { type: 'run' }> = { ...runCommand, settings }
    // A queued item can carry its own choice, but an automatic wake or future item must not inherit it.
    const { advisorSelection: _advisorSelection, ...snapshotOrigin } = meta
    // 本地 run 才是这份全局快照的唯一合法来源：渲染层每次发都带自己的配置，
    // 于是「桌面换模型」下一步就是 bot 用新模型，不需要重启任何东西。
    if (!meta.remote && !principal) this.lastLocalSettings = settings
    if (meta.remote && settings.approvalMode !== base.approvalMode) {
      console.log(`[agent-host][audit] remote run downgraded approval ${base.approvalMode} -> manual session=${s.sessionId}`)
    }
    if (s.run || s.compacting || s.rewinding || (s.flushing && !queueId)) {
      if (queueId || meta.wake) return { ok: false, error: 'session-busy' }
      // 已在跑（或正在压缩）：按排队语义并入队列，而不是并发两个 run 抢同一会话状态。
      // 压缩与 run 共用这把锁：压缩结束时会用旧快照整段替换消息，压缩期间并发跑一轮
      // 就等于用旧快照覆盖新消息。
      // 历史会话可能刚重启还没有 run 快照；撤回期间收到的首条 run 仍需能在解锁后发送。
      if (s.rewinding && !cached) {
        this.snapshots.set(s.sessionId, resolvedCmd)
        this.snapshotOrigins.set(s.sessionId, snapshotOrigin)
      }
      const queuedId = makeId()
      s.queueOrigins.set(queuedId, { ...meta, suppressSessionHooks: cmd.suppressSessionHooks === true })
      this.setQueue(s, [...s.queue, {
        id: queuedId,
        content: cmd.content,
        attachments: cmd.attachments,
        taskMode: cmd.taskMode,
        skills: cmd.skills,
        knowledgeBaseIds: meta.localDesktop && !meta.remote && !meta.pairedRemote ? parseKnowledgeBaseIds(cmd.knowledgeBaseIds) : undefined,
        queuedAt: Date.now(),
      }])
      return { ok: true }
    }

    const sessionId = s.sessionId
    this.snapshots.set(sessionId, resolvedCmd)
    this.snapshotOrigins.set(sessionId, snapshotOrigin)
    const controller = new AbortController()
    const runId = makeId()
    s.run = { runId, controller, startedAt: Date.now(), origin: meta }
    s.status = 'working'
    s.error = undefined
    this.emit(s, { type: 'run.started', sessionId, runId, ts: Date.now() })

    // 回执只表示受理。生成失败经事件回流，不能让输入框等待整轮，
    // 也不能让队列把已经落库的用户消息当成「没发出去」再发一遍。
    void this.executeRun(s, resolvedCmd, settings, controller, runId, meta)
    return { ok: true }
  }

  private async executeRun(
    s: HostSession,
    cmd: Extract<AgentCommand, { type: 'run' }>,
    settings: AgentSettings,
    controller: AbortController,
    runId: string,
    meta: AgentCommandMeta
  ): Promise<void> {
    const sessionId = s.sessionId
    const ctx = this.contexts.get(sessionId)
    try {
      const session = await this.refreshSession(sessionId)
      if (s.dropped) return
      const compatibilityMode = normalizeHarnessMode(session?.harnessMode) !== 'default'
      if (compatibilityMode) {
        // Old drafts and queued commands can still carry ClerkBox-only state.
        cmd = {
          ...cmd,
          taskMode: undefined,
          goal: undefined,
          todos: undefined,
          knowledgeBaseIds: undefined,
          skillCatalog: undefined,
          skillReminder: undefined,
        }
      }
      const project = await getProjectService()?.getProject(session?.projectId) ?? null
      const resolvedProject = resolveSessionProjectContext(project, session ?? {})
      ctx.requestWorkingDir = resolvedProject.workingDir || session?.defaultWorkDir
      ctx.requestAdditionalDirectories = resolvedProject.additionalDirectories
      if (session && !session.workingDir && resolvedProject.workingDir) {
        // 首次运行即把解析出的 cwd 固化到会话行：之后即使项目改主目录，会话 cwd 也不漂移
        session.workingDir = resolvedProject.workingDir
        this.trackWrite(s, this.store.createSession({ id: sessionId, working_dir: resolvedProject.workingDir } as never), 'bindWorkingDir')
      }
      ctx.activeTaskMode = cmd.taskMode ?? null
      if (cmd.goal) s.goal = cmd.goal as unknown as Record<string, unknown>
      if (cmd.todos) s.todos = cmd.todos

      const userMsg: Message | null = meta.wake ? null : {
        id: makeId(),
        role: 'user',
        content: cmd.content,
        timestamp: Date.now(),
        ...(cmd.attachments && cmd.attachments.length > 0 ? { attachments: cmd.attachments } : {}),
        ...(cmd.taskMode ? { taskMode: cmd.taskMode } : {}),
        ...(cmd.skills && cmd.skills.length > 0 ? { skills: cmd.skills } : {}),
        ...(meta.localDesktop && !meta.remote && !meta.pairedRemote && cmd.knowledgeBaseIds?.length
          ? { knowledgeBaseIds: parseKnowledgeBaseIds(cmd.knowledgeBaseIds) } : {}),
      }
      if (userMsg) this.persistMessage(s, userMsg)

      // addMessage 落库是异步的，刚写入的这条通常还查不到；按 id 判定而不是全表去重。
      // wake 轮没有用户消息：直接以现有历史起步，iteration 顶部的 drain 会把通知注入。
      const history = await this.loadMessages(sessionId)
      if (s.dropped) return
      const initialMessages = !userMsg ? history
        : history.some((m) => m.id === userMsg.id) ? history : [...history, userMsg]
      const ports = this.buildPorts(s, cmd, settings)
      if (!compatibilityMode && meta.localDesktop && !meta.remote && !meta.pairedRemote && !meta.wake &&
          !session?.kind && ports.workspace?.target.kind === 'local' && meta.advisorSelection &&
          meta.advisorSelection === s.advisorSelection) {
        ports.advisor = createAdvisorModelPort(
          settings.providers,
          meta.advisorSelection,
          meta.advisorSelection.providerId === 'joule' && canSelectJouleModel(getJouleState()),
          async (provider, body, signal) => {
            const current = this.lastLocalSettings?.providers.find(({ id }) => id === provider.id)
            if (s.advisorSelection !== meta.advisorSelection || this.workspacePort(sessionId).target.kind !== 'local' || signal.aborted ||
                !current || current.baseUrl !== provider.baseUrl || current.apiCompat !== provider.apiCompat ||
                !current.models.some(({ id }) => id === meta.advisorSelection?.modelId) ||
                !canUseAdvisorProvider(current, current.id === 'joule' && canSelectJouleModel(getJouleState()))) {
              throw new AdvisorError('unavailable', 'Advisor is unavailable')
            }
            return hostModelStream(current, body, signal)
          },
          settings.enableThinking,
        )
      }
      const workingDir = session?.workingDir || session?.defaultWorkDir
      if (ports.sessionHooks && userMsg && workingDir && !controller.signal.aborted) {
        let sessionStart: Promise<unknown> | undefined
        if (!s.desktopHookWorkingDir) {
          s.desktopHookWorkingDir = workingDir
          sessionStart = ports.sessionHooks('session.start', { sessionId, workingDir }, controller.signal)
        }
        s.desktopHookWorkingDir = workingDir
        void Promise.resolve(sessionStart)
          .catch(() => undefined)
          .then(() => {
            if (!controller.signal.aborted) {
              return ports.sessionHooks?.('user.message.submitted', { sessionId, workingDir, messageId: userMsg.id }, controller.signal)
            }
          })
          .catch(() => undefined)
      }
      await runReactLoop(ports, ctx, initialMessages, controller, cmd.taskMode, cmd.skillReminder, runId)
    } catch (err) {
      if (controller.signal.aborted || s.dropped) return
      const msg = err instanceof Error ? err.message : String(err)
      s.error = msg
      console.error('[agent-host] run failed:', msg)
      this.persistMessage(s, {
        id: makeId(),
        role: 'assistant',
        content: i18n.t('agent.sendFailed', { message: msg }),
        timestamp: Date.now(),
      })
      this.emit(s, { type: 'notify', sessionId, kind: 'error', message: msg.slice(0, 200) })
    } finally {
      ctx.requestWorkingDir = undefined
      ctx.requestAdditionalDirectories = undefined
      ctx.activeTaskMode = null
      s.run = undefined
      s.status = 'idle'
      // 终态单点决定：abort 落在等流窗口时循环是优雅收尾的（与渲染层现状一致），
      // 只凭 catch 会漏报中断——UI 会显示"完成"而用户明明按了停止。
      if (controller.signal.aborted) {
        this.emit(s, { type: 'run.aborted', sessionId, runId, byUser: true })
      } else {
        this.emit(s, { type: 'run.completed', sessionId, runId })
      }
      // 错误串随本轮收尾一并广播，下一轮 startRun 清空（渲染层错误横幅靠它显示与消失）
      this.emit(s, { type: 'run.status', sessionId, status: s.status, error: s.error })
      if (!s.error) {
        if (controller.signal.aborted) void this.flushQueue(s)
        else this.wakeIdleSession(s)
      }
    }
  }

  /** FIFO 取队首发送；入口守卫拦下的（缺配置等）放回队首，不丢消息 */
  private async flushQueue(s: HostSession): Promise<void> {
    if (s.flushing || s.run || s.compacting || s.rewinding || s.dropped || s.queue.length === 0) return
    const cmd = this.snapshots.get(s.sessionId)
    if (!cmd) return
    const next = s.queue[0]
    const origin = s.queueOrigins.get(next.id) ?? this.snapshotOrigins.get(s.sessionId) ?? {}
    s.flushing = true
    let advanced = false
    try {
      const result = await this.startRun(s, {
        ...cmd,
        suppressSessionHooks: origin.suppressSessionHooks,
        content: next.content,
        attachments: next.attachments,
        taskMode: next.taskMode ?? undefined,
        skills: next.skills,
        knowledgeBaseIds: next.knowledgeBaseIds,
      }, origin, next.id)
      // Keep the original queue ID visible until admission finishes. Another device
      // can remove it during validation, and retries still refer to the same item.
      if (result.ok || result.error === 'queue-item-missing' || (origin.pairedRemote && (!origin.pairedRemote.isActive() || !origin.pairedRemote.control))) {
        this.setQueue(s, s.queue.filter((item) => item.id !== next.id))
        advanced = true
      }
    } finally {
      s.flushing = false
      // An immediately completed run may have attempted a flush while this one held the slot.
      if (advanced && !s.run && !s.compacting && !s.rewinding && !s.dropped) void this.flushQueue(s)
    }
  }

  private async manualCompact(s: HostSession, instructions?: string): Promise<void> {
    const sessionId = s.sessionId
    const cmd = this.snapshots.get(sessionId)
    const ctx = this.contexts.get(sessionId)
    const placeholderId = makeId()
    try {
      if (!cmd?.settings || s.dropped) return
      const messages = await this.loadMessages(sessionId)
      if (messages.length === 0 || s.dropped) return
      this.emit(s, {
        type: 'message.added',
        sessionId,
        message: { id: placeholderId, role: 'assistant', content: '', timestamp: Date.now(), _isCompacting: true },
      })
      const result = await compactConversation(messages, cmd.settings, ctx.readFiles, instructions?.trim() || undefined, 'manual')
      // 提交前复核快照：摘要生成期间会话若被改过（撤回、文件回滚、外部写入），
      // 拿旧快照整段替换会把这些改动一起抹掉——宁可放弃这次压缩，也不能丢消息
      const current = await this.loadMessages(sessionId)
      if (s.dropped) return
      if (!sameMessageSet(messages, current)) {
        console.warn('[agent-host] 压缩期间会话内容已变化，放弃本次压缩')
        this.emit(s, {
          type: 'message.updated',
          sessionId,
          messageId: placeholderId,
          updates: { content: i18n.t('chat.compactFailed'), _isCompacting: false },
        })
        return
      }
      const keepStart = findKeepBoundaryIndex(messages)
      const newMessages = [
        ...messages.slice(0, keepStart),
        result.boundaryMessage,
        result.summaryMessage,
        ...messages.slice(keepStart),
        ...result.fileAttachments,
      ]
      await this.store.compactMessages(sessionId, newMessages.map((m) => messageToRow(m, sessionId)) as never)
      s.messages = new Map(newMessages.map((m) => [m.id, m]))
      ctx.readFiles = new Map()
      ctx.tokenTracker.reset()
      this.emit(s, { type: 'resync', sessionId, reason: 'compacted' })
    } catch (err) {
      console.error('[agent-host] manual compact failed:', err)
      this.emit(s, {
        type: 'message.updated',
        sessionId,
        messageId: placeholderId,
        updates: { content: i18n.t('chat.compactFailed'), _isCompacting: false },
      })
    } finally {
      s.compacting = false
      this.emit(s, { type: 'compaction.status', sessionId, compacting: false })
      // 压缩期间排队的任务在这里放行（压缩独占了这把会话锁）
      void this.flushQueue(s)
    }
  }

  /**
   * 重连接口：把 sinceSeq 之后的事件补发出去，并回一份运行态概览。
   * 环已被裁剪（发生过 resync）时靠 resync 事件让渲染层整会话重拉。
   */
  snapshot(sessionId: string | undefined, sinceSeq = 0): AgentSnapshot {
    const targets = sessionId ? [this.session(sessionId)] : [...this.sessions.values()]
    const activeRuns: AgentSnapshot['activeRuns'] = []
    const queue: Record<string, QueuedMessageItem[]> = {}
    const pendingPermissions: AgentEvent[] = []
    let lastSeq = sinceSeq
    for (const s of targets) {
      if (s.run) activeRuns.push({ sessionId: s.sessionId, runId: s.run.runId, status: s.status === 'awaiting' ? 'awaiting' : 'working' })
      queue[s.sessionId] = s.queue
      for (const item of s.ring) {
        if (item.seq > sinceSeq) this.broadcast({ seq: item.seq, event: item.event })
        if (item.seq > lastSeq) lastSeq = item.seq
      }
      // 待批/待答要按新序号重发：它们原事件的 seq 早已被客户端见过，直接回放会被去重闸门丢掉，
      // 于是重连（F5 / 窗口销毁期间漏事件）之后卡片再也回不来。返回字段同时保留，供 P5 远程端用。
      for (const p of s.pendingPermissions.values()) {
        pendingPermissions.push(p.event)
        this.emit(s, p.event)
      }
      for (const q of s.pendingQuestions.values()) {
        pendingPermissions.push(q.event)
        this.emit(s, q.event)
      }
      // 只读对账也要发带新序号的权威状态；旧 queue.snapshot 可能已被客户端去重。
      this.emit(s, { type: 'queue.snapshot', sessionId: s.sessionId, items: s.queue })
      this.emit(s, { type: 'compaction.status', sessionId: s.sessionId, compacting: !!s.compacting })
      this.emit(s, { type: 'run.status', sessionId: s.sessionId, status: s.run ? s.status : 'idle', error: s.error })
      lastSeq = Math.max(lastSeq, s.seq.get())
    }
    return { activeRuns, queue, pendingPermissions, lastSeq }
  }

  /** 会话删除时清运行态与上下文，避免宿主留下僵尸 run 与陈旧 token 锚点 */
  dropSession(sessionId: string, localDesktop = false): void {
    this.droppedSessions.add(sessionId)
    const context = this.contexts.peek(sessionId)
    if (context) context.requestWake = undefined
    abortSessionSubagents(sessionId)
    const s = this.sessions.get(sessionId)
    const workingDir = s?.desktopHookWorkingDir
    if (s) {
      // 先立碑：此后所有写入与事件都停手，否则迟到的回调会把用户删掉的会话复活
      s.dropped = true
      s.run?.controller.abort()
      // 待批按拒绝兑现：只清 timer 不 resolve 的话，等待审批的 Promise 永远不返回，
      // ReAct 循环的闭包与外部等待者一起悬挂
      for (const pending of s.pendingPermissions.values()) {
        clearTimeout(pending.timer)
        pending.resolve({ approved: false, scope: 'once' })
      }
      s.pendingPermissions.clear()
      // 待答按空答案兑现：同上，resolve({}) 让提问方按「没答上来」继续收尾
      for (const pending of s.pendingQuestions.values()) {
        clearTimeout(pending.timer)
        pending.resolve({})
      }
      s.pendingQuestions.clear()
      s.queue = []
      s.queueOrigins.clear()
      this.sessions.delete(sessionId)
    }
    abortWorkflowRunsForSession(sessionId)
    this.contexts.delete(sessionId)
    this.snapshots.delete(sessionId)
    this.snapshotOrigins.delete(sessionId)
    sessionCache.delete(sessionId)
    if (localDesktop && workingDir && !workspaceTargets.sessionTarget(sessionId)) {
      void emitDesktopSessionHook('session.end', { sessionId, workingDir })
    }
  }

  /** 诊断与单测用的运行态摘要 */
  inspect(): Array<{ sessionId: string; status: RunStatus; queued: number; pendingPermissions: number; lastSeq: number; hasRun: boolean; compacting: boolean }> {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      status: s.status,
      queued: s.queue.length,
      pendingPermissions: s.pendingPermissions.size,
      lastSeq: s.seq.get(),
      hasRun: !!s.run,
      compacting: !!s.compacting,
    }))
  }

  /** 单测注入：观察某会话的事件环 */
  peekRing(sessionId: string): AgentEvent[] {
    return (this.sessions.get(sessionId)?.ring ?? []).map((item) => item.event)
  }

  /** 单测与诊断用：本会话最近一次运行实际生效的设置快照 */
  peekRunSettings(sessionId: string): AgentSettings | undefined {
    return this.snapshots.get(sessionId)?.settings
  }

  /**
   * IM bot 的可用性判据：本机是否已经有一份能用的模型配置。
   * bot 自己不带凭据，冷启动时若这里还是 undefined，就应当回「请先在桌面端完成一次对话」，
   * 而不是发一条必然失败的 run 让用户在手机上看到一堆错误。
   */
  get hasLocalSettingsSnapshot(): boolean {
    return this.lastLocalSettings !== undefined
  }

  /**
   * 本机设置快照的只读副本，IM 桥的 /model 清单与覆盖项组装都从这取。
   * 返回浅拷贝：桥侧要克隆改写（审批档位/模型覆盖），不能让改写漏进宿主的真快照。
   */
  getLocalSettingsSnapshot(): AgentSettings | null {
    return this.lastLocalSettings ? { ...this.lastLocalSettings } : null
  }

  setRemoteApprovalProbe(probe: () => boolean): void {
    this.remoteApprovalProbe = probe
  }

  /**
   * 渲染层主动推送的本地设置快照（'agent:push-settings'，仅本地窗口可调）。
   *
   * 为什么需要这条独立通道：P6 之前宿主默认 mode=renderer，桌面上每一次对话都在渲染层
   * 自跑循环、根本不经过 handleCommand——startRun 里的快照挂载点永远收不到，
   * IM bot 就会永远卡在「请先在桌面端完成一次对话」。渲染层在设置加载/变更时推一份过来，
   * 是 renderer 模式下主进程唯一诚实的快照来源；main 模式下 startRun 的挂载点继续兜底，
   * 两条来源写同一个字段，不冲突。
   */
  noteLocalSettings(settings: AgentSettings): void {
    this.lastLocalSettings = settings
  }
}

/**
 * 宿主事件的额外出口：WebUI 的 SSE 通道由 main.ts 注册进来，
 * 让远程订阅者与本地窗口收到同一份有序事件流（同一 seq 序列，不去重就靠客户端 seq 闸门）。
 */
const eventSinks = new Set<(payload: { seq: number; event: AgentEvent }) => void>()

export function registerAgentEventSink(sink: (payload: { seq: number; event: AgentEvent }) => void): () => void {
  eventSinks.add(sink)
  return () => {
    eventSinks.delete(sink)
  }
}

function describeOs(): string {
  const release = os.release()
  if (process.platform === 'win32') return release.startsWith('10.') ? 'Windows 10/11' : `Windows ${release}`
  if (process.platform === 'darwin') return `macOS ${release}`
  return 'Linux'
}

/** 当前可接收事件的窗口；electron 不在位（如 vitest 跑在 node 下）时返回空 */
function liveWindows(): BrowserWindow[] {
  if (windowProbe) return windowProbe()
  try {
    const electron = require('electron') as { BrowserWindow?: { getAllWindows(): BrowserWindow[] } }
    return electron.BrowserWindow?.getAllWindows().filter((w) => !w.isDestroyed() && !w.webContents.isDestroyed()) ?? []
  } catch {
    return []
  }
}

let windowProbe: (() => BrowserWindow[]) | null = null

/**
 * 测试注入点：真实环境取所有存活窗口。
 * 审批链路（无窗口即 fail-closed、有窗口才广播 requested 并挂起等待）在单测里必须可跑，
 * 否则这段最关键的 fail-closed 语义只能靠人肉在 GUI 里验。
 */
export function setAgentHostWindowProbeForTest(probe: (() => BrowserWindow[]) | null): void {
  windowProbe = probe
}

function isPackaged(): boolean {
  try {
    return Boolean((require('electron') as { app?: { isPackaged?: boolean } }).app?.isPackaged)
  } catch {
    return false
  }
}

let manager: AgentSessionManager | null = null

export function getAgentSessionManager(store: ChatStore): AgentSessionManager {
  if (!manager) manager = new AgentSessionManager(store)
  return manager
}

/** 主进程注册：'agent:command' 与 'agent:snapshot'；事件走 webContents.send('agent:event') */
export function registerAgentHostIpc(
  store: ChatStore,
  isTrustedDesktop: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent | null) => boolean = () => false,
): void {
  installAgentHostBridge()
  const m = getAgentSessionManager(store)
  // event 为 null 即来自 WebUI 的 /api/invoke（那边用 handler(null, ...) 直调），据此区分远程与本地
  ipcMain.handle('agent:command', (event, cmd: AgentCommand) =>
    m.handleCommand(cmd, { remote: event === null, localDesktop: isTrustedDesktop(event) }))
  ipcMain.handle('agent:snapshot', (_event, sessionId: string | undefined, sinceSeq?: number) => m.snapshot(sessionId, sinceSeq ?? 0))
  // 渲染层靠它决定"自己跑循环"还是"下发指令当薄客户端"；P6 默认切 main 后此通道随之退役
  ipcMain.handle('agent:host-mode', () => resolveAgentHostMode())
  ipcMain.on('agent:drop-session', (event, sessionId: unknown) => {
    if (isTrustedDesktop(event) && typeof sessionId === 'string' && sessionId.length <= 256) m.dropSession(sessionId, true)
  })
  console.log(`[agent-host] ready, mode=${resolveAgentHostMode()}`)
}
