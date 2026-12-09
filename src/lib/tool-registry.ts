import { ipc } from './ipc-client'
import { slugify } from './memory'
import { HARNESS_MODE_CONTENT } from './harness-modes'
import { APP_TOOLS, executeAppTool } from './app-tools'
import { SCHEDULE_TOOLS, SCHEDULE_TOOL_NAME, executeScheduledTaskTool } from './scheduled-task-tool'
import { agentActionFamily } from './agent-actions'
import { BROWSER_TOOLS, executeBrowserTool } from './browser-tools'
import { COMPUTER_TOOLS, executeComputerTool } from './computer-tools'
import { WORKFLOW_TOOLS, executeWorkflowTool } from './workflow-tools'
import { computeEditDiff, type EditDiffMeta, type EditDiffLine } from './edit-diff'
import { applyToolDescriptionGuides } from './tool-contract'
export type { EditDiffMeta, EditDiffLine }
import type { WorkflowProgressSnapshot } from './workflow-runtime'
import type { ToolDefinition, MemoryEntry, TodoItem, UserQuestion, ReadFileSnapshot, HarnessMode, FileMutation, ToolResultImage } from '../types/agent'
import type { McpToolInfo } from '../types/ipc'
import type { CommandTaskSnapshot } from '../types/command-task'

// ── Shared limits（与工具描述中的数值严格一致，改动时两处同步）──

/** read_file：单次最多返回的行数（也是默认值） */
const MAX_READ_LINES = 2000
/** read_file：单次最多返回的字节数 */
const MAX_READ_BYTES = 50 * 1024
/** read_file：单行超过此长度被截断 */
const MAX_READ_LINE_CHARS = 2000
/** execute_command：返回给模型的输出上限（超出转存临时文件） */
const MAX_COMMAND_OUTPUT_CHARS = 50_000
/** execute_command：默认/最大超时（毫秒），与 main.ts 的钳制一致 */
const COMMAND_DEFAULT_TIMEOUT_MS = 120_000
const COMMAND_MAX_TIMEOUT_MS = 600_000
let commandExecutionSequence = 0

function makeCommandExecutionId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `command-${Date.now()}-${++commandExecutionSequence}-${Math.random().toString(36).slice(2)}`
}
/** 搜索工具：返回的匹配/文件条目上限 */
const SEARCH_MAX_ENTRIES = 100
/** 搜索工具：单行输出截断长度 */
const SEARCH_MAX_LINE_CHARS = 500

// ── Static (builtin) tool definitions ──

const fileTools: ToolDefinition[] = [
  {
    name: 'read_file',
    description:
      'Read a text file from the local filesystem, returned with line numbers (format: "N│ content" — never include the "N│ " prefix when editing).\n' +
      'Usage:\n' +
      '- By default returns up to 2000 lines starting from line 1, capped at 50KB per call.\n' +
      '- Use offset (1-indexed line number) and limit to read later sections of large files. When the result ends with "(Showing lines X-Y of N. Use offset=Z to continue.)", call again with the given offset to keep reading.\n' +
      '- Read a file before editing it, so your search_replace old_str matches the real content exactly.\n' +
      '- For images use read_image instead; this tool returns garbled bytes for binary files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file' },
        offset: { type: 'number', description: 'Line number to start reading from (1-indexed). Only provide when the file is too large to read at once.' },
        limit: { type: 'number', description: 'Maximum number of lines to read (default and max: 2000).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'read_image',
    description:
      'Read structured metadata of an image file: format, pixel dimensions, file size, and the top-5 dominant colors with percentages.\n' +
      'Note: this does NOT provide visual/semantic content (no OCR, no object recognition). It is for checking basic image properties, not for "looking at" the image. If you support image input, images the user attaches to a message are directly visible to you and you never need this tool for them.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the image file' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description:
      'Write complete content to a file, creating it if it does not exist, overwriting if it does.\n' +
      'Usage:\n' +
      '- Use for creating new files or full rewrites. Prefer search_replace for modifying existing files.\n' +
      '- If the file already exists, read it with read_file first, then write the complete new content (no placeholders or omitted sections).\n' +
      '- NEVER create files unless they are necessary for the goal; never proactively create documentation (*.md) or README files unless asked.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file' },
        content: { type: 'string', description: 'The complete content to write' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'search_replace',
    description:
      'Perform exact string replacement in a file. Supports a single edit (old_str/new_str) or a batch of edits in one call via edits[] (all matched against the same file content and applied atomically — if any edit fails, nothing is written).\n' +
      'Usage:\n' +
      '- You must read_file the file before editing. old_str must be copied character-for-character from the read output (everything AFTER the "N│ " line-number prefix, including all spaces and indentation), never paraphrased.\n' +
      '- old_str must appear exactly once in the file unless replace_all is true. If it matches multiple locations the tool errors — extend old_str with 2-3 surrounding lines to make it unique.\n' +
      '- When changing multiple separate locations in one file, prefer one call with edits[] over several sequential calls. Each entry is independent and must be unique on its own; entries must not overlap.\n' +
      '- Minor character mismatches are auto-corrected (curly vs straight quotes, non-breaking/full-width spaces, dash variants); the file keeps its original characters.\n' +
      '- new_str replaces old_str (empty string deletes the matched text). new_str must differ from old_str.\n' +
      '- The tool refuses to edit a file that changed on disk since your last read — re-read it first.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file' },
        old_str: {
          type: 'string',
          description:
            'The exact text to replace, copied verbatim from the file. Must be unique in the file (or use replace_all). Can be one line or multiple lines. Ignored when edits[] is provided.',
        },
        new_str: {
          type: 'string',
          description: 'The replacement text. Set to empty string to delete the matched content. Ignored when edits[] is provided.',
        },
        replace_all: {
          type: 'boolean',
          description: 'Replace every occurrence of old_str (default false: old_str must match exactly once).',
        },
        edits: {
          type: 'array',
          description: 'Batch mode: multiple {old_str, new_str, replace_all?} entries applied to the same file atomically in one call (max 20). Takes precedence over the single old_str/new_str parameters.',
          items: {
            type: 'object',
            properties: {
              old_str: { type: 'string', description: 'Exact text to replace; must be unique in the file unless replace_all is true' },
              new_str: { type: 'string', description: 'Replacement text; empty string deletes' },
              replace_all: { type: 'boolean', description: 'Replace every occurrence of this entry\'s old_str' },
            },
            required: ['old_str', 'new_str'],
          },
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    description: 'List the files and subdirectories of a directory. Returns each entry with its type (dir/file).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the directory' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_files',
    description:
      'Find files by glob pattern (e.g. *.ts, test*.json, **/*.spec.ts), recursively. Respects .gitignore when ripgrep is available. Returns up to 100 file paths.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'File name glob pattern (e.g. *.ts, test*.json)' },
        path: { type: 'string', description: 'Absolute path of the root directory to search' },
      },
      required: ['pattern', 'path'],
    },
  },
  {
    name: 'search_content',
    description:
      'Search file contents with a regular expression. Returns up to 100 matching lines as "path:line: text"; long lines are truncated to 500 chars.\n' +
      'Usage notes: pattern uses regex syntax (e.g. "log.*Error", "function\\s+\\w+"). Use filePattern to filter files (e.g. *.ts). Use ignoreCase for case-insensitive matching. No matches returns a clear message.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for' },
        path: { type: 'string', description: 'Absolute path of the directory to search' },
        filePattern: { type: 'string', description: 'Optional file name glob filter (e.g. *.ts)' },
        ignoreCase: { type: 'boolean', description: 'Case-insensitive search (default false)' },
      },
      required: ['pattern', 'path'],
    },
  },
]

const shellTools: ToolDefinition[] = [
  {
    name: 'execute_command',
    description:
      'Execute a command in the terminal. On Windows the default is cmd.exe (use shell=powershell for PowerShell cmdlets); on macOS/Linux the default is the POSIX shell /bin/sh (use shell=bash or shell=zsh for a specific POSIX shell).\n' +
      'Usage:\n' +
      '- Prefer the dedicated tools instead of shell commands: read_file over cat/type, write_file/search_replace over echo/Set-Content/Out-File, search_files/search_content over find/Select-String. Reserve this tool for running programs, git, npm, package managers, and other system operations.\n' +
      '- Commands wait in the foreground for 120000 ms by default. Pass timeout (ms, max 600000) to change this budget.\n' +
      '- Output over 50000 chars is truncated and the full output is saved to a file whose path is returned — use read_file with offset/limit to inspect it instead of re-running the command.\n' +
      '- cmd notes: quote paths containing spaces with double quotes; chain commands with &&; %% for a literal %. PowerShell notes: URLs containing & must be quoted; use single-quoted strings to avoid $ expansion. POSIX notes: single-quote paths with spaces; use && to chain; /bin/sh -c is used by default.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command to execute' },
        cwd: { type: 'string', description: 'Working directory (optional, defaults to the current project directory)' },
        shell: { type: 'string', description: 'Shell type: Windows uses cmd (default) or powershell; macOS/Linux uses sh (default), bash or zsh. cmd/powershell on POSIX fall back to /bin/sh for compatibility.', enum: ['cmd', 'powershell', 'sh', 'bash', 'zsh'] },
        timeout: { type: 'number', description: 'Timeout in milliseconds (default 120000, max 600000). The process tree is killed when it expires.' },
      },
      required: ['command'],
    },
  },
]

