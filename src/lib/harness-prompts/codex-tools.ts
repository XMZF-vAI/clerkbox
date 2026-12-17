import type { ToolDefinition } from '../../types/agent'

const CODEX_CORE_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'exec_command',
    description: 'Run a one-shot shell command and return its output. Interactive terminal sessions are unavailable.',
    parameters: {
      type: 'object',
      properties: {
        cmd: { type: 'string', description: 'Shell command to execute.' },
        workdir: { type: 'string', description: 'Working directory for the command. Defaults to the session working directory.' },
        shell: {
          type: 'string',
          description: 'Shell binary to launch. The compatibility adapter supports cmd, powershell, sh, bash, and zsh.',
        },
        tty: { type: 'boolean', enum: [false], description: 'Use plain pipes. Omit this or set it to false.' },
        sandbox_permissions: {
          type: 'string',
          enum: ['use_default'],
          description: 'Use the current session permissions. Per-command permission overrides are unavailable.',
        },
      },
      required: ['cmd'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_plan',
    description: 'Updates the task plan. Provide an optional explanation and a list of plan items, each with a step and status. At most one step can be in_progress at a time.',
    parameters: {
      type: 'object',
      properties: {
        explanation: { type: 'string', description: 'Optional explanation for this plan update.' },
        plan: {
          type: 'array',
          description: 'The complete list of plan steps.',
          items: {
            type: 'object',
            properties: {
              step: { type: 'string', description: 'Task step text.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            },
            required: ['step', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['plan'],
      additionalProperties: false,
    },
  },
]

const SUPPORTED_SHELLS = new Set(['cmd', 'powershell', 'sh', 'bash', 'zsh'])
const EXEC_COMMAND_FIELDS = new Set(['cmd', 'workdir', 'shell', 'tty', 'sandbox_permissions'])
const MAX_PLAN_STEPS = 50

/** Replace ClerkBox core tool names with the Codex-facing aliases it can execute. */
export function getCodexCompatibleToolDefinitions(definitions: ToolDefinition[]): ToolDefinition[] {
  const externalTools = definitions.filter((definition) => definition.name.startsWith('mcp__'))
  const localTools = definitions.filter((definition) => !definition.name.startsWith('mcp__'))
  const hasCommandTool = localTools.some((definition) => definition.name === 'execute_command')
  const hasPlanTool = localTools.some((definition) => definition.name === 'todowrite')
  const aliases = CODEX_CORE_TOOL_DEFINITIONS.filter((definition) =>
    definition.name === 'exec_command' ? hasCommandTool : hasPlanTool,
  )

  return [...aliases, ...externalTools]
}

export type CodexToolCallAdapterResult =
  | { name: 'execute_command'; args: Record<string, unknown> }
  | { name: 'todowrite'; args: Record<string, unknown> }
  | { error: string }

/** Map the supported Codex core calls to equivalent ClerkBox core handlers. */
export function adaptCodexToolCall(name: string, args: Record<string, unknown>, platform?: string): CodexToolCallAdapterResult | undefined {
  if (name === 'exec_command') {
    return adaptExecCommand(args, platform)
  }
  if (name === 'update_plan') {
    return adaptUpdatePlan(args)
  }
  return undefined
}

function adaptExecCommand(args: Record<string, unknown>, platform?: string): CodexToolCallAdapterResult {
  const cmd = args.cmd
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return { error: 'Error: exec_command requires a non-empty cmd string.' }
  }

  const unsupportedOption = Object.keys(args).find((key) => !EXEC_COMMAND_FIELDS.has(key))
  if (unsupportedOption) {
    return { error: `Error: Codex compatibility does not support exec_command option "${unsupportedOption}".` }
  }

  if (args.workdir !== undefined && typeof args.workdir !== 'string') {
    return { error: 'Error: exec_command workdir must be a string.' }
  }
  if (args.tty !== undefined && args.tty !== false) {
    return { error: 'Error: Codex compatibility does not support exec_command option "tty" unless set to false.' }
  }
  if (args.sandbox_permissions !== undefined && args.sandbox_permissions !== 'use_default') {
    return { error: 'Error: Codex compatibility does not support exec_command permission overrides.' }
  }
  const shell = typeof args.shell === 'string' ? args.shell : undefined
  if (args.shell !== undefined && (!shell || !SUPPORTED_SHELLS.has(shell))) {
    return { error: `Error: Codex compatibility does not support shell "${String(args.shell)}".` }
  }
  if (shell && platform && (platform === 'win32') !== (shell === 'cmd' || shell === 'powershell')) {
    return { error: `Error: Codex compatibility does not support shell "${shell}" on ${platform}.` }
  }

  return {
    name: 'execute_command',
    args: {
      command: cmd,
      ...(typeof args.workdir === 'string' && args.workdir ? { cwd: args.workdir } : {}),
      ...(shell ? { shell } : {}),
    },
  }
}

function adaptUpdatePlan(args: Record<string, unknown>): CodexToolCallAdapterResult {
  if (!Array.isArray(args.plan)) {
    return { error: 'Error: update_plan requires a plan array.' }
  }
  if (args.plan.length > MAX_PLAN_STEPS) {
    return { error: `Error: update_plan supports at most ${MAX_PLAN_STEPS} steps.` }
  }

  const unsupportedOption = Object.keys(args).find((key) => key !== 'plan' && key !== 'explanation')
  if (unsupportedOption) {
    return { error: `Error: Codex compatibility does not support update_plan option "${unsupportedOption}".` }
  }
  if (args.explanation !== undefined && typeof args.explanation !== 'string') {
    return { error: 'Error: update_plan explanation must be a string.' }
  }

  let inProgressCount = 0
  const items: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> = []
  for (const [index, rawStep] of args.plan.entries()) {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      return { error: `Error: update_plan step ${index + 1} must be an object.` }
    }

    const step = rawStep as Record<string, unknown>
    const unsupportedStepOption = Object.keys(step).find((key) => key !== 'step' && key !== 'status')
    if (unsupportedStepOption) {
      return { error: `Error: Codex compatibility does not support update_plan step option "${unsupportedStepOption}".` }
    }
    if (typeof step.step !== 'string' || !step.step.trim()) {
      return { error: `Error: update_plan step ${index + 1} needs non-empty step text.` }
    }
    if (step.status !== 'pending' && step.status !== 'in_progress' && step.status !== 'completed') {
      return { error: `Error: update_plan step ${index + 1} has an unsupported status.` }
    }
    if (step.status === 'in_progress') inProgressCount += 1
    items.push({ text: step.step, status: step.status })
  }
  if (inProgressCount > 1) {
    return { error: 'Error: update_plan allows at most one in_progress step.' }
  }

  // The parent loop preserves the complete original call, including explanation, in history.
  return { name: 'todowrite', args: { items } }
}
