/**
 * 本地分享服务实现：不可变快照存储 + 令牌摘要 + 有效期/撤销 + 原子导入。
 *
 * 刻意不依赖 Electron（目录由调用方注入），因此整份契约可以在 node 环境里单测。
 * 托管后端通过 `SharePublisher` 另接，本轮不实现——分享部署与私有远控配对是两条线。
 *
 * 安全边界：
 *  - 原始令牌只在创建时返回一次，落盘只有 sha256 摘要；
 *  - 每次读正文、每次读附件都重新校验有效期与撤销状态（附件没有「先拿到就永久可用」）；
 *  - 发布是「先写 staging，再 rename 成 published」，任何一步失败都删掉 staging，
 *    不留未公开对象；
 *  - 导入先在内存里把整份计划做完并校验，再落库；落库失败回滚整个会话。
 */
import * as fs from 'fs'
import * as path from 'path'
import type {
  ShareAccessDenial,
  ShareAttachmentManifestEntry,
  ShareCreateResult,
  ShareImportTarget,
  ShareIssue,
  ShareLimits,
  ShareMode,
  SharePublisher,
  ShareRecord,
  ShareSnapshot,
  ShareSummary,
} from '../types/share'
import {
  DEFAULT_SHARE_LIMITS,
  canonicalShareSnapshotPayload,
  canImportFromShare,
  evaluateShareAccess,
  sanitizeIncomingProjection,
  utf8ByteLength,
  validateShareSnapshot,
  type ShareProjection,
} from './share-projection'
import { createShareToken, digestShareToken, sha256Hex, shareTokenDigestMatches } from './share-token'
import { messageToRow } from './chat-row'
import type { Message, MessageAttachment } from '../types/agent'

const SHARES_DIR = 'shares'
const STAGING_DIR = 'staging'

/**
 * 拒绝原因 → 稳定错误码。
 *
 * 不用模板拼 `share-${reason}`：`not_found` 拼出来是 `share-not_found`，与契约里的
 * `share-not-found` 差一个字符，HTTP 层会把它落到默认分支（400 而不是 404）。
 */
const ACCESS_DENIAL_CODE: Record<ShareAccessDenial, ShareServiceErrorCode> = {
  not_found: 'share-not-found',
  expired: 'share-expired',
  revoked: 'share-revoked',
}
const RECORD_FILE = 'record.json'
const BLOB_DIR = 'blobs'

export type ShareServiceErrorCode =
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

export class ShareServiceError extends Error {
  readonly code: ShareServiceErrorCode
  readonly issues: ShareIssue[]

  constructor(code: ShareServiceErrorCode, issues: ShareIssue[] = []) {
    super(code)
    this.name = 'ShareServiceError'
    this.code = code
    this.issues = issues
  }
}

export interface ShareServiceOptions {
  storageDir: string
  now?: () => number
  limits?: ShareLimits
  publisher?: SharePublisher
  /** 读取附件字节；默认实现读本机路径或解码 data URL */
  readAttachmentBytes?: (draft: ShareProjection['attachments'][number]) => Promise<Buffer>
  /** 只读地址的基址（如 http://127.0.0.1:5123）；未提供时创建结果里 url 为 null */
  baseUrl?: () => string | null
}

export interface ShareService {
  create(input: { projection: unknown; ttlMs: number; mode: ShareMode }): Promise<ShareCreateResult>
  list(): Promise<ShareSummary[]>
  revoke(shareId: string): Promise<void>
  read(token: string): Promise<ShareSnapshot>
  readAttachment(token: string, attachmentId: string): Promise<{ entry: ShareAttachmentManifestEntry; bytes: Buffer }>
  importShare(input: {
    token: string
    confirmed: boolean
    sessionId: string
    target: ShareImportTarget
    now?: number
  }): Promise<{ sessionId: string; messageCount: number; title: string }>
}

function decodeDataUrl(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(',')
  const payload = comma === -1 ? dataUrl : dataUrl.slice(comma + 1)
  const isBase64 = /^data:[^,]*,/.test(dataUrl) && /;base64/i.test(dataUrl.slice(0, comma))
  return isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8')
}