function withCommandTaskOptions(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    description: tool.description +
      '\n- Set run_in_background=true for a server or long-running command. The main conversation receives a task ID immediately. Eligible commands that reach their foreground timeout keep running in the background. The host delivers the result on completion. After launch, continue independent work or end this turn and let the notification resume the conversation. Do not sleep, poll, or call computer_wait to wait for the command to finish.',
    parameters: {
      ...tool.parameters,
      properties: {
        ...(tool.parameters as { properties?: Record<string, unknown> }).properties,
        timeout: { type: 'number', description: 'Foreground wait budget in milliseconds (default 120000, max 600000). Eligible commands can continue in the background.' },
        run_in_background: { type: 'boolean', description: 'Start as a background task in the main conversation.' },
      },
    },
  }
}

const webTools: ToolDefinition[] = [
  {
    name: 'web_search',
    description: 'Search the internet for real-time information, news, or documentation. Returns a list of results with title, snippet and URL (default 5, max 10). Do not call it for information you already know.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords' },
        count: { type: 'number', description: 'Number of results, default 5, max 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_fetch',
    description:
      'Fetch a URL and return the page as readable text (HTML converted). Content is capped (default 30000 chars, max 100000 via maxLength).\n' +
      'Usage: use for reading web articles, docs, or API responses found via web_search. Only http:// and https:// URLs are allowed.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to fetch (must start with http:// or https://)' },
        maxLength: { type: 'number', description: 'Maximum characters to return, default 30000, max 100000' },
      },
      required: ['url'],
    },
  },
]

const memoryTools: ToolDefinition[] = [
  {
    name: 'save_memory',
    description:
      'Persist a structured memory note under .clerkbox/memory/ with frontmatter and an updated MEMORY.md index. Use for durable facts: user preferences, feedback, project decisions, external references.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Memory name (Chinese or English; slugified into the file name)' },
        type: { type: 'string', description: 'Memory type', enum: ['user', 'feedback', 'project', 'reference'] },
        description: { type: 'string', description: 'One-line summary (written to frontmatter and the MEMORY.md index line)' },
        content: { type: 'string', description: 'Full memory content (markdown)' },
        scope: { type: 'string', enum: ['user', 'project'], description: 'Memory scope: user=global (shared across sessions, default), project=current working directory. User identity/preferences/feedback → user; project decisions → project.' },
      },
      required: ['name', 'type', 'description', 'content'],
    },
  },
  {
    name: 'search_memory',
    description: 'Search memory notes by keyword or type. Without parameters, lists all memory entries.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords (matched against name/description/content)' },
        type: { type: 'string', description: 'Filter by type', enum: ['user', 'feedback', 'project', 'reference'] },
      },
    },
  },
]

const MAX_WAIT_AGENT_IDS = 20
const DEFAULT_WAIT_AGENT_TIMEOUT_MS = 30_000
const MAX_WAIT_AGENT_TIMEOUT_MS = 120_000

const agentTools: ToolDefinition[] = [
  {
    name: 'spawn_agent',
    description:
      'Spawn a sub-agent that executes an independent subtask in an isolated context with its own toolset and history, returning a result summary. Multiple spawn_agent calls in one message run in parallel — issue them in the same message to fan out.\n' +
      'Usage notes:\n' +
      '- Use for parallelizable independent research/queries, or to keep bulky exploration output out of the main context. Do NOT use for a single known file lookup — read_file/search directly is faster.\n' +
      '- Once work is delegated, do not duplicate it yourself: continue with other work or wait for the result.\n' +
      '- The sub-agent sees none of this conversation: put the task goal, relevant context (paths, constraints, what you already tried), and the expected output format entirely in the prompt. State whether it should only research or also write code.\n' +
      '- For long-running or exploratory subtasks you do not need immediately, set run_in_background: true: the call returns immediately with an agentId, the agent keeps running, and a completion notification is delivered to you automatically. Do not poll and do not duplicate its work.\n' +
      '- Every completed sub-agent reports its agentId. To continue or follow up with a finished agent, use send_message_to_agent with that agentId instead of re-spawning with a fresh prompt.',
    parameters: {
      type: 'object',
      properties: {
        agent_type: {
          type: 'string',
          description: 'Sub-agent type. Available: explore (read-only reconnaissance), general (general tasks), or a custom agent type.',
        },
        prompt: {
          type: 'string',
          description: 'Complete task instructions for the sub-agent: goal, context, expected output format. It must be self-contained.',
        },
        run_in_background: {
          type: 'boolean',
          description: 'Set to true to run this agent in the background: you get an agentId immediately and will be notified when it completes.',
        },
      },
      required: ['agent_type', 'prompt'],
    },
  },
  {
    name: 'send_message_to_agent',
    description:
      'Send a follow-up message to a previously spawned sub-agent by its agentId (every spawn_agent result includes one).\n' +
      '- If the agent is still running, the message is delivered on its next turn (steering).\n' +
      '- If the agent has completed, it resumes in the background with its full prior conversation and you will be notified of the new result. Prefer this over re-spawning: the agent keeps its context.\n' +
      'Your plain text output is NOT visible to any sub-agent — this tool is the only way to reach one.',
    parameters: {
      type: 'object',
      properties: {
        agent_id: {
          type: 'string',
          description: 'The agentId of the target sub-agent (from a spawn_agent or send_message_to_agent result).',
        },
        message: {
          type: 'string',
          description: 'The follow-up instruction or question. It must be self-contained enough for the agent to act on.',
        },
      },
      required: ['agent_id', 'message'],
    },
  },
  {
    name: 'wait_agent',
    description:
      'Wait for any of the specified sub-agents in this session to reach a terminal state. Use this when you need a background result before continuing. ' +
      'Use agent IDs from earlier tool results. For a follow-up, wait for send_message_to_agent to acknowledge it before calling wait_agent in a later tool batch. ' +
      'The tool returns a status for every target and whether it timed out. Completion notifications still deliver the results.',
    parameters: {
      type: 'object',
      properties: {
        agent_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_WAIT_AGENT_IDS,
          description: 'One or more agent IDs returned by a previous spawn_agent or send_message_to_agent call.',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_WAIT_AGENT_TIMEOUT_MS,
          description: `Wait duration in milliseconds. Defaults to ${DEFAULT_WAIT_AGENT_TIMEOUT_MS}.`,
        },
      },
      required: ['agent_ids'],
    },
  },
]

const interactiveTools: ToolDefinition[] = [
  {
    name: 'question',
    description: 'Ask the user 1-3 short questions and wait for answers. Each question offers 2-3 mutually exclusive options (the user can also type a custom answer). Use only for key decisions or confirmations — never to request approval to continue working.',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: 'Questions to show, at most 3.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable identifier for mapping answers (snake_case)' },
              header: { type: 'string', description: 'Short title, max 12 characters' },
              question: { type: 'string', description: 'The question in one sentence' },
              options: {
                type: 'array',
                description: '2-3 mutually exclusive options, each with label and description',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    description: { type: 'string' },
                  },
                  required: ['label', 'description'],
                },
              },
            },
            required: ['id', 'header', 'question', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
  {
    name: 'todowrite',
    description:
      'Create or update the task list for the current task. Use proactively for multi-step work (3+ steps): capture the plan, mark exactly one item in_progress while working, and mark items completed immediately when done — do not batch completions. Skip it for single trivial tasks.\n' +
      'Each call must pass the complete current list.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'The complete task list; every call replaces the previous list.',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Task description (imperative form, e.g. "Run tests")' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              completed: { type: 'boolean', description: 'Legacy boolean: true means completed' },
            },
            required: ['text', 'status'],
          },
        },
      },
      required: ['items'],
    },
  },
]

// ── Tool registry ──

export interface SubagentSpawnOptions {
  runInBackground?: boolean
  signal?: AbortSignal
  workflowRunId?: string
  workflowStepKey?: string
}

