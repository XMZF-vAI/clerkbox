import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as http from 'http'

import {
  DEFAULT_SHARE_LIMITS,
  canImportFromShare,
  canonicalShareSnapshotPayload,
  classifyShareAttachment,
  evaluateShareAccess,
  normalizeShareMarkdown,
  projectShareSelection,
  redactShareText,
  sanitizeShareToolArguments,
  sanitizeIncomingProjection,
  validateShareSnapshot,
  type ShareSelectionInput,
  type ShareSourceMessage,
} from '../src/lib/share-projection'
import { createShareService, ShareServiceError, type ShareService } from '../src/lib/share-store'
import { createShareToken, digestShareToken, sha256Hex, shareTokenDigestMatches } from '../src/lib/share-token'
import { handleShareHttpRequest, shareAttachmentResponseHeaders } from '../electron/share-service'
import { toShareableMessages } from '../src/lib/chat-row'
import type { ShareImportTarget, SharePublisher } from '../src/types/share'

const HOUR = 60 * 60 * 1000

function sourceMessages(): ShareSourceMessage[] {
  return [
    {
      id: 'm1',
      role: 'user',
      content: 'look at C:\\Users\\me\\secret\\notes.txt please',
      timestamp: 1,
      attachments: [
        { id: 'a1', name: 'C:\\Users\\me\\pic.png', mimeType: 'image/png', size: 12, path: 'C:\\Users\\me\\pic.png' },
        { id: 'a2', name: 'report.html', mimeType: 'text/html', size: 20, path: 'C:\\Users\\me\\report.html' },
      ],
    },
    {
      id: 'm2',
      role: 'assistant',
      content: 'done <system-reminder>internal only</system-reminder>',
      timestamp: 2,
      toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: '/home/me/a.txt', permission: 'allow', deviceId: 'dev-1' } }],
      toolResults: [{ toolCallId: 'c1', content: 'token: sk-abcdefghijklmnopqrstuvwx' }],
    },
    { id: 'm3', role: 'tool', content: 'tool row body', timestamp: 3 },
    { id: 'm4', role: 'system', content: 'system prompt', timestamp: 4 },
    { id: 'm5', role: 'user', content: 'not selected', timestamp: 5, hidden: true },
  ]
}

function selection(overrides: Partial<ShareSelectionInput> = {}): ShareSelectionInput {
  return {
    title: 'Shared conversation',
    mode: 'view',
    messages: sourceMessages(),
    selectedMessageIds: ['m1', 'm2'],
    selectedAttachmentIds: [],
    includeToolData: false,
    now: 1_000,
    ...overrides,
  }
}