async function defaultReadAttachmentBytes(draft: ShareProjection['attachments'][number]): Promise<Buffer> {
  if (draft.dataUrl) return decodeDataUrl(draft.dataUrl)
  if (!draft.path) throw new ShareServiceError('share-attachment-missing')
  if (draft.path.includes('\0') || /^[\\/]{2}/.test(draft.path)) throw new ShareServiceError('share-attachment-missing')
  const stat = await fs.promises.stat(draft.path).catch(() => null)
  if (!stat || !stat.isFile()) throw new ShareServiceError('share-attachment-missing')
  return fs.promises.readFile(draft.path)
}

function randomId(): string {
  return `${Date.now().toString(36)}-${createShareToken().slice(0, 16)}`
}

export function createShareService(options: ShareServiceOptions): ShareService {
  const now = options.now ?? (() => Date.now())
  const limits = options.limits ?? DEFAULT_SHARE_LIMITS
  const readBytes = options.readAttachmentBytes ?? defaultReadAttachmentBytes
  const sharesRoot = path.join(options.storageDir, SHARES_DIR)
  const stagingRoot = path.join(options.storageDir, STAGING_DIR)

  const readRecordFile = async (dir: string): Promise<ShareRecord | null> => {
    const raw = await fs.promises.readFile(path.join(dir, RECORD_FILE), 'utf8').catch(() => null)
    if (raw === null) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const value = parsed as Record<string, unknown>
    const snapshot = validateShareSnapshot(value.snapshot)
    if (!snapshot) return null
    // 完整性只对磁盘上原样的值校验，不对白名单重建后的对象校验
    const expected = sha256Hex(canonicalShareSnapshotPayload(snapshot))
    if (expected !== snapshot.snapshotSha256) return null
    if (typeof value.id !== 'string' || !value.id) return null
    if (typeof value.tokenDigest !== 'string' || value.tokenDigest.length !== 64) return null
    if (typeof value.createdAt !== 'number' || typeof value.expiresAt !== 'number') return null
    return {
      id: value.id,
      tokenDigest: value.tokenDigest,
      mode: snapshot.mode,
      createdAt: value.createdAt,
      expiresAt: value.expiresAt,
      revokedAt: typeof value.revokedAt === 'number' ? value.revokedAt : null,
      snapshot,
    }
  }

  const listRecords = async (): Promise<ShareRecord[]> => {
    const entries = await fs.promises.readdir(sharesRoot, { withFileTypes: true }).catch(() => [])
    const records: ShareRecord[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const record = await readRecordFile(path.join(sharesRoot, entry.name))
      if (record) records.push(record)
    }
    return records
  }

  const findByToken = async (token: string): Promise<ShareRecord | null> => {
    if (typeof token !== 'string' || !token) return null
    const records = await listRecords()
    for (const record of records) {
      if (shareTokenDigestMatches(token, record.tokenDigest)) return record
    }
    return null
  }

  const requireAccess = async (token: string): Promise<ShareRecord> => {
    const record = await findByToken(token)
    const access = evaluateShareAccess(record, now())
    if (!access.ok) throw new ShareServiceError(ACCESS_DENIAL_CODE[access.reason])
    return access.record
  }

  return {
    async create({ projection, ttlMs, mode }) {
      const sanitized = sanitizeIncomingProjection(projection, limits)
      if (!sanitized.ok) throw new ShareServiceError('share-invalid-selection', sanitized.issues)
      if (!Number.isFinite(ttlMs) || ttlMs < limits.minTtlMs || ttlMs > limits.maxTtlMs) {
        throw new ShareServiceError('share-ttl-out-of-range', [{ code: 'ttl_out_of_range', actual: ttlMs, limit: limits.maxTtlMs }])
      }

      const createdAt = now()
      const id = randomId()
      const token = createShareToken()
      const stagingDir = path.join(stagingRoot, id)
      const blobDir = path.join(stagingDir, BLOB_DIR)
      const manifest: ShareAttachmentManifestEntry[] = []
      const blobs: Array<{ storedName: string; bytes: Uint8Array }> = []
      let published = false

      try {
        await fs.promises.mkdir(blobDir, { recursive: true })
        for (const draft of sanitized.projection.attachments) {
          const bytes = await readBytes(draft)
          if (bytes.length > limits.maxFileBytes) {
            throw new ShareServiceError('share-attachment-too-large', [
              { code: 'file_size_limit', actual: bytes.length, limit: limits.maxFileBytes, name: draft.name },
            ])
          }
          const storedName = `${sha256Hex(draft.id).slice(0, 24)}${path.extname(draft.name).toLowerCase().replace(/[^.a-z0-9]/g, '')}`
          await fs.promises.writeFile(path.join(blobDir, storedName), bytes)
          manifest.push({
            id: draft.id,
            name: draft.name,
            mimeType: draft.mimeType,
            size: bytes.length,
            sha256: sha256Hex(bytes),
            storedName,
            inert: draft.inert,
            preview: draft.preview,
          })
          blobs.push({ storedName, bytes })
        }

        const snapshotWithoutDigest = {
          schemaVersion: 1 as const,
          title: sanitized.projection.title,
          createdAt,
          mode,
          messages: sanitized.projection.messages,
          attachments: manifest,
        }
        const snapshot: ShareSnapshot = {
          ...snapshotWithoutDigest,
          snapshotSha256: sha256Hex(canonicalShareSnapshotPayload(snapshotWithoutDigest)),
        }

        if (options.publisher) {
          await options.publisher.publish({ snapshot, blobs })
          published = true
        }

        const record: ShareRecord = {
          id,
          tokenDigest: digestShareToken(token),
          mode,
          createdAt,
          expiresAt: createdAt + ttlMs,
          revokedAt: null,
          snapshot,
        }
        await fs.promises.writeFile(path.join(stagingDir, RECORD_FILE), JSON.stringify(record), 'utf8')

        await fs.promises.mkdir(sharesRoot, { recursive: true })
        await fs.promises.rename(stagingDir, path.join(sharesRoot, id))

        const base = options.baseUrl?.() ?? null
        return {
          id,
          token,
          url: base ? `${base.replace(/\/$/, '')}/share/${token}` : null,
          mode,
          createdAt,
          expiresAt: record.expiresAt,
        }
      } catch (error) {
        // 失败上传回收未公开对象：staging 目录整棵删掉，绝不留半份选集或孤儿附件
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
        if (published && options.publisher) {
          await options.publisher.revoke(id).catch(() => {})
        }
        throw error
      }
    },

    async list() {
      const records = await listRecords()
      return records
        .map((record) => ({
          id: record.id,
          mode: record.mode,
          title: record.snapshot.title,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          revokedAt: record.revokedAt,
          messageCount: record.snapshot.messages.length,
          attachmentCount: record.snapshot.attachments.length,
        }))
        .sort((a, b) => b.createdAt - a.createdAt)
    },

    async revoke(shareId) {
      if (typeof shareId !== 'string' || !shareId) throw new ShareServiceError('share-not-found')
      const dir = path.join(sharesRoot, shareId)
      const record = await readRecordFile(dir)
      if (!record) throw new ShareServiceError('share-not-found')
      if (record.revokedAt !== null) return
      const revoked: ShareRecord = { ...record, revokedAt: now() }
      await fs.promises.writeFile(path.join(dir, RECORD_FILE), JSON.stringify(revoked), 'utf8')
      await options.publisher?.revoke(shareId).catch(() => {})
    },

    async read(token) {
      const record = await requireAccess(token)
      return record.snapshot
    },

    async readAttachment(token, attachmentId) {
      // 有效期与撤销状态在附件这一侧重新校验一遍：撤销/到期同时关闭附件访问
      const record = await requireAccess(token)
      const entry = record.snapshot.attachments.find((item) => item.id === attachmentId)
      if (!entry) throw new ShareServiceError('share-attachment-missing')
      const file = path.join(sharesRoot, record.id, BLOB_DIR, entry.storedName)
      const bytes = await fs.promises.readFile(file).catch(() => null)
      if (!bytes) throw new ShareServiceError('share-attachment-missing')
      if (sha256Hex(bytes) !== entry.sha256) throw new ShareServiceError('share-corrupt')
      return { entry, bytes }
    },

    async importShare({ token, confirmed, sessionId, target }) {
      const record = await requireAccess(token)
      if (!canImportFromShare(record.mode)) throw new ShareServiceError('share-mode-view-only')
      // 收件人本人的显式确认：没有它一律不写任何数据
      if (confirmed !== true) throw new ShareServiceError('share-import-unconfirmed')
      if (typeof sessionId !== 'string' || !sessionId) throw new ShareServiceError('share-import-failed')

      const plan = planShareImport(record.snapshot, { sessionId, now: now() })
      let created = false
      try {
        await target.createSession(plan.sessionRow)
        created = true
        await target.writeMessages(sessionId, plan.messageRows)
      } catch (error) {
        // 导入失败不留半个会话：整批写入本身是原子的，这里再把会话行撤掉兜底
        if (created) await target.deleteSession(sessionId).catch(() => {})
        throw new ShareServiceError('share-import-failed')
      }
      return { sessionId, messageCount: plan.messageRows.length, title: plan.title }
    },
  }
}

