/**
 * 分享通道的渲染层包装：把主进程抛出的 `share-error:<code>:<issues>` 还原成结构化失败。
 *
 * Electron 的 IPC 只传 message（且会带一层 "Error invoking remote method ..." 前缀），
 * 所以这里按稳定 code 解码，界面据此出文案而不是显示英文原文。
 */
import { ipc } from '../../lib/ipc-client'
import type {
  ShareAttachmentManifestEntry,
  ShareCreateResult,
  ShareIssue,
  ShareMode,
  ShareSnapshot,
  ShareSummary,
} from '../../types/share'

export type ShareFailureCode =
  | 'share-not-found'
  | 'share-expired'
  | 'share-revoked'
  | 'share-mode-view-only'
  | 'share-import-unconfirmed'
  | 'share-invalid-selection'
  | 'share-corrupt'
  | 'share-attachment-missing'
  | 'share-attachment-too-large'
  | 'share-ttl-out-of-range'
  | 'share-import-failed'
  | 'share-local-only'
  | 'share-unavailable'
  | 'share-unknown'

export interface ShareFailure {
  code: ShareFailureCode
  issues: ShareIssue[]
}

export class ShareFailureError extends Error {
  readonly failure: ShareFailure

  constructor(failure: ShareFailure) {
    super(failure.code)
    this.name = 'ShareFailureError'
    this.failure = failure
  }
}

const KNOWN_CODES: readonly ShareFailureCode[] = [
  'share-not-found',
  'share-expired',
  'share-revoked',
  'share-mode-view-only',
  'share-import-unconfirmed',
  'share-invalid-selection',
  'share-corrupt',
  'share-attachment-missing',
  'share-attachment-too-large',
  'share-ttl-out-of-range',
  'share-import-failed',
  'share-local-only',
  'share-unavailable',
]

export function decodeShareFailure(error: unknown): ShareFailure {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const encoded = /share-error:([a-z-]+):(.*)$/.exec(message)
  if (encoded?.[1]) {
    let issues: ShareIssue[] = []
    try {
      const parsed: unknown = JSON.parse(encoded[2] ?? '[]')
      if (Array.isArray(parsed)) issues = parsed as ShareIssue[]
    } catch {
      issues = []
    }
    const code = KNOWN_CODES.find((item) => item === encoded[1]) ?? 'share-unknown'
    return { code, issues }
  }
  if (/-local-only$/.test(message.trim())) return { code: 'share-local-only', issues: [] }
  return { code: 'share-unknown', issues: [] }
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new ShareFailureError(decodeShareFailure(error))
  }
}

export const shareApi = {
  create: (input: { projection: unknown; ttlMs: number; mode: ShareMode }): Promise<ShareCreateResult> =>
    call(() => ipc.shareCreate(input)),
  list: (): Promise<ShareSummary[]> => call(() => ipc.shareList()),
  revoke: (shareId: string): Promise<void> => call(() => ipc.shareRevoke(shareId)),
  read: (token: string): Promise<ShareSnapshot> => call(() => ipc.shareRead(token)),
  readAttachment: (token: string, attachmentId: string): Promise<{ entry: ShareAttachmentManifestEntry; data: string }> =>
    call(() => ipc.shareReadAttachment(token, attachmentId)),
  /** confirmed 恒为 true：导入按钮本身就在收件人自己的确认之后，调用点没有第二个入口 */
  importShare: (token: string): Promise<{ sessionId: string; messageCount: number; title: string }> =>
    call(() => ipc.shareImport({ token, confirmed: true })),
}

/** 分享链接或裸令牌 → 令牌。链接形态是只读路由 `/share/<token>`。 */
export function extractShareToken(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const match = /\/share\/([^/?#]+)/.exec(trimmed)
  const raw = match?.[1] ?? trimmed
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