export interface ToolContext {
  workingDir?: string
  homeDir?: string
  sessionId?: string
  /**
   * 正在执行的那个对话的**标题**。给浮层副标题用：
   * AI 在操控用户桌面时，用户需要能追责「谁在动我的电脑」，而主进程查不到会话标题。
   */
  sessionLabel?: string
  readFileState?: Map<string, ReadFileSnapshot>
  /**
   * 派生一个子代理。前台派生返回完整结果文本（阻塞至子代理结束）；
   * runInBackground 为 true 时立即返回含 agentId 的确认文本，完成后经通知注回主循环。
   * 仅主对话注入；子代理内没有这个闭包（也不在 schema 里）→ 深度恒为 1。
   */
  spawnSubAgent?: (agentType: string, prompt: string, opts?: SubagentSpawnOptions) => Promise<string>
  /** 向已有子代理投递消息（运行中注入 / 终态续跑）。仅主对话注入。 */
  sendMessageToAgent?: (agentId: string, message: string) => Promise<string>
  waitForAgents?: (agentIds: string[], timeoutMs: number) => Promise<string>
  consultAdvisor?: () => Promise<string>
  requestUserInput?: (questions: UserQuestion[]) => Promise<Record<string, string[]>>
  updateTodoList?: (items: TodoItem[]) => void
  /**
   * 上报一张视觉观测（Browser / Computer Use 截图）。
   *
   * 走旁路而不是改 execute 的返回类型：execute 承诺回 `Promise<string>`，那是给模型看的**文字**答案，
   * 二十多个既有工具的 return 语句不该为此整体改写成对象。截图是这次调用的**另一路产物**，
   * 由工具执行时上报、宿主收集，最终挂到 ToolResult.images 上。
   * 只存磁盘路径不存 base64（ToolResult 会落库），协议层发请求前才读回成 data URL。
   */
  recordImage?: (image: ToolResultImage) => void
  /** 本次调用的 toolCallId：快照索引要按它回溯到具体的工具调用 */
  toolCallId?: string
  subAgentId?: string
  signal?: AbortSignal
  /** 主对话接收后台命令的终态。子代理命令依然可以显示实时输出。 */
  onCommandTaskFinished?: (task: CommandTaskSnapshot) => void
  /**
   * 写文件成功后的变更前快照回调（消息撤回 / 改动回滚的采集点）。
   * 只有 write_file / search_replace 会调用；正文不落消息，由宿主落盘并换回索引。
   * 失败/超限时回调内部自行记缺口，不反过来影响这次写入的结果。
   */
  recordFileMutation?: (mutation: FileMutation) => Promise<void>
  /**
   * 工作流实时进度（create_workflow 专用）：每步派发/结算后回调一次快照。
   * 仅主对话注入；子代理没有工作流执行面，恒为空。
   */
  onWorkflowProgress?: (snapshot: WorkflowProgressSnapshot) => void
  /** 承载本次工具调用的 assistant 消息 id：后台工作流 settle 后要更新这条消息里的工具尾巴 */
  assistantMessageId?: string
  /**
   * 后台工作流宿主桥（create_workflow 专用，v2）：settle 时的注回面。
   * 渲染层宿主直写 store/ctx/journal-ipc；主进程宿主走镜像 + 事件。
   * 仅主对话注入；子代理没有工作流执行面，恒为空。
   */
  workflowHost?: {
    /** 把工具结果的 UI 尾巴换成终态（落库，UI 尾巴发模型前剥离） */
    updateToolResultTail(toolCallId: string, content: string): void
    /** 推一条完成通知进注回队列（<workflow-notification>，与后台子代理同一信封） */
    pushNotification(text: string): void
    /** 会话空闲时请求一次无用户消息的续跑（渲染层宿主装配；未装配时静默忽略） */
    requestWake(): void
    /** 落一份运行快照进 journal（崩溃恢复用；失败静默，绝不影响 run） */
    journalPut(run: unknown): void
  }
}

/** Escape a string for safe interpolation into PowerShell double-quoted strings.
 *  Prevents command injection via unescaped ", $, or backtick characters. */
