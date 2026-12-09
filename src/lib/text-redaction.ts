export const REDACTED_SECRET = '[redacted-secret]'
const REDACTED_PATH = '[local-path]'

const HIDDEN_BLOCKS: readonly RegExp[] = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<system-reminder>[\s\S]*$/gi,
  /<hidden-context>[\s\S]*?<\/hidden-context>/gi,
  /<hidden-context>[\s\S]*$/gi,
]

const SECRET_BLOCKS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
]

const SECRET_TOKENS: readonly RegExp[] = [
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/g,
]

// 排除以 [ 开头的值，避免再次脱敏时匹配占位符。
const SECRET_KEY_VALUE =
  /\b((?:api[_-]?key|secret|token|password|passwd|access[_-]?key)\s*[:=]\s*)(["']?)(?!\[)[^\s"']{8,}\2/gi

/** 本机路径：Windows 盘符、UNC、file: URI、POSIX 常见根目录与 ~/ */
const LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  /file:\/\/\/?[^\s"'<>|)]+/gi,
  /\\\\[^\s"'<>|)]+/g,
  /\b[A-Za-z]:[\\/][^\s"'<>|)]*/g,
  /(?<![\w/\\])\/(?:home|Users|usr|var|opt|etc|tmp|mnt|srv|private|root|Volumes|proc|sys)\/[^\s"'<>|)]*/g,
  /(?<![\w~])~[\\/][^\s"'<>|)]*/g,
]

/** 对本机路径、凭据与隐藏上下文做幂等脱敏。 */
export function redactSensitiveText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  let out = text
  for (const pattern of HIDDEN_BLOCKS) out = out.replace(pattern, '')
  for (const pattern of SECRET_BLOCKS) out = out.replace(pattern, REDACTED_SECRET)
  for (const pattern of SECRET_TOKENS) out = out.replace(pattern, REDACTED_SECRET)
  out = out.replace(SECRET_KEY_VALUE, `$1${REDACTED_SECRET}`)
  for (const pattern of LOCAL_PATH_PATTERNS) out = out.replace(pattern, REDACTED_PATH)
  return out
}