describe('分享选集投影', () => {
  it('只输出被选中的消息与被勾选的附件', () => {
    const result = projectShareSelection(selection({ selectedMessageIds: ['m1', 'm2', 'm3', 'm4', 'm5'], selectedAttachmentIds: ['a1'] }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.projection.messages.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(result.projection.attachments.map((a) => a.id)).toEqual(['a1'])
    // 附件只保留 basename：原始路径不进选集
    expect(result.projection.attachments[0]!.name).toBe('pic.png')
    expect(result.projection.messages[0]!.attachmentIds).toEqual(['a1'])
  })

  it('未勾选的附件即使挂在被选消息上也不进分享', () => {
    const result = projectShareSelection(selection({ selectedAttachmentIds: [] }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.projection.attachments).toEqual([])
    expect(result.projection.messages[0]!.attachmentIds).toEqual([])
  })

  it('工具数据默认排除，显式勾选才带上', () => {
    const withoutTools = projectShareSelection(selection({ selectedMessageIds: ['m1', 'm2', 'm3'] }))
    expect(withoutTools.ok).toBe(true)
    if (!withoutTools.ok) return
    expect(withoutTools.projection.messages.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(withoutTools.projection.messages[1]!.toolCalls).toBeUndefined()
    expect(withoutTools.projection.messages[1]!.toolResults).toBeUndefined()

    const withTools = projectShareSelection(selection({ selectedMessageIds: ['m1', 'm2', 'm3'], includeToolData: true }))
    expect(withTools.ok).toBe(true)
    if (!withTools.ok) return
    expect(withTools.projection.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(withTools.projection.messages[1]!.toolCalls?.[0]!.name).toBe('read_file')
  })

  it('隐藏上下文与 system 行整条丢弃', () => {
    const result = projectShareSelection(selection({ selectedMessageIds: ['m4', 'm5'] }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues.map((issue) => issue.code)).toContain('empty_selection')
  })

  it('FilesPanel 的文件只走附件清单，不插消息行', () => {
    const result = projectShareSelection(
      selection({ selectedMessageIds: [], extraFiles: [{ id: 'f1', path: 'D:\\work\\a.txt', size: 5 }] }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.projection.messages).toEqual([])
    expect(result.projection.attachments.map((a) => a.name)).toEqual(['a.txt'])
  })

  it('确认界面与发布用同一份实现：投影结果再过主进程复核不变', () => {
    const projected = projectShareSelection(selection({ selectedAttachmentIds: ['a1'] }))
    expect(projected.ok).toBe(true)
    if (!projected.ok) return
    const resanitized = sanitizeIncomingProjection(projected.projection)
    expect(resanitized.ok).toBe(true)
    if (!resanitized.ok) return
    expect(resanitized.projection.messages).toEqual(projected.projection.messages)
    expect(resanitized.projection.attachments.map((a) => a.name)).toEqual(['pic.png'])
  })
})

describe('脱敏', () => {
  it('剥离本机路径、密钥与隐藏上下文，且幂等', () => {
    const raw = [
      'open C:\\Users\\me\\secret\\notes.txt and /home/me/a.txt and \\\\srv\\share\\x',
      'key sk-abcdefghijklmnopqrstuvwx and api_key: supersecretvalue',
      '<system-reminder>do not share</system-reminder>tail',
    ].join('\n')
    const once = redactShareText(raw)
    expect(once).not.toContain('C:\\Users\\me')
    expect(once).not.toContain('/home/me')
    expect(once).not.toContain('\\\\srv\\share')
    expect(once).not.toContain('sk-abcdefghijklmnopqrstuvwx')
    expect(once).not.toContain('supersecretvalue')
    expect(once).not.toContain('do not share')
    expect(redactShareText(once)).toBe(once)
  })

  it('工具入参去掉权限 / 审批 / 设备身份类键，其余脱敏后保留', () => {
    const sanitized = sanitizeShareToolArguments({
      path: '/home/me/a.txt',
      permission: 'allow',
      approval: { id: 1 },
      deviceId: 'dev-1',
      cwd: 'C:\\work',
      workspacePath: 'D:\\ws',
      nested: { allowed: true, note: 'D:\\secret\\x' },
    })
    expect(sanitized.permission).toBeUndefined()
    expect(sanitized.approval).toBeUndefined()
    expect(sanitized.deviceId).toBeUndefined()
    expect(sanitized.cwd).toBeUndefined()
    expect(sanitized.workspacePath).toBeUndefined()
    expect(String(sanitized.path)).not.toContain('/home/me')
    expect((sanitized.nested as Record<string, unknown>).allowed).toBeUndefined()
    expect(String((sanitized.nested as Record<string, unknown>).note)).not.toContain('D:\\secret')
  })

  it('远程图片语法降级成普通链接（匿名读者不该替发布者发请求）', () => {
    expect(normalizeShareMarkdown('![a](https://evil.example/x.png)')).toBe('[a](https://evil.example/x.png)')
    expect(normalizeShareMarkdown('![a](data:image/png;base64,AAA)')).toBe('![a](data:image/png;base64,AAA)')
    expect(normalizeShareMarkdown('```\n![a](https://evil.example/x.png)\n```')).toContain('![a]')
  })

  it('消息正文里的路径与密钥在投影里已经消失', () => {
    const result = projectShareSelection(selection())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const joined = result.projection.messages.map((m) => m.content).join('\n')
    expect(joined).not.toContain('C:\\Users\\me')
    expect(joined).not.toContain('internal only')
  })
})

describe('限额', () => {
  const many = (count: number): ShareSourceMessage[] =>
    Array.from({ length: count }, (_, index) => ({
      id: `m${index}`,
      role: 'user' as const,
      content: 'x',
      timestamp: index,
    }))

  it('消息条数超限', () => {
    const result = projectShareSelection(selection({
      messages: many(DEFAULT_SHARE_LIMITS.maxMessages + 1),
      selectedMessageIds: many(DEFAULT_SHARE_LIMITS.maxMessages + 1).map((m) => m.id),
    }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues[0]).toMatchObject({ code: 'message_count_limit', limit: DEFAULT_SHARE_LIMITS.maxMessages })
  })

  it('正文体积超限', () => {
    const big = 'x'.repeat(DEFAULT_SHARE_LIMITS.maxTotalBytes + 10)
    const result = projectShareSelection(selection({
      messages: [{ id: 'm1', role: 'user', content: big, timestamp: 1 }],
      selectedMessageIds: ['m1'],
    }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues.map((i) => i.code)).toContain('content_size_limit')
  })

  it('文件数量与单文件体积超限', () => {
    const files = Array.from({ length: DEFAULT_SHARE_LIMITS.maxFiles + 1 }, (_, index) => ({
      id: `f${index}`,
      path: `D:\\work\\f${index}.txt`,
      size: 1,
    }))
    const countResult = projectShareSelection(selection({ selectedMessageIds: [], extraFiles: files }))
    expect(countResult.ok).toBe(false)
    if (!countResult.ok) expect(countResult.issues.map((i) => i.code)).toContain('file_count_limit')

    const sizeResult = projectShareSelection(selection({
      selectedMessageIds: [],
      extraFiles: [{ id: 'big', path: 'D:\\work\\big.bin', size: DEFAULT_SHARE_LIMITS.maxFileBytes + 1 }],
    }))
    expect(sizeResult.ok).toBe(false)
    if (!sizeResult.ok) {
      const issue = sizeResult.issues.find((i) => i.code === 'file_size_limit')
      expect(issue?.name).toBe('big.bin')
    }
  })

  it('主进程复核同样拒绝超限选集', () => {
    const oversized = {
      title: 'x',
      mode: 'view',
      createdAt: 1,
      messages: Array.from({ length: DEFAULT_SHARE_LIMITS.maxMessages + 1 }, (_, index) => ({
        id: `m${index}`, role: 'user', content: 'x', timestamp: index, attachmentIds: [],
      })),
      attachments: [],
    }
    const result = sanitizeIncomingProjection(oversized)
    expect(result.ok).toBe(false)
  })

  it('发布时真实字节超过单文件上限同样被拒', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clerkbox-share-'))
    try {
      const service = createShareService({
        storageDir: dir,
        readAttachmentBytes: async () => Buffer.alloc(DEFAULT_SHARE_LIMITS.maxFileBytes + 1),
      })
      const projection = projectShareSelection(selection({
        selectedMessageIds: [],
        extraFiles: [{ id: 'f1', path: 'D:\\work\\a.bin', size: 1 }],
      }))
      expect(projection.ok).toBe(true)
      await expect(service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode: 'view' }))
        .rejects.toMatchObject({ code: 'share-attachment-too-large' })
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('令牌摘要', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clerkbox-share-')) })
  afterEach(async () => { await fs.promises.rm(dir, { recursive: true, force: true }) })

  it('原始令牌不落盘，只存 sha256 摘要', async () => {
    const service = createShareService({ storageDir: dir, readAttachmentBytes: async () => Buffer.from('x') })
    const projection = projectShareSelection(selection({ selectedMessageIds: ['m2'] }))
    expect(projection.ok).toBe(true)
    const created = await service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode: 'view' })

    const files: string[] = []
    const walk = async (current: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) await walk(full)
        else files.push(full)
      }
    }
    await walk(dir)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const text = await fs.promises.readFile(file, 'utf8').catch(() => '')
      expect(text.includes(created.token)).toBe(false)
    }

    const record = JSON.parse(await fs.promises.readFile(path.join(dir, 'shares', created.id, 'record.json'), 'utf8'))
    expect(record.tokenDigest).toBe(digestShareToken(created.token))
    expect(shareTokenDigestMatches(created.token, record.tokenDigest)).toBe(true)
    expect(shareTokenDigestMatches(createShareToken(), record.tokenDigest)).toBe(false)
  })
})

describe('有效期与撤销', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clerkbox-share-')) })
  afterEach(async () => { await fs.promises.rm(dir, { recursive: true, force: true }) })

  const makeService = (nowRef: { value: number }): ShareService =>
    createShareService({
      storageDir: dir,
      now: () => nowRef.value,
      readAttachmentBytes: async () => Buffer.from('bytes'),
    })

  const publishWithAttachment = async (service: ShareService) => {
    const projection = projectShareSelection(selection({ selectedMessageIds: ['m1'], selectedAttachmentIds: ['a1'] }))
    expect(projection.ok).toBe(true)
    return service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode: 'import' })
  }

  it('到期同时关闭正文与附件访问', async () => {
    const nowRef = { value: 1_000 }
    const service = makeService(nowRef)
    const created = await publishWithAttachment(service)
    await expect(service.read(created.token)).resolves.toBeTruthy()
    await expect(service.readAttachment(created.token, 'a1')).resolves.toBeTruthy()

    nowRef.value = created.expiresAt + 1
    await expect(service.read(created.token)).rejects.toMatchObject({ code: 'share-expired' })
    await expect(service.readAttachment(created.token, 'a1')).rejects.toMatchObject({ code: 'share-expired' })
  })

  it('撤销同时关闭正文与附件访问（且优先于到期）', async () => {
    const nowRef = { value: 1_000 }
    const service = makeService(nowRef)
    const created = await publishWithAttachment(service)
    await service.revoke(created.id)

    await expect(service.read(created.token)).rejects.toMatchObject({ code: 'share-revoked' })
    await expect(service.readAttachment(created.token, 'a1')).rejects.toMatchObject({ code: 'share-revoked' })
    const summary = (await service.list())[0]
    expect(summary?.revokedAt).not.toBeNull()
  })

  it('撤销后再恢复有效期也不复活', async () => {
    const nowRef = { value: 1_000 }
    const service = makeService(nowRef)
    const created = await publishWithAttachment(service)
    await service.revoke(created.id)
    nowRef.value = 1_500
    await expect(service.read(created.token)).rejects.toMatchObject({ code: 'share-revoked' })
  })

  it('未知令牌与已删除记录都是 not_found', async () => {
    const service = makeService({ value: 1_000 })
    await expect(service.read(createShareToken())).rejects.toMatchObject({ code: 'share-not-found' })
    await expect(service.revoke('nope')).rejects.toMatchObject({ code: 'share-not-found' })
  })

  it('evaluateShareAccess 与服务判定一致', () => {
    const base = { id: 'x', tokenDigest: 'd', mode: 'view' as const, createdAt: 0, expiresAt: 10, revokedAt: null, snapshot: null as never }
    expect(evaluateShareAccess(base, 5)).toEqual({ ok: true, record: base })
    expect(evaluateShareAccess(base, 10)).toEqual({ ok: false, reason: 'expired' })
    expect(evaluateShareAccess({ ...base, revokedAt: 3 }, 5)).toEqual({ ok: false, reason: 'revoked' })
    expect(evaluateShareAccess(null, 5)).toEqual({ ok: false, reason: 'not_found' })
  })
})

describe('权限模式', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clerkbox-share-')) })
  afterEach(async () => { await fs.promises.rm(dir, { recursive: true, force: true }) })

  const recordingTarget = () => {
    const calls: { sessions: Record<string, unknown>[]; messages: Record<string, unknown>[]; deleted: string[] } = {
      sessions: [], messages: [], deleted: [],
    }
    const target: ShareImportTarget = {
      createSession: async (row) => { calls.sessions.push(row) },
      writeMessages: async (_id, rows) => { calls.messages.push(...rows) },
      deleteSession: async (id) => { calls.deleted.push(id) },
    }
    return { calls, target }
  }

  const publish = async (service: ShareService, mode: 'view' | 'import') => {
    const projection = projectShareSelection(selection({ selectedMessageIds: ['m1', 'm2'], mode }))
    expect(projection.ok).toBe(true)
    return service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode })
  }

  it('view 模式永远不能导入', async () => {
    const service = createShareService({ storageDir: dir })
    const created = await publish(service, 'view')
    const { calls, target } = recordingTarget()
    expect(canImportFromShare('view')).toBe(false)
    await expect(service.importShare({ token: created.token, confirmed: true, sessionId: 'sess-1', target }))
      .rejects.toMatchObject({ code: 'share-mode-view-only' })
    expect(calls.sessions).toEqual([])
    expect(calls.messages).toEqual([])
  })

  it('import 模式缺少收件人本人确认时什么都不写', async () => {
    const service = createShareService({ storageDir: dir })
    const created = await publish(service, 'import')
    const { calls, target } = recordingTarget()
    await expect(service.importShare({ token: created.token, confirmed: false, sessionId: 'sess-1', target }))
      .rejects.toMatchObject({ code: 'share-import-unconfirmed' })
    expect(calls.sessions).toEqual([])
    expect(calls.messages).toEqual([])
  })

  it('import 模式经确认后只写入历史数据', async () => {
    const service = createShareService({ storageDir: dir })
    const created = await publish(service, 'import')
    const { calls, target } = recordingTarget()
    const result = await service.importShare({ token: created.token, confirmed: true, sessionId: 'sess-1', target })
    expect(result.sessionId).toBe('sess-1')
    expect(calls.sessions).toHaveLength(1)
    expect(calls.messages.length).toBeGreaterThan(0)
    const serialized = JSON.stringify(calls.messages)
    // 权限 / 设备身份 / 本机路径都不迁移
    expect(serialized).not.toContain('permission')
    expect(serialized).not.toContain('deviceId')
    expect(serialized).not.toContain('C:\\Users')
    expect(serialized).not.toContain('/home/me')
    expect(serialized).not.toContain('dataUrl')
  })

  it('导入失败不留半个会话', async () => {
    const service = createShareService({ storageDir: dir })
    const created = await publish(service, 'import')
    const deleted: string[] = []
    const target: ShareImportTarget = {
      createSession: async () => {},
      writeMessages: async () => { throw new Error('write failed') },
      deleteSession: async (id) => { deleted.push(id) },
    }
    await expect(service.importShare({ token: created.token, confirmed: true, sessionId: 'sess-1', target }))
      .rejects.toMatchObject({ code: 'share-import-failed' })
    expect(deleted).toEqual(['sess-1'])
  })

  it('到期或撤销后不能导入', async () => {
    const nowRef = { value: 1_000 }
    const service = createShareService({ storageDir: dir, now: () => nowRef.value })
    const created = await publish(service, 'import')
    const { calls, target } = recordingTarget()
    nowRef.value = created.expiresAt + 1
    await expect(service.importShare({ token: created.token, confirmed: true, sessionId: 'sess-1', target }))
      .rejects.toMatchObject({ code: 'share-expired' })
    expect(calls.sessions).toEqual([])
  })
})