function escapePS(s: string): string {
  return s.replace(/`/g, '``').replace(/\$/g, '`$').replace(/"/g, '`"')
}

/** Escape a string for interpolation into a PowerShell single-quoted string (rg 调用用)。
 *  单引号字符串内唯一的特殊字符就是 ' 本身，双写即可转义。 */
function escapePSsingle(s: string): string {
  return s.replace(/'/g, "''")
}

/** POSIX sh 单引号转义：把 ' 变成 '\''（结束引号、转义一个单引号、重新开启引号）。
 *  PowerShell 的 '' 双写在 sh 里含义不同（会吞掉单引号），所以两套必须分开。 */
function escapeSHsingle(s: string): string {
  return s.replace(/'/g, "'\\''")
}

/** 当前宿主是否 Windows。tool-registry 会同时跑在渲染层（Electron/WebUI）与主进程
 *  agent-host 内；ipc.platform() 三种模式都能返回宿主平台（见 ipc-client.ts）。 */
function isWinPlatform(): boolean {
  return ipc.platform() === 'win32'
}

// ── Ripgrep 探测（进程内缓存；不可用则按平台回退）──

let rgAvailable: boolean | null = null
async function detectRipgrep(): Promise<boolean> {
  if (rgAvailable !== null) return rgAvailable
  try {
    // 走跨平台 executeCommand（Windows=cmd.exe / POSIX=/bin/sh），
    // 不能用 executeCommandWithShell('cmd')——旧写法在 macOS/Linux 上必失败，
    // 会把 rgAvailable 永久缓存成 false。
    const r = await ipc.executeCommand('rg --version')
    rgAvailable = r.exitCode === 0
  } catch {
    rgAvailable = false
  }
  return rgAvailable
}

// ── 溢出转存：超出上限的输出写入 ~/.clerkbox/tmp/，把路径交还模型 ──

/** 把超大工具输出转存为文件，返回可读路径；失败返回 null（调用方退化为纯截断）。 */
async function spillOutputToTempFile(content: string, ctx: ToolContext | undefined, tag: string): Promise<string | null> {
  const home = ctx?.homeDir
  if (!home) return null
  const fileName = `${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.log`
  const sep = home.includes('\\') ? '\\' : '/'
  const spillPath = `${home.replace(/[\\/]+$/, '')}${sep}.clerkbox${sep}tmp${sep}${fileName}`
  try {
    await ipc.writeFile(spillPath, content)
    return spillPath
  } catch {
    return null
  }
}

/** 文件不存在时，在同目录找名字相近的候选文件，生成 "Did you mean" 提示（减少模型的无效往返）。 */
async function suggestSimilarFiles(path: string): Promise<string> {
  try {
    const dirEnd = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
    if (dirEnd <= 0) return ''
    const dir = path.slice(0, dirEnd)
    const base = path.slice(dirEnd + 1)
    if (!base) return ''
    const entries = await ipc.listDir(dir)
    const lower = base.toLowerCase()
    const candidates = entries
      .map((e) => e.name)
      .filter((n) => n.toLowerCase() !== lower)
      .filter((n) => n.toLowerCase().includes(lower) || lower.includes(n.toLowerCase()))
      .slice(0, 3)
    if (candidates.length === 0) return ''
    const sep = path.includes('\\') ? '\\' : '/'
    return `\n\nDid you mean one of these?\n${candidates.map((c) => `- ${dir}${sep}${c}`).join('\n')}`
  } catch {
    return ''
  }
}

// ── search_replace 匹配辅助：三级回退定位 ──

/** Unicode 归一化折叠表（全部为 1:1 单字符映射，折叠后索引可直接映射回原串）。
 *  模型从 read_file 输出复制文本时经常把弯引号写成直引号、带进 NBSP/全角空格，
 *  或文件使用 en/em dash——精确匹配失败后用折叠空间重试，命中则按文件真实区间替换。 */
const CHAR_FOLDS: Array<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B]/g, "'"],
  [/[\u201C\u201D\u201E\u201F]/g, '"'],
  [/[\u00A0\u2007\u202F\u3000]/g, ' '],
  [/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, '-'],
]

function foldChars(s: string): string {
  let out = s
  for (const [re, rep] of CHAR_FOLDS) out = out.replace(re, rep)
  return out
}

/** 非重叠地找出 needle 在 haystack 中的所有出现区间。 */
function exactRanges(haystack: string, needle: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  let from = 0
  for (;;) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) break
    ranges.push({ start: idx, end: idx + needle.length })
    from = idx + needle.length
  }
  return ranges
}

type LocateResult =
  | { kind: 'ok'; ranges: Array<{ start: number; end: number }>; fuzzy: boolean }
  | { kind: 'not-found' }
  | { kind: 'ambiguous'; count: number; firstStarts: number[] }

/** 把文本行尾统一为 LF（\r\n 与孤立的 \r 都归一，与 formatReadResult 的显示口径一致） */
function normalizeLf(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** 计算字符下标对应的行号（1-indexed），用于 ambiguous 错误的行号列表 */
function lineNumberOfIndex(content: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line++
  }
  return line
}

/**
 * 在 content（LF 归一化文本）中定位 oldStr，两级回退：
 * 1. 精确匹配 → 2. Unicode 归一化折叠（弯引号/NBSP/dash 等隐形差异）。
 * （CRLF 差异无需单独一级：调用方已把两侧都归一为 LF，模型从剪贴板带回的
 *  \r\n 会在精确匹配阶段直接命中。）
 * replaceAll=false 时要求恰好一个匹配，多于一个返回 ambiguous（附前 3 处行号）。
 */
function locateEditRanges(content: string, oldStr: string, replaceAll: boolean): LocateResult {
  const pick = (ranges: Array<{ start: number; end: number }>, fuzzy: boolean): LocateResult => {
    if (!replaceAll && ranges.length > 1) {
      return { kind: 'ambiguous', count: ranges.length, firstStarts: ranges.slice(0, 3).map((r) => r.start) }
    }
    return { kind: 'ok', ranges: replaceAll ? ranges : [ranges[0]!], fuzzy }
  }
  const ranges = exactRanges(content, oldStr)
  if (ranges.length > 0) return pick(ranges, false)
  // 第 2 级：Unicode 归一化重试（1:1 字符映射，索引直接适用于原文）
  const folded = exactRanges(foldChars(content), foldChars(oldStr))
  if (folded.length > 0) return pick(folded, true)
  return { kind: 'not-found' }
}

/** Format file content with line numbers for AI readability（分页 + 50KB 上限 + 可行动的续读提示） */
function formatReadResult(raw: string, offset: number, limit: number, path: string): string {
  // Normalize line endings to LF for consistent display
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const allLines = normalized.split('\n')
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop()
  const total = allLines.length

  if (total === 0) {
    return '(Empty file)'
  }
  if (offset > total) {
    return `Error: offset ${offset} is beyond end of file (${total} lines total). Re-read with offset=${total > 0 ? total : 1} or without offset.`
  }

  const end = Math.min(offset - 1 + limit, total)
  const padding = String(total).length
  let out = ''
  let shown = 0
  for (let i = offset - 1; i < end; i++) {
    const original = allLines[i]
    const line = original.length > MAX_READ_LINE_CHARS
      ? original.slice(0, MAX_READ_LINE_CHARS) + `... (line truncated to ${MAX_READ_LINE_CHARS} chars)`
      : original
    const rendered = `${String(i + 1).padStart(padding, ' ')}│ ${line}\n`
    if (out.length + rendered.length > MAX_READ_BYTES) {
      if (shown === 0) {
        // 单行就超过 50KB：给模型一条可行动的抽取指引，而不是空手而归
        return `[Line ${offset} exceeds the 50KB display limit and cannot be shown. Extract it via execute_command, e.g. PowerShell: Get-Content "${path}" | Select-Object -Skip ${offset - 1} -First 1]`
      }
      break
    }
    out += rendered
    shown++
  }

  const lastShown = offset - 1 + shown
  if (lastShown < total) {
    out += `\n(Showing lines ${offset}-${lastShown} of ${total}. Use offset=${lastShown + 1} to continue.)`
  } else {
    out += `\n(End of file - total ${total} lines)`
  }
  return out
}

/** read_image 工具实现：读取图片元数据 + canvas 降采样统计主色调 */
async function analyzeImageFile(path: string): Promise<string> {
  const dataUrl = await ipc.readImageFileBase64(path)
  const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] || 'unknown'
  const formatNames: Record<string, string> = {
    'image/png': 'PNG',
    'image/jpeg': 'JPEG',
    'image/gif': 'GIF',
    'image/webp': 'WebP',
    'image/bmp': 'BMP',
    'image/svg+xml': 'SVG',
  }
  const format = formatNames[mime] || mime

  // 文件大小从 base64 长度推算（避免 atob 整段解码大文件）
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  const sizeBytes = Math.floor((b64.length * 3) / 4) - padding

  // 解码拿像素尺寸
  const img = new Image()
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error('图片解码失败（格式不支持或文件损坏）'))
    img.src = dataUrl
  })
  const w = img.naturalWidth
  const h = img.naturalHeight
  if (w === 0 || h === 0) throw new Error('无法确定图片尺寸（SVG 未声明宽高？）')

  // 主色调：降采样到最多 64×64，逐像素按 32 级量化桶统计
  const SAMPLE = 64
  const scale = Math.min(1, SAMPLE / Math.max(w, h))
  const cw = Math.max(1, Math.round(w * scale))
  const ch = Math.max(1, Math.round(h * scale))
  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('无法创建 canvas 上下文')
  ctx.drawImage(img, 0, 0, cw, ch)
  const data = ctx.getImageData(0, 0, cw, ch).data
  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>()
  let opaque = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 32) continue // 跳过近透明像素
    opaque++
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const key = `${r >> 5}-${g >> 5}-${b >> 5}`
    const cur = buckets.get(key) || { count: 0, r: 0, g: 0, b: 0 }
    cur.count++
    cur.r += r
    cur.g += g
    cur.b += b
    buckets.set(key, cur)
  }
  const top = Array.from(buckets.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map((v) => {
      const r = Math.round(v.r / v.count)
      const g = Math.round(v.g / v.count)
      const b = Math.round(v.b / v.count)
      const hex = '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase()
      return `${hex} ${((v.count / Math.max(1, opaque)) * 100).toFixed(0)}%`
    })

  const sizeStr = sizeBytes > 1024 * 1024
    ? `${(sizeBytes / 1024 / 1024).toFixed(2)} MB`
    : `${(sizeBytes / 1024).toFixed(1)} KB`
  return [
    `📷 图片: ${path}`,
    `格式: ${format} · 尺寸: ${w}×${h}px · 大小: ${sizeStr}`,
    `主色调: ${top.length > 0 ? top.join(', ') : '(全透明)'}`,
  ].join('\n')
}

/**
 * Generate a unified diff between old and new content.
 * Returns a human-readable summary of the change.
 */
function generateDiff(oldContent: string, newContent: string): string {
  const oldLines = oldContent.split('\n')
  const newLines = newContent.split('\n')
  const oldLen = oldLines.length
  const newLen = newLines.length
  const lineDiff = newLen - oldLen
  if (lineDiff > 0) return `(+${lineDiff} lines)`
  if (lineDiff < 0) return `(${lineDiff} lines)`
  if (oldContent !== newContent) return '(content changed)'
  return '(no change)'
}

class ToolRegistry {
  private builtinDefinitions: ToolDefinition[]
  private mcpDefinitions: ToolDefinition[] = []
  /** 能力开关快照：由 setAgentActionCapabilities 注入。关闭时这些工具不进模型可见列表 */
  private agentActionsEnabled = { browser: false, computer: false }

  constructor() {
    // appTools 放在最后：自我管控工具与内建文件/命令工具语义不同（只读、宿主内生），
    // 排末尾让模型先按能力族浏览，最后才是「问宿主自己」的辅助能力。
    // 定时任务工具排在交互工具之后：它写的是宿主应用的状态，且落点同样是「待用户确认」。
    this.builtinDefinitions = [...fileTools, ...shellTools, ...webTools, ...memoryTools, ...agentTools, ...interactiveTools, ...SCHEDULE_TOOLS, ...BROWSER_TOOLS, ...COMPUTER_TOOLS, ...APP_TOOLS, ...WORKFLOW_TOOLS]
  }

  /**
   * 注入 Browser/Computer Use 能力开关。
   * 关闭时不是「留着工具、执行时报错」，而是**从定义里摘掉** ——
   * 模型看不到的工具不会浪费 token，也不会试探性调用；真要用时先在设置里打开。
   */
  setAgentActionCapabilities(caps: { browser: boolean; computer: boolean }): void {
    this.agentActionsEnabled = { ...this.agentActionsEnabled, ...caps }
  }

  /** 注入当前已连接 MCP 服务器提供的工具（mcp-store 同步后调用） */
  setMcpTools(tools: McpToolInfo[]): void {
    this.mcpDefinitions = tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))
  }

  /** Get all tool definitions */
  get definitions(): ToolDefinition[] {
    return [...this.builtinDefinitions, ...this.mcpDefinitions]
  }

  /**
   * 按会话锁定的 harness 模式取工具定义：兼容模式对内置工具做过滤/描述覆盖
   * （见 harness-modes.ts，工具名与实现不变）。MCP 工具默认保留；仅
   * dsh-minimal 例外——官方 minimal 组合不挂任何 MCP 插件，故一并裁剪。
   *
   * Agent 动作工具（browser_/computer_）在这里统一按开关裁剪。
   * 放在这一层而不是模型请求前另做一遍，是因为兼容模式的 transformTools 也是
   * 在这里跑的：两处过滤要共用同一个出口，否则某个 harness 模式会把它们漏回来。
   */
  getDefinitionsForMode(mode: HarnessMode, allowBackgroundCommands = true): ToolDefinition[] {
    const visible = this.builtinDefinitions.filter((t) => this.isAgentActionDefinitionVisible(t.name))
    const addCommandOptions = (tools: ToolDefinition[]) => allowBackgroundCommands && ipc.supportsCommandTasks?.()
      ? tools.map((t) => t.name === 'execute_command' ? withCommandTaskOptions(t) : t)
      : tools
    if (mode === 'default') {
      // 描述三要素（When to use / When NOT / 失败语义）只追加在 default 模式：
      // harness 兼容模式各自有简短描述哲学，不灌模板话。返回新对象，不 mutate 注册表。
      const guided = addCommandOptions(applyToolDescriptionGuides(visible))
      return this.mcpDefinitions.length === 0 ? guided : [...guided, ...this.mcpDefinitions]
    }
    const content = HARNESS_MODE_CONTENT[mode]
    const transform = content.transformTools
    const builtins = addCommandOptions(transform ? transform(visible) : visible)
    return content.includeMcpTools === false ? builtins : [...builtins, ...this.mcpDefinitions]
  }

  private isAgentActionDefinitionVisible(name: string): boolean {
    const family = agentActionFamily(name)
    if (family === 'browser') return this.agentActionsEnabled.browser
    if (family === 'computer') return this.agentActionsEnabled.computer
    return true
  }

  /** Execute a tool by name */
  async execute(name: string, args: Record<string, unknown>, ctx?: ToolContext): Promise<string> {
    switch (name) {
      case 'read_file': {
        const path = String(args.path)
        const offset = Number.isFinite(Number(args.offset)) && Number(args.offset) > 0
          ? Math.floor(Number(args.offset))
          : 1
        const limit = Math.min(
          Number.isFinite(Number(args.limit)) && Number(args.limit) > 0 ? Math.floor(Number(args.limit)) : MAX_READ_LINES,
          MAX_READ_LINES
        )
        try {
          const raw = await ipc.readFile(path)
          // Track read file for post-compaction restoration & edit-staleness checks
          if (ctx?.readFileState) {
            // 同文件同区间且内容未变 → 返回 stub 而非重发全文：
            // 早先的 read 结果仍在上下文中，重复发送浪费 token 并破坏前缀缓存
            const prev = ctx.readFileState.get(path)
            if (prev && prev.content === raw && prev.lastOffset === offset && prev.lastLimit === limit) {
              return 'File unchanged since the last read: the content from the earlier read_file result in this conversation is still current — refer to it instead of re-reading. (Use a different offset/limit if you need another range.)'
            }
            ctx.readFileState.set(path, { content: raw, timestamp: Date.now(), lastOffset: offset, lastLimit: limit })
          }
          return formatReadResult(raw, offset, limit, path)
        } catch (e) {
          const hint = await suggestSimilarFiles(path)
          return `Error: cannot read file ${path} - ${e instanceof Error ? e.message : String(e)}${hint}`
        }
      }
      case 'read_image': {
        const path = String(args.path)
        try {
          return await analyzeImageFile(path)
        } catch (e) {
          return `Error: cannot read image ${path} - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'write_file': {
        const path = String(args.path)
        const content = String(args.content)
        try {
          // 读取旧内容供 diff 元数据（新文件则为空串）
          let oldContent = ''
          let oldReadable = true
          try { oldContent = await ipc.readFile(path) } catch { /* 新文件 */ oldReadable = false }
          // 存在性必须在 writeFile 之前问：写完之后文件当然存在，那一问就把「本轮新建」
          // 错判成「改过已有文件」，快照侧只能记成 unreadable 缺口 —— 新建文件从此永不可回滚，
          // 而且整轮的带文件撤回会被静默挡掉。
          let existedBefore = oldReadable
          if (!oldReadable) {
            // 读不出来可能是「本来就没有」也可能是「存在但读不了」；探测也失败时按存在处理，
            // 宁可记一条缺口也不要把已存在的文件当新建的回删掉。
            try { existedBefore = await ipc.fileExists(path) } catch { existedBefore = true }
          }
          const beforeForSnapshot = existedBefore && oldReadable ? oldContent : null
          await ipc.writeFile(path, content)
          // 写入后同步 read 快照：后续 search_replace 不会误判「文件已被外部修改」
          if (ctx?.readFileState) {
            ctx.readFileState.set(path, { content, timestamp: Date.now() })
          }
          // 变更前快照（撤回/回滚的采集点）：写在成功之后，失败的调用不留孤儿正文
          if (ctx?.recordFileMutation) {
            await ctx.recordFileMutation({
              toolCallId: ctx.toolCallId ?? '',
              toolName: 'write_file',
              path,
              existedBefore,
              before: beforeForSnapshot,
              after: content,
            })
          }
          const diffMeta = computeEditDiff(path, oldContent, content)
          const label = oldContent ? 'File written' : 'File created'
          return `✅ ${label}: ${path} (${content.length} chars) ${generateDiff(oldContent, content)}\n__EDIT_DIFF__:${JSON.stringify(diffMeta)}`
        } catch (e) {
          return `Error: cannot write file ${path} - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'search_replace': {
        const path = String(args.path)

        // ── 参数归一化：单次编辑（old_str/new_str）或批量编辑（edits[]，对同一份原始内容定位、原子应用）──
        interface EditOp { oldStr: string; newStr: string; replaceAll: boolean }
        const parseOp = (raw: unknown, label: string): EditOp | string => {
          if (!raw || typeof raw !== 'object') return `${label}: invalid edit entry`
          const o = raw as Record<string, unknown>
          if (typeof o.old_str !== 'string' || o.old_str.length === 0) {
            return `${label}: old_str must be a non-empty string (use write_file for an intentional full-file rewrite)`
          }
          if (typeof o.new_str !== 'string') return `${label}: new_str must be a string (use "" to delete the matched text)`
          if (o.old_str === o.new_str) return `${label}: old_str and new_str are exactly the same`
          return { oldStr: o.old_str, newStr: o.new_str, replaceAll: o.replace_all === true }
        }
        const ops: EditOp[] = []
        if (Array.isArray(args.edits)) {
          if (args.edits.length === 0) return 'Error: edits must contain at least one {old_str, new_str} entry'
          if (args.edits.length > 20) return 'Error: too many edits in one call (max 20)'
          for (const [i, item] of args.edits.entries()) {
            const op = parseOp(item, `edits[${i}]`)
            if (typeof op === 'string') return `Error: ${op}`
            ops.push(op)
          }
        } else {
          const op = parseOp(args, 'search_replace')
          if (typeof op === 'string') return `Error: ${op}`
          ops.push(op)
        }

        try {
          const rawOriginal = await ipc.readFile(path)

          // ── Staleness check：文件在上次 read_file 之后被外部改动则拒绝编辑 ──
          // 内容比对（而非 mtime）——Windows 上云同步/杀软会无内容变更地刷新 mtime。
          const snapshot = ctx?.readFileState?.get(path)
          if (snapshot && snapshot.content !== rawOriginal) {
            return 'Error: File has been modified since your last read (by the user or another process). Re-read the file with read_file before editing.'
          }

          // BOM：匹配前剥离，写回时原样保留（模型给的 old_str 永远不含隐形 BOM）
          const hadBom = rawOriginal.charCodeAt(0) === 0xFEFF
          const original = hadBom ? rawOriginal.slice(1) : rawOriginal

          // Detect original line endings; read_file 输出恒为 LF（\r\n 与孤立 \r 都归一），
          // 匹配统一在 LF 空间进行，与模型看到的显示口径一致
          const hasCRLF = original.includes('\r\n')
          const normalizedOriginal = normalizeLf(original)

          // ── 定位所有编辑：全部基于同一份原始内容（非增量），避免位置漂移 ──
          interface Located { start: number; end: number; newStr: string; fuzzy: boolean }
          const located: Located[] = []
          for (const [i, op] of ops.entries()) {
            const label = ops.length > 1 ? `edits[${i}]` : 'old_str'
            const loc = locateEditRanges(normalizedOriginal, normalizeLf(op.oldStr), op.replaceAll)
            if (loc.kind === 'ambiguous') {
              const preview = op.oldStr.slice(0, 80).replace(/\n/g, '↵')
              const lineNums = loc.firstStarts.map((s) => lineNumberOfIndex(normalizedOriginal, s)).join(', ')
              const more = loc.count > 3 ? `\n(${loc.count} matches in total, showing the first 3)` : ''
              return `Error: ${label} matches ${loc.count} locations (expected exactly 1). Make it unique.\n` +
                `Match lines: ${lineNums} → "${preview}${op.oldStr.length > 80 ? '...' : ''}"${more}\n\n` +
                `Tip: include 2-3 more surrounding lines in old_str so the string appears only once in the file, or set replace_all=true to replace every occurrence.`
            }
            if (loc.kind === 'not-found') {
              // 相似行提示：old_str 的某个非空行能在文件里找到 → 大概率是空白/不可见字符差异
              const searchLines = op.oldStr.split('\n')
              const sigLine = searchLines.find((l) => l.trim().length > 10)
              if (sigLine) {
                const idx = normalizedOriginal.indexOf(sigLine.trim())
                if (idx !== -1) {
                  const ctxStart = Math.max(0, idx - 50)
                  const ctxEnd = Math.min(normalizedOriginal.length, idx + sigLine.length + 50)
                  const nearby = normalizedOriginal.slice(ctxStart, ctxEnd)
                  return `Error: ${label} not found, but a similar line exists nearby — old_str likely differs in whitespace/indentation or quote style.\n\nNearby file content:\n\`\`\`\n...${nearby}...\n\`\`\`\n\nRe-read the file and make old_str an exact copy of the content.`
                }
              }
              return `Error: ${label} not found in file. Possible causes:\n1. The file was modified (re-read it)\n2. Whitespace/indentation/line-ending mismatch\n3. Invisible characters in the text\n\nRe-read the file with read_file and copy the text to replace exactly (do not paraphrase it).`
            }
            for (const r of loc.ranges) {
              located.push({ start: r.start, end: r.end, newStr: normalizeLf(op.newStr), fuzzy: loc.fuzzy })
            }
          }

          // 重叠检测：两个编辑命中同一区域会互相破坏语义，拒绝执行（原子性：一个不写盘）
          located.sort((a, b) => a.start - b.start)
          for (let i = 1; i < located.length; i++) {
            if (located[i]!.start < located[i - 1]!.end) {
              return 'Error: edits overlap in the file — merge them into a single edit or extend the surrounding context to separate them.'
            }
          }

          // ── 倒序应用（后面的编辑不影响前面编辑的位置）──
          let result = normalizedOriginal
          for (let i = located.length - 1; i >= 0; i--) {
            const m = located[i]!
            result = result.slice(0, m.start) + m.newStr + result.slice(m.end)
          }

          // 写回：恢复原行尾风格与 BOM
          const finalResult = (hadBom ? '\uFEFF' : '') + (hasCRLF ? result.replace(/\n/g, '\r\n') : result)
          await ipc.writeFile(path, finalResult)

          // 写入后同步 read 快照，保证连续编辑的过期检测基于最新内容
          if (ctx?.readFileState) {
            ctx.readFileState.set(path, { content: finalResult, timestamp: Date.now() })
          }

          // 变更前快照：存 rawOriginal（写盘前的原始字节，含 BOM 与原行尾），
          // 不是归一化后的 normalizedOriginal —— 回滚还原的是磁盘上的原样。
          if (ctx?.recordFileMutation) {
            await ctx.recordFileMutation({
              toolCallId: ctx.toolCallId ?? '',
              toolName: 'search_replace',
              path,
              existedBefore: true,
              before: rawOriginal,
              after: finalResult,
            })
          }

          const diff = generateDiff(normalizedOriginal, result)
          const diffMeta = computeEditDiff(path, normalizedOriginal, result)
          const fuzzyCount = located.filter((m) => m.fuzzy).length
          const fuzzyNote = fuzzyCount > 0
            ? ` (${fuzzyCount} matched via Unicode normalization — curly quotes/NBSP/dash differences were auto-corrected)`
            : ''
          return `✅ File edited: ${path} ${diff}\nApplied ${located.length} edit(s)${fuzzyNote}` +
            `\n__EDIT_DIFF__:${JSON.stringify(diffMeta)}`
        } catch (e) {
          const hint = await suggestSimilarFiles(path)
          return `Error: search_replace failed for ${path} - ${e instanceof Error ? e.message : String(e)}${hint}`
        }
      }
      case 'list_dir': {
        const path = String(args.path)
        try {
          const entries = await ipc.listDir(path)
          if (entries.length === 0) {
            return 'Directory is empty'
          }
          const dirs = entries.filter((e) => e.isDirectory).map((e) => `📁 ${e.name}/`)
          const files = entries.filter((e) => e.isFile).map((e) => `📄 ${e.name}`)
          return [...dirs, ...files].join('\n')
        } catch (e) {
          return `Error: cannot list directory ${path} - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'search_files': {
        const pattern = String(args.pattern)
        const path = String(args.path)
        const win = isWinPlatform()
        try {
          let result: { stdout: string; stderr: string; exitCode: number }
          if (await detectRipgrep()) {
            // rg 命令用单引号包裹路径/pattern。Windows 下 cmd.exe 不认单引号，
            // 仍走 PowerShell（既有行为）；POSIX 下走跨平台 executeCommand(/bin/sh)。
            const q = win ? escapePSsingle : escapeSHsingle
            const cmd = `rg --files '${q(path)}' --glob '${q(pattern)}' --hidden --no-messages`
            result = win
              ? await ipc.executeCommandWithShell(cmd, path, 'powershell')
              : await ipc.executeCommand(cmd, undefined)
          } else if (win) {
            const safePath = escapePS(path)
            const safePattern = escapePS(pattern)
            result = await ipc.executeCommandWithShell(
              `Get-ChildItem -Path "${safePath}" -Filter "${safePattern}" -Recurse -File | Select-Object -First ${SEARCH_MAX_ENTRIES} FullName | Format-Table -HideTableHeaders`,
              path,
              'powershell'
            )
          } else {
            // POSIX 无 rg：用 find 回退。path 可能是不存在的目录或普通文件，
            // 故不作为 cwd 传给 spawn（否则 ENOTDIR），一律用绝对路径作 find 起点。
            const q = escapeSHsingle
            result = await ipc.executeCommand(
              `find '${q(path)}' -type f -name '${q(pattern)}' -print 2>/dev/null | head -n ${SEARCH_MAX_ENTRIES}`,
              undefined
            )
          }
          const lines = result.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
          if (result.exitCode !== 0 && lines.length === 0 && result.stderr.trim()) {
            return `Error: file search failed - ${result.stderr.trim()}`
          }
          if (lines.length === 0) {
            return `No files matching "${pattern}" found`
          }
          const shown = lines.slice(0, SEARCH_MAX_ENTRIES)
          const tail = lines.length > SEARCH_MAX_ENTRIES
            ? `\n(${lines.length} files found, showing first ${SEARCH_MAX_ENTRIES}. Refine the pattern or path to narrow the results.)`
            : ''
          return shown.join('\n') + tail
        } catch (e) {
          return `Error: file search failed - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'search_content': {
        const pattern = String(args.pattern)
        const path = String(args.path)
        const filePattern = args.filePattern ? String(args.filePattern) : ''
        const ignoreCase = args.ignoreCase === true
        const win = isWinPlatform()
        try {
          let result: { stdout: string; stderr: string; exitCode: number }
          if (await detectRipgrep()) {
            const q = win ? escapePSsingle : escapeSHsingle
            const parts = ['rg --line-number --no-heading --color never --hidden --no-messages']
            if (ignoreCase) parts.push('-i')
            if (filePattern) parts.push(`--glob '${q(filePattern)}'`)
            parts.push(`-e '${q(pattern)}'`)
            parts.push(`'${q(path)}'`)
            const cmd = parts.join(' ')
            result = win
              ? await ipc.executeCommandWithShell(cmd, path, 'powershell')
              : await ipc.executeCommand(cmd, undefined)
          } else if (win) {
            const safePath = escapePS(path)
            const safePattern = escapePS(pattern)
            const safeFilePattern = escapePS(filePattern || '*')
            const cmd = filePattern
              ? `Get-ChildItem -Path "${safePath}" -Filter "${safeFilePattern}" -Recurse -File | Select-String -Pattern "${safePattern}" | Select-Object -First 30 | ForEach-Object { "$($_.Filename):$($_.LineNumber): $($_.Line.Trim())" }`
              : `Select-String -Path "${safePath}\\*" -Pattern "${safePattern}" -Recurse | Select-Object -First 30 | ForEach-Object { "$($_.Filename):$($_.LineNumber): $($_.Line.Trim())" }`
            result = await ipc.executeCommandWithShell(cmd, path, 'powershell')
          } else {
            // POSIX 无 rg：grep -rn 回退。用 --include 实现 filePattern，
            // 路径/pattern 全部 sh 单引号转义；不作为 cwd 传 spawn 以避免 ENOTDIR。
            const q = escapeSHsingle
            const grepParts = ['grep', '-r', '-n', '--color', 'never']
            if (ignoreCase) grepParts.push('-i')
            if (filePattern) grepParts.push(`--include='${q(filePattern)}'`)
            grepParts.push(`-e '${q(pattern)}'`)
            grepParts.push(`'${q(path)}'`)
            result = await ipc.executeCommand(
              `${grepParts.join(' ')} 2>/dev/null | head -n ${SEARCH_MAX_ENTRIES}`,
              undefined
            )
          }
          const lines = result.stdout.split('\n').map((l) => (l.length > SEARCH_MAX_LINE_CHARS ? l.slice(0, SEARCH_MAX_LINE_CHARS) + '... [truncated]' : l)).filter((l) => l.trim())
          // 无匹配时 rg/grep 的 exitCode=1，但 stderr 为空（rg 用 --no-messages、
          // POSIX 回退用 2>/dev/null）；仅当「无任何输出且 stderr 有内容」才判为错误。
          if (result.exitCode !== 0 && lines.length === 0 && result.stderr.trim()) {
            return `Error: content search failed - ${result.stderr.trim()}`
          }
          if (lines.length === 0) {
            return `No matches found for "${pattern}"`
          }
          const shown = lines.slice(0, SEARCH_MAX_ENTRIES)
          const tail = lines.length > SEARCH_MAX_ENTRIES
            ? `\n(${lines.length} matches, showing first ${SEARCH_MAX_ENTRIES}. Use a more specific pattern, path or filePattern.)`
            : ''
          return shown.join('\n') + tail
        } catch (e) {
          return `Error: content search failed - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'execute_command': {
        const command = String(args.command)
        const cwd = args.cwd ? String(args.cwd) : undefined
        // Windows 默认 cmd.exe；macOS/Linux 默认 /bin/sh（handler 会把 cmd/powershell
        // 也兜底到 /bin/sh，所以显式指定时不会 ENOENT）。
        const defaultShell = isWinPlatform() ? 'cmd' : 'sh'
        const shellType = args.shell ? String(args.shell) : defaultShell
        const timeoutMs = Math.min(
          Number.isFinite(Number(args.timeout)) && Number(args.timeout) > 0 ? Math.floor(Number(args.timeout)) : COMMAND_DEFAULT_TIMEOUT_MS,
          COMMAND_MAX_TIMEOUT_MS
        )
        try {
          const runInBackground = args.run_in_background === true
          const notify = ctx?.onCommandTaskFinished
          const sessionId = ctx?.sessionId
          const toolCallId = ctx?.toolCallId
          const tracked = ipc.supportsCommandTasks?.() && !!sessionId && !!toolCallId
          if (runInBackground && (!tracked || !notify)) {
            return 'Error: Background commands are only available in the main conversation.'
          }
          const signal = ctx?.signal
          if (signal?.aborted) return 'Error: Command stopped.'
          const result = await (async () => {
            if (!tracked) {
              return {
                kind: 'finished' as const,
                ...await ipc.executeCommandWithShell(command, cwd, shellType, sessionId, timeoutMs),
              }
            }
            const call = { sessionId, toolCallId, executionId: makeCommandExecutionId() }
            const onAbort = () => { void ipc.cancelCommandTaskCall(call).catch(() => undefined) }
            signal?.addEventListener('abort', onAbort, { once: true })
            try {
              return await ipc.startCommandTask({
                ...call, subAgentId: ctx?.subAgentId, command, cwd, shellType, timeoutMs,
                runInBackground, allowBackground: !!notify,
              })
            } finally {
              signal?.removeEventListener('abort', onAbort)
            }
          })()
          if (result.kind === 'background') {
            if (notify && sessionId) {
              void ipc.waitForCommandTask(sessionId, result.taskId).then((task) => {
                if (task) notify(task)
              }).catch((error) => console.warn('[command-task] completion unavailable', error))
            }
            const detail = result.reason === 'timeout'
              ? `The command reached its foreground wait budget of ${Math.round(timeoutMs / 1000)}s and moved to the background.`
              : 'The command is running in the background.'
            return `${detail} Task ID: ${result.taskId}. The command is still running. The host automatically reports the result when it exits. If the user only asked to start it, briefly confirm the launch and finish this turn. Continue independent work if there is any. Do not sleep, poll, or use computer_wait for completion.`
          }
          if (result.stopped) return 'Error: Command stopped.'
          let output = ''
          if (result.stdout?.trim()) output += result.stdout.trim()
          if (result.stderr?.trim()) output += `\n[STDERR] ${result.stderr.trim()}`
          if (result.exitCode !== 0) output += `\n[Exit code: ${result.exitCode}]`
          if (result.encodingFallback) {
            output += '\n[Encoding: GBK→UTF-8]'
          }
          if (result.timedOut) {
            output += `\n[Command timed out after ${Math.round(timeoutMs / 1000)}s and was killed. If it legitimately needs longer, retry with a larger timeout value in ms (max ${COMMAND_MAX_TIMEOUT_MS}).]`
          }
          if (result.outputTruncated) output = `[Showing recent command output]\n${output}`
          // 输出超限：全量转存临时文件，模型只看尾部（错误通常在末尾），并拿到文件路径
          if (output.length > MAX_COMMAND_OUTPUT_CHARS) {
            const spillPath = await spillOutputToTempFile(output, ctx, 'cmd-output')
            const tail = output.slice(-MAX_COMMAND_OUTPUT_CHARS)
            output = spillPath
              ? `[Output truncated: showing the last ~${MAX_COMMAND_OUTPUT_CHARS} chars. Full output saved to: ${spillPath} — use read_file with offset/limit to inspect it instead of re-running the command.]\n\n${tail}`
              : `${output.slice(0, MAX_COMMAND_OUTPUT_CHARS)}\n\n... [Output truncated at ${MAX_COMMAND_OUTPUT_CHARS} chars]`
          }
          return output || 'Command completed (no output)'
        } catch (e) {
          return `Error: command execution failed - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'web_search': {
        const query = String(args.query)
        const count = typeof args.count === 'number' ? Math.min(args.count, 10) : 5
        try {
          const result = await ipc.webSearch(query, count)
          if ('error' in result) {
            return `Error: ${result.error}`
          }
          if (!Array.isArray(result) || result.length === 0) {
            return `No search results found for "${query}"`
          }
          return result.map((r, i) =>
            `${i + 1}. **${r.title}**\n   ${r.snippet}\n   ${r.url}`
          ).join('\n\n')
        } catch (e) {
          return `Error: search failed - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'web_fetch': {
        const url = String(args.url)
        const maxLength = typeof args.maxLength === 'number' ? args.maxLength : 30000
        try {
          const result = await ipc.webFetch(url, maxLength)
          if ('error' in result) {
            return `Error: ${result.error}`
          }
          return result.content
        } catch (e) {
          return `Error: cannot fetch webpage - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'save_memory': {
        const memName = String(args.name)
        const memType = String(args.type)
        const memDesc = String(args.description)
        const memContent = String(args.content)
        const scope = (args.scope as string) || 'user'
        if (!memName.trim() || memName.length > 200 || memDesc.length > 500 || memContent.length > 900_000) {
          return 'Error: invalid memory name, description or content length'
        }
        if (!['user', 'project'].includes(scope)) {
          return 'Error: memory scope must be user or project'
        }
        if (!['user', 'feedback', 'project', 'reference'].includes(memType)) {
          return 'Error: invalid memory type'
        }
        // 根据 scope 选择目标目录
        const targetDir = scope === 'project' ? ctx?.workingDir : ctx?.homeDir
        if (!targetDir) {
          return scope === 'project'
            ? 'Error: no working directory set; cannot save a project-scoped memory'
            : 'Error: user home directory unavailable; cannot save memory'
        }
        try {
          const slug = slugify(memName)
          const frontmatter = `name: ${memName}\ndescription: ${memDesc}\ntype: ${memType}`
          await ipc.writeMemoryFile(targetDir, slug, frontmatter, memContent)
          const entryLine = `- [${memName}](${slug}.md) — ${memDesc}`
          await ipc.updateMemoryIndex(targetDir, entryLine, slug)
          void ipc.agentMemorySave(scope as 'user' | 'project', slug, memContent, targetDir).catch(() => {})
          const scopeLabel = scope === 'project' ? 'project' : 'global'
          return `✅ Memory saved: ${slug}.md\nType: ${memType}\nScope: ${scopeLabel}\nIndex updated`
        } catch (e) {
          return `Error: failed to save memory - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'search_memory': {
        const query = args.query ? String(args.query).slice(0, 200) : undefined
        const memType = args.type ? String(args.type) : undefined
        if (!ctx?.homeDir && !ctx?.workingDir) {
          return 'Error: no working directory or home directory set; cannot search memory'
        }
        try {
          const results: Array<{ entry: MemoryEntry; scope: string }> = []
          // 搜索全局
          if (ctx.homeDir) {
            const globalEntries = await ipc.searchMemoryFiles(ctx.homeDir, query, memType)
            for (const entry of globalEntries) {
              results.push({ entry, scope: '🌐 global' })
            }
          }
          // 搜索项目级（避免与全局重复）
          if (ctx.workingDir && ctx.workingDir !== ctx.homeDir) {
            const projectEntries = await ipc.searchMemoryFiles(ctx.workingDir, query, memType)
            for (const entry of projectEntries) {
              results.push({ entry, scope: '📁 project' })
            }
          }
          if (query) {
            const cloudResults = await ipc.agentMemorySearch(query, ctx.workingDir, ctx.sessionId).catch(() => [])
            for (const item of cloudResults) {
              results.push({ entry: { filename: 'tencentdb', name: 'TencentDB Agent Memory', description: item.type || null, type: undefined, content: item.content, mtime: 0 }, scope: '☁️ TencentDB' })
            }
          }
          if (results.length === 0) {
            return 'No matching memory found'
          }
          return results.map(({ entry, scope }) =>
            `${scope} 📄 ${entry.filename}\n   Type: ${entry.type || 'uncategorized'}\n   Description: ${entry.description || 'none'}\n   Excerpt: ${entry.content.slice(0, 200)}${entry.content.length > 200 ? '...' : ''}`
          ).join('\n\n')
        } catch (e) {
          return `Error: memory search failed - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'spawn_agent': {
        const agentType = String(args.agent_type)
        const subPrompt = String(args.prompt)
        const runInBackground = args.run_in_background === true
        if (!ctx?.spawnSubAgent) {
          return 'Error: sub-agent spawning is not initialized'
        }
        try {
          const result = await ctx.spawnSubAgent(agentType, subPrompt, { runInBackground })
          return result
        } catch (e) {
          return `Error: sub-agent execution failed - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'send_message_to_agent': {
        const agentId = String(args.agent_id || '')
        const message = String(args.message || '')
        if (!agentId || !message) {
          return 'Error: send_message_to_agent requires both agent_id and message'
        }
        if (!ctx?.sendMessageToAgent) {
          return 'Error: sending messages to sub-agents is not initialized'
        }
        try {
          return await ctx.sendMessageToAgent(agentId, message)
        } catch (e) {
          return `Error: send_message_to_agent failed - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'advisor':
        if (Object.keys(args).length) return 'Error: advisor takes no arguments'
        return ctx?.consultAdvisor ? ctx.consultAdvisor() : 'Error: advisor is not available for this turn'
      case 'wait_agent': {
        if (!ctx?.waitForAgents) return 'Error: waiting for sub-agents is only available in the main conversation'
        const ids = args.agent_ids
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_WAIT_AGENT_IDS ||
            ids.some((id) => typeof id !== 'string' || !id.trim())) {
          return `Error: wait_agent requires between 1 and ${MAX_WAIT_AGENT_IDS} non-empty agent IDs`
        }
        const timeoutMs = args.timeout_ms === undefined ? DEFAULT_WAIT_AGENT_TIMEOUT_MS : args.timeout_ms
        if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_WAIT_AGENT_TIMEOUT_MS) {
          return `Error: wait_agent timeout_ms must be an integer between 1 and ${MAX_WAIT_AGENT_TIMEOUT_MS}`
        }
        return ctx.waitForAgents([...new Set(ids.map((id: string) => id.trim()))], timeoutMs)
      }
      case 'question': {
        if (!ctx?.requestUserInput) return 'Error: question tool is not initialized'
        const raw = Array.isArray(args.questions) ? args.questions : []
        const questions = raw.slice(0, 3).flatMap((item): UserQuestion[] => {
          if (!item || typeof item !== 'object') return []
          const q = item as Record<string, unknown>
          const options = Array.isArray(q.options)
            ? q.options.flatMap((option): Array<{ label: string; description: string }> => {
                if (!option || typeof option !== 'object') return []
                const o = option as Record<string, unknown>
                return typeof o.label === 'string' ? [{ label: o.label, description: typeof o.description === 'string' ? o.description : '' }] : []
              }).slice(0, 3)
            : []
          if (typeof q.question !== 'string' || options.length === 0) return []
          return [{
            id: typeof q.id === 'string' && q.id ? q.id : `question_${Date.now()}`,
            header: typeof q.header === 'string' ? q.header.slice(0, 12) : 'Question',
            question: q.question,
            options,
          }]
        })
        if (questions.length === 0) return 'Error: question requires at least one question with options'
        try {
          const answers = await ctx.requestUserInput(questions)
          return JSON.stringify({ answers })
        } catch (e) {
          return `Error: question was cancelled - ${e instanceof Error ? e.message : String(e)}`
        }
      }
      case 'todowrite': {
        if (!ctx?.updateTodoList) return 'Error: todo tool is not initialized'
        const raw = Array.isArray(args.items) ? args.items : []
        const items = raw.flatMap((item): TodoItem[] => {
          if (!item || typeof item !== 'object') return []
          const value = item as Record<string, unknown>
          if (typeof value.text !== 'string' || !value.text.trim()) return []
          const status = value.completed === true || value.status === 'completed'
            ? 'completed'
            : value.status === 'in_progress' ? 'in_progress' : 'pending'
          return [{ text: value.text.trim(), status }]
        }).slice(0, 50)
        ctx.updateTodoList(items)
        return JSON.stringify({ items })
      }
      case SCHEDULE_TOOL_NAME: {
        return executeScheduledTaskTool(SCHEDULE_TOOL_NAME, args, ctx)
      }
      default: {
        // Agent 动作工具（browser_* / computer_*）：同样不占 switch case 位，实现分别在
        // browser-tools.ts / computer-tools.ts，未命中返回 null 继续往下走。
        // 执行侧再查一次开关：可见性只挡住「模型主动调用」，挡不住重放旧会话里
        // 已写好的调用、兼容模式漏网等情况。用户关了就是关了，fail-closed。
        const family = agentActionFamily(name)
        if (family === 'browser' && !this.agentActionsEnabled.browser) {
          return `Error: ${name} is not available. Turn on "Browser use" in Settings to let the agent control the built-in browser.`
        }
        if (family === 'computer' && !this.agentActionsEnabled.computer) {
          return `Error: ${name} is not available. Turn on "Computer use" in Settings to let the agent control this computer.`
        }
        if (family === 'browser') {
          const browserResult = await executeBrowserTool(name, args ?? {}, ctx)
          if (browserResult !== null) return browserResult
        }
        if (family === 'computer') {
          const computerResult = await executeComputerTool(name, args ?? {}, ctx)
          if (computerResult !== null) return computerResult
        }
        // 自我管控工具（app_*）：全部只读，实现在 app-tools.ts。这里不占 switch case 位，
        // 未命中时返回 null，落到下面的 mcp__ / unknown 分支。
        const appResult = await executeAppTool(name, args ?? {}, ctx)
        if (appResult !== null) return appResult
        // 工作流（create_workflow）：脚本编排子代理，实现在 workflow-tools.ts。
        // 子代理语境拿不到 spawnSubAgent 闭包，执行侧兜底直接报错（schema 层也已隐藏）。
        const workflowResult = await executeWorkflowTool(name, args ?? {}, ctx)
        if (workflowResult !== null) return workflowResult
        // MCP 工具（mcp__<server>__<tool>）：转发到主进程 McpManager 执行
        if (name.startsWith('mcp__')) {
          try {
            const result = await ipc.mcpCallTool(name, args ?? {})
            return result.content
          } catch (e) {
            return `Error: MCP tool call failed ${name} - ${e instanceof Error ? e.message : String(e)}`
          }
        }
        return `Error: unknown tool "${name}"`
      }
    }
  }
}

/** Singleton tool registry instance */
export const toolRegistry = new ToolRegistry()
