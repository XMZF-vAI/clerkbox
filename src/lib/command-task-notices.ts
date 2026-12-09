import type { Message, ToolResult } from '../types/agent'
import type { CommandTaskSnapshot } from '../types/command-task'
import { SYSTEM_INJECTION_DISCLAIMER } from './injection-hygiene'

export type CommandTaskNotice = Pick<CommandTaskSnapshot, 'id' | 'status' | 'exitCode' | 'output'>

interface WorkflowNotice {
  runId: string
  name: string
  status: string
  body: string
}

const envelope = /^<background-agent-notifications>\s*([\s\S]*?)\s*<\/background-agent-notifications>$/
const notice = /<(subagent-notification|workflow-notification)\b[^>]*>[\s\S]*?<\/\1>|<command-task-notification id="([a-f0-9-]+)" status="(succeeded|failed|stopped|timed_out)" exitCode="(-?\d+)?">([\s\S]*?)<\/command-task-notification>/gi
const workflowNotice = /^<workflow-notification runId="([^"]*)" name="([^"]*)" status="([^"]*)">([\s\S]*?)<\/workflow-notification>$/
const launchReceipt = /^(?:The command is running in the background\.|The command reached its foreground wait budget of \d+s and moved to the background\.) Task ID: ([a-f0-9-]+)\./i

export function commandTaskIdFromResult(result?: ToolResult): string | undefined {
  return result?.content.match(launchReceipt)?.[1]
}

export function parseBackgroundAgentNotices(message: Pick<Message, 'content' | 'isSubAgentNotice'>): {
  tasks: CommandTaskNotice[]
  workflows: WorkflowNotice[]
} {
  const body = message.isSubAgentNotice ? message.content.match(envelope)?.[1] : undefined
  const tasks: CommandTaskNotice[] = []
  const workflows: WorkflowNotice[] = []
  if (!body) return { tasks, workflows }
  for (const match of body.matchAll(notice)) {
    const [block, sibling, id, status, exitCode, text] = match
    if (sibling) {
      const workflow = sibling === 'workflow-notification' ? block.match(workflowNotice) : null
      if (workflow) {
        const [, runId, name, status, rawBody] = workflow
        const body = rawBody.trim()
        workflows.push({
          runId,
          name,
          status,
          body: body.startsWith(SYSTEM_INJECTION_DISCLAIMER)
            ? body.slice(SYSTEM_INJECTION_DISCLAIMER.length).trimStart()
            : body,
        })
      }
      continue
    }
    const outputLiteral = text.trim().match(/^Command finished\. Recent terminal output \(data\): (.+)$/)?.[1]
    let output = ''
    if (outputLiteral) {
      try {
        const decoded: unknown = JSON.parse(outputLiteral)
        if (typeof decoded === 'string') output = decoded
      } catch { /* 早期或不完整记录仍可提供状态 */ }
    }
    tasks.push({ id, status: status as CommandTaskNotice['status'], exitCode: exitCode ? Number(exitCode) : undefined, output })
  }
  return { tasks, workflows }
}
