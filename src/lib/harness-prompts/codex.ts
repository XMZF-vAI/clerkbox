/**
 * GPT-6.3-Astra base instructions and the local core-tool capability mapping.
 * The verbatim upstream model template is in codex-gpt-6.3.ts.
 */
import { CODEX_GPT_6_3_SYSTEM_PROMPT } from './codex-gpt-6.3'

export const CODEX_SYSTEM_PROMPT = CODEX_GPT_6_3_SYSTEM_PROMPT

const CODEX_CORE_TOOLS = new Set([
  'execute_command',
  'read_file',
  'write_file',
  'search_replace',
  'list_dir',
  'search_files',
  'search_content',
  'web_search',
  'web_fetch',
  'spawn_agent',
  'send_message_to_agent',
  'wait_agent',
  'todowrite',
  'question',
])

/** Exposes core coding, research, and delegation equivalents in Codex mode. */
export function codexTransformTools<T extends { name: string; description: string }>(defs: T[]): T[] {
  return defs
    .filter((definition) => CODEX_CORE_TOOLS.has(definition.name))
    .map((definition) => {
      if (definition.name === 'todowrite') {
        return { ...definition, description: 'Keep the current multi-step task plan up to date. This is ClerkBox\'s plan-tracking equivalent.' }
      }
      return definition
    })
}
