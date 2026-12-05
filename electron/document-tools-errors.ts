/**
 * 文档工具的错误分类：每一种失败都要能对上界面上一句人话，
 * 而不是一律「安装失败」。离线 / 权限 / 校验和 / 无受支持构建各走各的码。
 */
import type { DocumentToolErrorCode } from '../src/types/document-tools'

export class DocumentToolError extends Error {
  readonly code: DocumentToolErrorCode

  constructor(code: DocumentToolErrorCode, message: string) {
    super(message)
    this.name = 'DocumentToolError'
    this.code = code
  }
}

/** 网络不可达（断网 / DNS 挂了 / 连接被拒） */
const OFFLINE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])

const PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS'])

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const candidate = error as { code?: unknown; cause?: unknown }
  if (typeof candidate.code === 'string') return candidate.code
  if (candidate.cause && typeof candidate.cause === 'object') {
    const causeCode = (candidate.cause as { code?: unknown }).code
    if (typeof causeCode === 'string') return causeCode
  }
  return undefined
}

/** 把任意异常收敛成一个带错误码的 DocumentToolError */
export function toDocumentToolError(error: unknown): DocumentToolError {
  if (error instanceof DocumentToolError) return error
  const code = errorCode(error)
  const message = error instanceof Error ? error.message : String(error)
  if (code && PERMISSION_CODES.has(code)) return new DocumentToolError('permission-denied', message)
  if (code && OFFLINE_CODES.has(code)) return new DocumentToolError('offline', message)
  if (code && /^UND_ERR_/.test(code)) return new DocumentToolError('network-error', message)
  return new DocumentToolError('io-error', message)
}