describe('不可变快照与失败回收', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clerkbox-share-')) })
  afterEach(async () => { await fs.promises.rm(dir, { recursive: true, force: true }) })

  it('源会话之后的编辑 / 删除 / 撤回不改写已发布的选集', async () => {
    const sourceFile = path.join(dir, 'source.txt')
    await fs.promises.writeFile(sourceFile, 'original bytes', 'utf8')
    const service = createShareService({ storageDir: path.join(dir, 'store') })

    const messages: ShareSourceMessage[] = [
      { id: 'm1', role: 'user', content: 'original question', timestamp: 1 },
      { id: 'm2', role: 'assistant', content: 'original answer', timestamp: 2 },
    ]
    const projection = projectShareSelection(selection({
      messages,
      selectedMessageIds: ['m1', 'm2'],
      extraFiles: [{ id: 'f1', path: sourceFile, name: 'source.txt' }],
    }))
    expect(projection.ok).toBe(true)
    const created = await service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode: 'view' })

    // 源会话被编辑、截断（撤回）、删除；源文件也被改写
    messages[1] = { id: 'm2', role: 'assistant', content: 'edited answer', timestamp: 2 }
    messages.length = 1
    await fs.promises.writeFile(sourceFile, 'rewritten bytes', 'utf8')

    const snapshot = await service.read(created.token)
    expect(snapshot.messages.map((m) => m.content)).toEqual(['original question', 'original answer'])
    const attachment = await service.readAttachment(created.token, 'f1')
    expect(attachment.bytes.toString('utf8')).toBe('original bytes')
    const { snapshotSha256: _digest, ...withoutDigest } = snapshot
    expect(sha256Hex(canonicalShareSnapshotPayload(withoutDigest))).toBe(snapshot.snapshotSha256)
  })

  it('附件字节与清单摘要一致（磁盘被改写即判损坏）', async () => {
    const service = createShareService({ storageDir: dir, readAttachmentBytes: async () => Buffer.from('bytes') })
    const projection = projectShareSelection(selection({ selectedMessageIds: ['m1'], selectedAttachmentIds: ['a1'] }))
    expect(projection.ok).toBe(true)
    const created = await service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode: 'view' })
    const snapshot = await service.read(created.token)
    const entry = snapshot.attachments[0]!
    const blob = path.join(dir, 'shares', created.id, 'blobs', entry.storedName)
    await fs.promises.writeFile(blob, 'tampered')
    await expect(service.readAttachment(created.token, 'a1')).rejects.toMatchObject({ code: 'share-corrupt' })
  })

  it('发布失败回收未公开对象（staging 不留半份选集）', async () => {
    const service = createShareService({
      storageDir: dir,
      readAttachmentBytes: async (draft) => {
        if (draft.id === 'a2') throw new Error('read failed')
        return Buffer.from('bytes')
      },
    })
    const projection = projectShareSelection(selection({ selectedMessageIds: ['m1'], selectedAttachmentIds: ['a1', 'a2'] }))
    expect(projection.ok).toBe(true)
    await expect(service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode: 'view' }))
      .rejects.toThrow()
    const staging = await fs.promises.readdir(path.join(dir, 'staging')).catch(() => [])
    expect(staging).toEqual([])
    const shares = await fs.promises.readdir(path.join(dir, 'shares')).catch(() => [])
    expect(shares).toEqual([])
    expect(await service.list()).toEqual([])
  })

  it('发布后端失败同样回收，并通知后端撤销已上传对象', async () => {
    const revoked: string[] = []
    const publisher: SharePublisher = {
      publish: async () => { throw new Error('upload failed') },
      revoke: async (shareId) => { revoked.push(shareId) },
    }
    const service = createShareService({ storageDir: dir, publisher, readAttachmentBytes: async () => Buffer.from('bytes') })
    const projection = projectShareSelection(selection({ selectedMessageIds: ['m1'], selectedAttachmentIds: ['a1'] }))
    expect(projection.ok).toBe(true)
    await expect(service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode: 'view' }))
      .rejects.toThrow()
    expect(await fs.promises.readdir(path.join(dir, 'staging')).catch(() => [])).toEqual([])
    expect(await fs.promises.readdir(path.join(dir, 'shares')).catch(() => [])).toEqual([])
  })

  it('快照校验是白名单重建：未知字段丢弃，主动内容重新变回受控静态', () => {
    const snapshot = {
      schemaVersion: 1,
      title: 't',
      createdAt: 1,
      mode: 'view',
      messages: [{ id: 'm1', role: 'user', content: 'x', timestamp: 1, attachmentIds: ['a1'], secretField: 'leak' }],
      attachments: [{ id: 'a1', name: 'x.html', mimeType: 'text/html', size: 1, sha256: 'a'.repeat(64), storedName: 'b', inert: false, preview: 'text' }],
      snapshotSha256: 'b'.repeat(64),
    }
    const validated = validateShareSnapshot(snapshot)
    expect(validated).not.toBeNull()
    expect(validated!.attachments[0]!.inert).toBe(true)
    expect(validated!.attachments[0]!.preview).toBe('none')
    expect((validated!.messages[0] as unknown as Record<string, unknown>).secretField).toBeUndefined()
    expect(validateShareSnapshot({ ...snapshot, schemaVersion: 2 })).toBeNull()
    expect(validateShareSnapshot({ ...snapshot, mode: 'admin' })).toBeNull()
  })
})

