import type { ToolDefinition } from '../../types/agent'
import { DSH_STANDARD_SYSTEM_PROMPT_TEMPLATE } from './dsh-standard-prompt'
import {
  getDshCompatibleToolDefinitions,
  getDshToolTarget,
  resolveDshToolCall,
} from './dsh-adapter'

export const DSH_SYSTEM_PROMPT = DSH_STANDARD_SYSTEM_PROMPT_TEMPLATE

/** The desktop prompt only substitutes its official model placeholder. Platform differences live in the tool schema. */
export function renderDshSystemPrompt(model: string, _platform: string): string {
  return DSH_STANDARD_SYSTEM_PROMPT_TEMPLATE.replaceAll('{{model}}', model)
}

export function dshTransformTools(defs: ToolDefinition[], platform = ''): ToolDefinition[] {
  return getDshCompatibleToolDefinitions(defs, platform)
}

export { getDshCompatibleToolDefinitions, getDshToolTarget, resolveDshToolCall }
