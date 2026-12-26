import type { InterfaceMode, ResponseDetailLevel } from '../types/agent'

export const DEFAULT_RESPONSE_DETAIL: Record<InterfaceMode, ResponseDetailLevel> = {
  general: 'concise',
  coding: 'balanced',
}

const RESPONSE_DETAIL_INSTRUCTIONS: Record<ResponseDetailLevel, string> = {
  concise: 'Keep the visible response concise. Lead with the answer or result, include only essential context, and avoid routine narration or repeated summaries. Preserve important caveats and enough evidence to make actions verifiable.',
  balanced: 'Use a moderately concise level of detail. Lead with the result, then provide enough context to make it actionable. For programming tasks, mention relevant files, key changes, and verification. Avoid routine narration.',
  detailed: 'Give a thorough, well-structured response. Explain important decisions, relevant context, and verification results. Include necessary implementation details while avoiding repetition and routine narration.',
}

export function normalizeResponseDetail(value: unknown, fallback: ResponseDetailLevel): ResponseDetailLevel {
  return value === 'concise' || value === 'balanced' || value === 'detailed' ? value : fallback
}

export function resolveResponseDetail(
  mode: InterfaceMode | undefined,
  general: ResponseDetailLevel | undefined,
  coding: ResponseDetailLevel | undefined,
): ResponseDetailLevel {
  const selectedMode = mode === 'general' ? 'general' : 'coding'
  const selected = selectedMode === 'general' ? general : coding
  return normalizeResponseDetail(selected, DEFAULT_RESPONSE_DETAIL[selectedMode])
}

export function responseDetailInstruction(level: ResponseDetailLevel): string {
  return `## Response detail preference\n${RESPONSE_DETAIL_INSTRUCTIONS[level]}`
}
