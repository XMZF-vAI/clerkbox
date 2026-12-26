import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

let userDataDir = ''

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf-8'),
    decryptString: (b: Buffer) => b.toString('utf-8'),
  },
  shell: { openExternal: vi.fn(async () => undefined) },
}))

const httpsRequestMock = vi.fn(() => {
  throw new Error('network disabled in unit test')
})

vi.mock('https', () => ({
  request: (...args: unknown[]) => httpsRequestMock(...args as []),
}))

import { rtSyncUpload, rtSyncDownload } from '../electron/rt-account'

describe('账号云同步剔除 memory 段（防止跨设备串记忆）', () => {
  beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-rt-acct-'))
    httpsRequestMock.mockClear()
  })

  afterEach(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true })
  })

  it('单独传 memory 上传/下载直接 skipped，未登录也不报错、不触网', async () => {
    const up = await rtSyncUpload(['memory'])
    expect(up.results).toEqual([{ kind: 'memory', ok: true, skipped: true }])
    const down = await rtSyncDownload(['memory'], true)
    expect(down.results).toEqual([{ kind: 'memory', ok: true, skipped: true }])
    expect(httpsRequestMock).not.toHaveBeenCalled()
  })

  it('已登录混合同步 [models, memory]：models 走上传逻辑，memory 原地跳过且不写 memory 脏标记/时间', async () => {
    // 构造明文 Token 的已登录状态
    fs.writeFileSync(path.join(userDataDir, 'rt-account.json'), JSON.stringify({
      tokenEnc: 'token-plain',
      tokenPlain: true,
      user: { id: 'u1', username: 'tester', email: 't@example.com' },
      lastSyncAt: { models: 1 },
      modelsDirty: true,
      mcpDirty: false,
    }), 'utf-8')

    // 本地记忆目录放置哨兵文件，验证不会被读取打包或清空
    const memoryDir = path.join(userDataDir, '.clerkbox', 'memory')
    fs.mkdirSync(memoryDir, { recursive: true })
    const sentinel = path.join(memoryDir, 'MEMORY.md')
    fs.writeFileSync(sentinel, '# keep local memory', 'utf-8')

    // 基线：只传 models 的网络请求次数（失败重试机制会让单次上传产生多次 https.request）
    await rtSyncUpload(['models'])
    const baselineUploadCalls = httpsRequestMock.mock.calls.length

    httpsRequestMock.mockClear()
    const up = await rtSyncUpload(['models', 'memory'])
    const memoryItem = up.results.find((r) => r.kind === 'memory')
    expect(memoryItem).toEqual({ kind: 'memory', ok: true, skipped: true })
    const modelsItem = up.results.find((r) => r.kind === 'models')
    expect(modelsItem && !modelsItem.ok).toBe(true)
    // 加上 memory 后网络请求次数零增长 —— memory 完全没有发起任何云端请求
    expect(httpsRequestMock).toHaveBeenCalledTimes(baselineUploadCalls)

    httpsRequestMock.mockClear()
    await rtSyncDownload(['models'], true)
    const baselineDownloadCalls = httpsRequestMock.mock.calls.length
    httpsRequestMock.mockClear()
    const down = await rtSyncDownload(['models', 'memory'], true)
    expect(down.results.find((r) => r.kind === 'memory')).toEqual({ kind: 'memory', ok: true, skipped: true })
    expect(httpsRequestMock).toHaveBeenCalledTimes(baselineDownloadCalls)

    // 状态文件不含 memoryDirty，lastSyncAt 不含 memory
    const saved = JSON.parse(fs.readFileSync(path.join(userDataDir, 'rt-account.json'), 'utf-8'))
    expect(saved).not.toHaveProperty('memoryDirty')
    expect(saved.lastSyncAt).not.toHaveProperty('memory')
    expect(fs.readFileSync(sentinel, 'utf-8')).toBe('# keep local memory')
  })
})