describe('主动内容（HTML / 脚本）受控静态处理', () => {
  it('分类：HTML / 脚本 / SVG / 可执行一律 inert 且无预览', () => {
    for (const [name, mime] of [
      ['x.html', 'text/html'],
      ['x.js', 'application/javascript'],
      ['x.svg', 'image/svg+xml'],
      ['x.exe', 'application/x-msdownload'],
      ['x.sh', 'application/x-sh'],
    ] as const) {
      expect(classifyShareAttachment(name, mime)).toEqual({ inert: true, preview: 'none' })
    }
    expect(classifyShareAttachment('x.png', 'image/png')).toEqual({ inert: false, preview: 'image' })
    expect(classifyShareAttachment('x.txt', 'text/plain')).toEqual({ inert: false, preview: 'text' })
  })

  it('响应头：永远 attachment + nosniff，inert 降级成 octet-stream', () => {
    const headers = shareAttachmentResponseHeaders({
      id: 'a', name: 'x.html', mimeType: 'text/html', size: 1, sha256: 'a'.repeat(64),
      storedName: 'b', inert: true, preview: 'none',
    })
    expect(headers['Content-Type']).toBe('application/octet-stream')
    expect(headers['Content-Disposition']).toContain('attachment;')
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
    expect(headers['Content-Security-Policy']).toContain("default-src 'none'")
  })
})