export interface ShareImportPlan {
  title: string
  sessionRow: Record<string, unknown>
  messageRows: Record<string, unknown>[]
}

const IMPORT_TITLE_PREFIX = 'From share: '

/**
 * 导入计划：分享内容**只作为历史数据**落库。
 *
 * 不迁移的东西：权限与审批状态、远端设备身份、原本机路径、工具执行授权。
 * 附件只保留展示元数据（名字 / MIME / 体积），既没有 path 也没有 dataUrl——
 * 导入出来的会话里点不开原文件，也指向不了发布者的机器。
 */
export function planShareImport(snapshot: ShareSnapshot, options: { sessionId: string; now: number }): ShareImportPlan {
  if (!snapshot || snapshot.schemaVersion !== 1) throw new ShareServiceError('share-corrupt')
  const title = `${IMPORT_TITLE_PREFIX}${snapshot.title}`.slice(0, 120)
  const sessionRow: Record<string, unknown> = {
    id: options.sessionId,
    title,
    created_at: options.now,
    updated_at: options.now,
  }

  const attachmentsById = new Map(snapshot.attachments.map((entry) => [entry.id, entry]))
  const messageRows: Record<string, unknown>[] = []
  let index = 0
  for (const message of snapshot.messages) {
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool') {
      throw new ShareServiceError('share-corrupt')
    }
    const attachments: MessageAttachment[] = message.attachmentIds
      .map((id) => attachmentsById.get(id))
      .filter((entry): entry is ShareAttachmentManifestEntry => !!entry)
      .map((entry) => ({
        id: entry.id,
        kind: entry.preview === 'image' ? ('image' as const) : ('file' as const),
        name: entry.name,
        mimeType: entry.mimeType,
        size: entry.size,
      }))

    const imported: Message = {
      id: `${options.sessionId}-shared-${index}`,
      role: message.role,
      content: message.content,
      timestamp: message.timestamp,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolResults ? { toolResults: message.toolResults } : {}),
    }
    messageRows.push(messageToRow(imported, options.sessionId) as unknown as Record<string, unknown>)
    index += 1
  }

  if (messageRows.length === 0 && snapshot.attachments.length === 0) {
    throw new ShareServiceError('share-corrupt')
  }
  return { title, sessionRow, messageRows }
}

/** 供测试与诊断使用：选集正文的字节数（与限额口径一致） */
export function shareProjectionContentBytes(projection: ShareProjection): number {
  let total = 0
  for (const message of projection.messages) total += utf8ByteLength(JSON.stringify(message))
  return total
}
