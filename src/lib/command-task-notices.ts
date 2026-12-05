import type { Message, ToolResult } from '../types/agent'
import type { CommandTaskSnapshot } from '../types/command-task'

export type CommandTaskNotice = Pick<CommandTaskSnapshot, 'id' | 'status' | 'exitCode' | 'output'>

const envelope = /^<background-agent-notifications>\s*([\s\S]*?)\s*<\/background-agent-notifications>$/
const notice = /<(subagent-notification|workflow-notification)\b[^>]*>[\s\S]*?<\/\1>|<command-task-notification id="([a-f0-9-]+)" status="(succeeded|failed|stopped|timed_out)" exitCode="(-?\d+)?">([\s\S]*?)<\/command-task-notification>/gi
const launchReceipt = /^(?:The command is running in the background\.|The command reached its foreground wait budget of \d+s and moved to the background\.) Task ID: ([a-f0-9-]+)\./i

export function commandTaskIdFromResult(result?: ToolResult): string | undefined {
  return result?.content.match(launchReceipt)?.[1]
}

export function parseCommandTaskNotices(message: Message): { tasks: CommandTaskNotice[]; inlineOnly: boolean } {
  const body = message.isSubAgentNotice ? message.content.match(envelope)?.[1] : undefined
  const tasks: CommandTaskNotice[] = []
  if (!body) return { tasks, inlineOnly: false }
  let hasInlineNotice = false
  let remainder = ''
  let end = 0
  for (const match of body.matchAll(notice)) {
    const [block, sibling, id, status, exitCode, text] = match
    remainder += body.slice(end, match.index)
    end = match.index + block.length
    if (sibling) {
      const openingTag = block.slice(0, block.indexOf('>'))
      if (sibling === 'subagent-notification' && openingTag.endsWith(' inline="true"')) {
        hasInlineNotice = true
      } else {
        remainder += block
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
  return { tasks, inlineOnly: (hasInlineNotice || tasks.length > 0) && !(remainder + body.slice(end)).trim() }
}