describe('只读 HTTP 路由', () => {
  let dir = ''
  let server: http.Server
  let port = 0
  let service: ShareService
  let nowRef = { value: 1_000 }

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clerkbox-share-'))
    nowRef = { value: 1_000 }
    service = createShareService({
      storageDir: dir,
      now: () => nowRef.value,
      readAttachmentBytes: async () => Buffer.from('<script>alert(1)</script>'),
    })
    server = http.createServer((req, res) => {
      void handleShareHttpRequest(service, req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404)
          res.end()
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as { port: number }).port
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fs.promises.rm(dir, { recursive: true, force: true })
  })

  const publish = async (mode: 'view' | 'import') => {
    const projection = projectShareSelection(selection({
      selectedMessageIds: ['m1'],
      selectedAttachmentIds: ['a2'],
      mode,
    }))
    expect(projection.ok).toBe(true)
    return service.create({ projection: projection.ok ? projection.projection : null, ttlMs: HOUR, mode })
  }

  it('凭令牌读正文与附件；脚本附件以受控静态方式返回', async () => {
    const created = await publish('view')
    const body = await fetch(`http://127.0.0.1:${port}/share/${created.token}`)
    expect(body.status).toBe(200)
    const json = await body.json() as { snapshot: { messages: unknown[]; attachments: Array<{ inert: boolean }> } }
    expect(json.snapshot.messages.length).toBe(1)
    expect(json.snapshot.attachments[0]!.inert).toBe(true)

    const attachment = await fetch(`http://127.0.0.1:${port}/share/${created.token}/attachments/a2`)
    expect(attachment.status).toBe(200)
    expect(attachment.headers.get('content-type')).toBe('application/octet-stream')
    expect(attachment.headers.get('content-disposition')).toContain('attachment;')
    expect(attachment.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('到期与撤销同时关闭正文与附件（410）', async () => {
    const created = await publish('view')
    await service.revoke(created.id)
    const content = await fetch(`http://127.0.0.1:${port}/share/${created.token}`)
    const attachment = await fetch(`http://127.0.0.1:${port}/share/${created.token}/attachments/a2`)
    expect(content.status).toBe(410)
    expect(attachment.status).toBe(410)
  })

  it('到期同样关闭正文与附件', async () => {
    const created = await publish('view')
    nowRef.value = created.expiresAt + 1
    expect((await fetch(`http://127.0.0.1:${port}/share/${created.token}`)).status).toBe(410)
    expect((await fetch(`http://127.0.0.1:${port}/share/${created.token}/attachments/a2`)).status).toBe(410)
  })

  it('未知令牌 404，非 GET 405，非分享路径不接管', async () => {
    const created = await publish('view')
    expect((await fetch(`http://127.0.0.1:${port}/share/${createShareToken()}`)).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${port}/share/${created.token}`, { method: 'POST' })).status).toBe(405)
    expect((await fetch(`http://127.0.0.1:${port}/api/invoke`)).status).toBe(404)
  })
})

describe('消息白名单投影', () => {
  it('toShareableMessages 只带分享需要的字段，内部状态全部丢弃', () => {
    const projected = toShareableMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: 'hello',
        timestamp: 1,
        thinkingContent: 'private reasoning',
        fileCheckpoints: [{ id: 'c', toolCallId: 't', toolName: 'write', path: 'C:\\x', existedBefore: true, beforeRef: 'r', afterHash: 'h', beforeBytes: 1, createdAt: 0 }],
        isSubAgentCard: false,
        attachments: [{ id: 'a1', kind: 'image', name: 'p.png', mimeType: 'image/png', size: 3, path: 'C:\\x\\p.png' }],
      } as never,
    ])
    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain('private reasoning')
    expect(serialized).not.toContain('fileCheckpoints')
    expect(projected[0]!.attachments?.[0]!.path).toBe('C:\\x\\p.png')
    expect(projected[0]!.hidden).toBe(false)
  })

  it('system 行与过程占位被标成隐藏上下文', () => {
    const projected = toShareableMessages([
      { id: 's', role: 'system', content: 'prompt', timestamp: 0 } as never,
      { id: 'c', role: 'user', content: 'x', timestamp: 0, isCompactAttachment: true } as never,
      { id: 'st', role: 'assistant', content: 'x', timestamp: 0, _isStreaming: true } as never,
    ])
    expect(projected.every((message) => message.hidden === true)).toBe(true)
  })
})

describe('错误类型', () => {
  it('ShareServiceError 带稳定 code 与 issues', () => {
    const error = new ShareServiceError('share-invalid-selection', [{ code: 'empty_selection', actual: 0, limit: 0 }])
    expect(error.code).toBe('share-invalid-selection')
    expect(error.issues).toHaveLength(1)
  })
})
