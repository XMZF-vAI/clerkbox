import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// db.ts 顶部 import { ipcMain } from 'electron'（仅 registerDbIpcHandlers 使用），测试里打桩
vi.mock('electron', () => ({ ipcMain: { handle: () => {} } }))

import { createChatStore } from '../electron/db'
import { deriveSessionTitle } from '../src/lib/chat-row'

const WASM_PATH = path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
const loadWasm = (): Buffer => fs.readFileSync(WASM_PATH)

let workDir: string

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clerkbox-db-test-'))
})

afterEach(() => {
  try {
    fs.rmSync(workDir, { recursive: true, force: true })
  } catch { /* Windows 上偶发占用，忽略 */ }
})

/** 旧 JSON 库样例（含未知扩展字段以验证整行保真迁移） */
const legacyFixture = () => ({
  sessions: [
    { id: 's1', title: '会话一', created_at: 1000, updated_at: 2000, working_dir: 'D:\\proj' },
    { id: 's2', title: '新会话', created_at: 1500, updated_at: 1600, custom_future_field: { a: 1 } },
  ],
  messages: {
    s1: [
      { id: 'm1', session_id: 's1', role: 'user', content: '你好', timestamp: 1100 },
      {
        id: 'm2',
        session_id: 's1',
        role: 'assistant',
        content: '你好呀',
        timestamp: 1200,
        tool_calls: '[{"id":"t1","name":"read_file"}]',
        is_compact: 1,
      },
    ],
    s2: [],
  },
  recentsFolders: ['D:\\proj', 'D:\\work'],
  revision: 42,
})

function writeLegacy(dir: string, data: unknown): string {
  const file = path.join(dir, 'clerkbox-db.json')
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8')
  return file
}

describe('createChatStore 迁移（老用户升级路径）', () => {
  it.each([
    ['sqlite', 'u2', ['u1', 'a1']],
    ['sqlite', 'u1', []],
    ['json', 'u2', ['u1', 'a1']],
    ['json', 'u1', []],
  ] as const)('%s 撤回 %s 后重启：只保留锚点前的消息', async (kind, anchorId, keptIds) => {
    const options = { userDataDir: workDir, ...(kind === 'sqlite' ? { wasmBinary: loadWasm() } : {}) }
    const store = await createChatStore(options)
    expect(store.kind).toBe(kind)
    await store.createSession({ id: 's1', title: '撤回回归', created_at: 1, updated_at: 1 })
    await store.createSession({ id: 'other', title: '其他会话', created_at: 1, updated_at: 1 })
    for (const [index, id] of ['u1', 'a1', 'u2', 'a2'].entries()) {
      // 时间戳相同也必须按插入序截断。
      await store.addMessage({ id, session_id: 's1', role: index % 2 ? 'assistant' : 'user', content: id, timestamp: 10 })
    }
    await store.addMessage({ id: 'other-message', session_id: 'other', role: 'user', content: '不受影响', timestamp: 10 })
    await store.deleteMessagesFrom('s1', anchorId)
    expect((await store.getMessages('s1')).map((m) => m.id)).toEqual(keptIds)
    expect((await store.getMessages('other')).map((m) => m.id)).toEqual(['other-message'])
    store.flush()
    const restarted = await createChatStore(options)
    expect((await restarted.getMessages('s1')).map((m) => m.id)).toEqual(keptIds)
    expect((await restarted.getMessages('other')).map((m) => m.id)).toEqual(['other-message'])
  })

  it('旧 JSON 数据完整迁移到 SQLite，原文件改名为 .migrated-*.bak 且内容保留', async () => {
    const legacyPath = writeLegacy(workDir, legacyFixture())
    const legacyRaw = fs.readFileSync(legacyPath, 'utf-8')

    const store = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    expect(store.kind).toBe('sqlite')

    const sessions = await store.getAllSessions()
    expect(sessions).toHaveLength(2)
    expect(sessions[0]).toMatchObject({ id: 's1', title: '会话一', updated_at: 2000, working_dir: 'D:\\proj' })
    // 未知字段（未来扩展）也随整行 JSON 保真迁移
    expect(sessions[1]!.custom_future_field).toEqual({ a: 1 })

    const messages = await store.getMessages('s1')
    expect(messages.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(messages[1]).toMatchObject({ content: '你好呀', tool_calls: '[{"id":"t1","name":"read_file"}]', is_compact: 1 })

    expect(await store.getRevision()).toBe(42)
    expect(await store.getRecents()).toEqual(['D:\\proj', 'D:\\work'])

    // 原 JSON 不删除，改名备份且字节级保留
    expect(fs.existsSync(legacyPath)).toBe(false)
    const backups = fs.readdirSync(workDir).filter((f) => f.includes('clerkbox-db.json.migrated-'))
    expect(backups).toHaveLength(1)
    expect(fs.readFileSync(path.join(workDir, backups[0]!), 'utf-8')).toBe(legacyRaw)
  })

  it('迁移幂等：二次启动不重复迁移、不丢数据', async () => {
    writeLegacy(workDir, legacyFixture())
    const first = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    await first.addMessage({ id: 'm3', session_id: 's1', role: 'user', content: '追加', timestamp: 3000 })
    first.flush()

    const second = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    const messages = await second.getMessages('s1')
    expect(messages).toHaveLength(3)
    expect(messages[2]!.content).toBe('追加')
    expect((await second.getAllSessions()).length).toBe(2)
  })

  it('全新用户：无旧文件时不迁移，空库可用', async () => {
    const store = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    expect(store.kind).toBe('sqlite')
    expect(await store.getAllSessions()).toEqual([])
    await store.createSession({ id: 'n1', title: '新会话', created_at: 1, updated_at: 1 })
    expect(await store.getAllSessions()).toHaveLength(1)
  })

  it('SQLite 文件损坏：备份后重建，并可从仍存在的旧 JSON 补救数据', async () => {
    writeLegacy(workDir, legacyFixture())
    const first = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    first.flush()
    // 把旧 JSON 放回 + 写入垃圾字节模拟库损坏
    writeLegacy(workDir, legacyFixture())
    fs.writeFileSync(path.join(workDir, 'clerkbox.db'), Buffer.from('not-a-sqlite-file'))

    const store = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    expect(store.kind).toBe('sqlite')
    expect(
      fs.readdirSync(workDir).some((f) => /clerkbox\.db\.(corrupt|legacy-unmarked)-/.test(f)),
    ).toBe(true)
    expect((await store.getAllSessions()).length).toBe(2)
  })

  it('遗留未标记 clerkbox.db + 旧 JSON：以 JSON 为权威源，遗留库改名备份不丢', async () => {
    // 构造一个「来自旧版本/其他引擎」的合法 SQLite 库（无迁移标记）
    const initSqlModule: unknown = await import('sql.js')
    const initSql = ((initSqlModule as { default?: unknown }).default ?? initSqlModule) as (
      cfg: { wasmBinary: Buffer },
    ) => Promise<{ Database: new () => { run: (sql: string) => void; export: () => Uint8Array } }>
    const SQL = await initSql({ wasmBinary: loadWasm() })
    const foreign = new SQL.Database()
    foreign.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT)')
    foreign.run(`INSERT INTO sessions VALUES ('june-old', '六月旧数据')`)
    fs.writeFileSync(path.join(workDir, 'clerkbox.db'), Buffer.from(foreign.export()))
    writeLegacy(workDir, legacyFixture())

    const store = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    expect(store.kind).toBe('sqlite')
    const ids = (await store.getAllSessions()).map((s) => s.id)
    expect(ids).toEqual(['s1', 's2']) // JSON 数据生效，旧库的 'june-old' 不出现
    expect(fs.readdirSync(workDir).some((f) => f.includes('clerkbox.db.legacy-unmarked-'))).toBe(true)
  })
})

describe('createChatStore 降级（wasm 不可用）', () => {
  it('缺少 wasm 时降级 JSON 引擎：旧文件不改名、功能可用', async () => {
    const legacyPath = writeLegacy(workDir, legacyFixture())
    const store = await createChatStore({ userDataDir: workDir })
    expect(store.kind).toBe('json')

    // 降级路径行为与旧版一致：文件原地读写
    expect(fs.existsSync(legacyPath)).toBe(true)
    expect((await store.getAllSessions()).length).toBe(2)
    await store.addMessage({ id: 'm9', session_id: 's1', role: 'user', content: 'x', timestamp: 10 })
    expect((await store.getMessages('s1')).map((m) => m.id)).toEqual(['m1', 'm2', 'm9'])
  })

  it('已迁移用户遇到 wasm 缺失：绝不删库，并还原 JSON 副本使历史可见', async () => {
    writeLegacy(workDir, legacyFixture())
    const first = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    first.flush()
    // 迁移成功那一刻，旧 JSON 已被改名移走
    expect(fs.existsSync(path.join(workDir, 'clerkbox-db.json'))).toBe(false)

    const store = await createChatStore({ userDataDir: workDir }) // 无 wasm → 降级
    expect(store.kind).toBe('json')
    // 回归点：降级分支曾无条件 rmSync 掉 clerkbox.db，而那一刻唯一的数据源就是这个文件，
    // 结果是「一次 wasm 读取失败 = 历史全空」，且第一次写入会重建空 JSON 让回退永久胜出。
    expect(fs.existsSync(path.join(workDir, 'clerkbox.db'))).toBe(true)
    expect((await store.getAllSessions()).map((s) => s.id)).toEqual(['s1', 's2'])
  })

  it('降级引擎打开空路径前先还原 .migrated-*.bak（不覆盖已存在的 JSON）', async () => {
    writeLegacy(workDir, legacyFixture())
    const first = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    first.flush()
    const stillThere = path.join(workDir, 'clerkbox-db.json')
    writeLegacy(workDir, legacyFixture()) // 模拟外部又写回了一份 JSON
    const rawBefore = fs.readFileSync(stillThere, 'utf-8')
    const store = await createChatStore({ userDataDir: workDir })
    expect(store.kind).toBe('json')
    expect(fs.readFileSync(stillThere, 'utf-8')).toBe(rawBefore) // 有就用现成的，不拿备份去盖
  })
})

describe('SQLite 引擎语义（与旧 JSON 引擎对齐）', () => {
  let store: Awaited<ReturnType<typeof createChatStore>>

  beforeEach(async () => {
    store = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
  })

  it('持续写入不得把落盘无限推后：防抖有上限，流式期间也会写盘', async () => {
    vi.useFakeTimers()
    try {
      const file = path.join(workDir, 'clerkbox.db')
      fs.rmSync(file, { force: true })
      let persisted = false
      // 每 50ms 一次写（agent-core 的流式节流口径）：纯 300ms 防抖会被不断重置而永不落地
      for (let i = 0; i < 60 && !persisted; i++) {
        await store.addMessage({ id: `cap-${i}`, session_id: 's', role: 'user', content: 'x', timestamp: i })
        vi.advanceTimersByTime(50)
        persisted = fs.existsSync(file)
      }
      expect(persisted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('addMessage 对已存在消息原位替换，保持插入序', async () => {
    await store.addMessage({ id: 'a', session_id: 's', role: 'user', content: '1', timestamp: 1 })
    await store.addMessage({ id: 'b', session_id: 's', role: 'assistant', content: '2', timestamp: 2 })
    await store.addMessage({ id: 'a', session_id: 's', role: 'user', content: '1-更新', timestamp: 3 })
    const messages = await store.getMessages('s')
    expect(messages.map((m) => m.id)).toEqual(['a', 'b'])
    expect(messages[0]!.content).toBe('1-更新')
  })

  it('addMessage 自愈重建缺失的会话行（标题规则与渲染层/宿主同源）并触碰 updated_at', async () => {
    const content = '这是一条用于派生标题的长内容超过二十个字符测试并且长到应当被截断'
    await store.addMessage({ id: 'x', session_id: 'ghost', role: 'user', content, timestamp: 5000 })
    const sessions = await store.getAllSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.id).toBe('ghost')
    // 过去这里自有一套「20 字 + …」的规则，与 chat-row 的 30 字并存：自愈建行的会话
    // 与渲染层/宿主改名的会话会长出两种标题。现在断言同源，规则改动会同时暴露。
    expect(String(sessions[0]!.title)).toBe(deriveSessionTitle(content))
    expect(sessions[0]!.updated_at).toBe(5000)
  })

  it('createSession 重复写入保持原位（rowid 不重排），合并字段照常生效', async () => {
    await store.createSession({ id: 'a', title: 'A', created_at: 1, updated_at: 1 })
    await store.createSession({ id: 'b', title: 'B', created_at: 2, updated_at: 2 })
    await store.createSession({ id: 'a', title: 'A 改名', created_at: 1, updated_at: 9, working_dir: 'D:\\p' })
    const rows = await store.getAllSessions()
    // getAllSessions 按 rowid 排序：INSERT OR REPLACE 是「删了再插」，会把重新打开的会话甩到末尾
    expect(rows.map((r) => r.id)).toEqual(['a', 'b'])
    expect(rows[0]).toMatchObject({ title: 'A 改名', updated_at: 9, working_dir: 'D:\\p' })
  })

  it('修订号随写操作自增；updateMessage 未命中不写不增', async () => {
    const before = await store.getRevision()
    await store.createSession({ id: 'r1', title: 't', created_at: 1, updated_at: 1 })
    expect(await store.getRevision()).toBe(before + 1)
    await store.updateMessage('missing-id', 'x')
    expect(await store.getRevision()).toBe(before + 1)
    await store.addMessage({ id: 'mm', session_id: 'r1', role: 'user', content: 'hi', timestamp: 2 })
    await store.updateMessage('mm', 'hi-updated')
    expect((await store.getMessages('r1'))[0]!.content).toBe('hi-updated')
    expect(await store.getRevision()).toBe(before + 3)
  })

  it('deleteMessagesBefore 保留目标消息及其之后；beforeId 缺失时不写', async () => {
    for (const id of ['q1', 'q2', 'q3']) {
      await store.addMessage({ id, session_id: 'd', role: 'user', content: id, timestamp: Date.now() })
    }
    const rev = await store.getRevision()
    await store.deleteMessagesBefore('d', 'q2')
    expect((await store.getMessages('d')).map((m) => m.id)).toEqual(['q2', 'q3'])
    await store.deleteMessagesBefore('d', 'nope')
    expect(await store.getRevision()).toBe(rev + 1)
  })

  it('compactMessages 原子整体替换并按给定顺序写入', async () => {
    await store.addMessage({ id: 'old', session_id: 'c', role: 'user', content: 'old', timestamp: 1 })
    await store.compactMessages('c', [
      { id: 'sum', session_id: 'c', role: 'assistant', content: '摘要', timestamp: 100, is_compact: 1 },
      { id: 'keep', session_id: 'c', role: 'user', content: '最近', timestamp: 200 },
    ])
    expect((await store.getMessages('c')).map((m) => m.id)).toEqual(['sum', 'keep'])
  })

  it('getRecentSessions 按 updated_at 降序，供托盘菜单直读', async () => {
    await store.createSession({ id: 'old-s', title: '旧', created_at: 1, updated_at: 10 })
    await store.createSession({ id: 'new-s', title: '新', created_at: 2, updated_at: 20 })
    expect((await store.getRecentSessions()).map((s) => s.id)).toEqual(['new-s', 'old-s'])
  })

  it('flush 后数据持久化到磁盘并可被新实例读取', async () => {
    await store.createSession({ id: 'p1', title: '持久化', created_at: 1, updated_at: 1 })
    store.flush()
    const reopened = await createChatStore({ userDataDir: workDir, wasmBinary: loadWasm() })
    expect((await reopened.getAllSessions()).map((s) => s.id)).toEqual(['p1'])
  })
})


describe('会话分叉（两种引擎都必须原子成立）', () => {
  const seed = async (kind: 'sqlite' | 'json') => {
    const store = await createChatStore({
      userDataDir: workDir,
      ...(kind === 'sqlite' ? { wasmBinary: loadWasm() } : {}),
    })
    expect(store.kind).toBe(kind)
    await store.createSession({
      id: 'src',
      title: '源会话',
      created_at: 1,
      updated_at: 1,
      working_dir: 'D:\proj',
      harness_mode: 'codex',
    })
    await store.addMessage({ id: 'm1', session_id: 'src', role: 'user', content: '第一问', timestamp: 10 })
    await store.addMessage({
      id: 'm2',
      session_id: 'src',
      role: 'assistant',
      content: '第一答',
      timestamp: 11,
      tool_calls: '[{"id":"c1","name":"read_file","arguments":{}}]',
      tool_results: '[{"toolCallId":"c1","content":"ok"}]',
    })
    await store.addMessage({ id: 'm3', session_id: 'src', role: 'user', content: '第二问', timestamp: 12 })
    return store
  }

  it.each(['sqlite', 'json'] as const)('%s：从锚点复制有序前缀，源会话不受影响', async (kind) => {
    const store = await seed(kind)
    const result = await store.forkSession({ sourceSessionId: 'src', anchorMessageId: 'm2', newSessionId: 'fork-1' })
    expect(result).toMatchObject({ sessionId: 'fork-1', anchorMessageId: 'm2', messageCount: 2 })

    const forked = await store.getMessages('fork-1')
    expect(forked.map((m) => m.content)).toEqual(['第一问', '第一答'])
    // 换新 id + 归属新会话；工具调用与结果的配对原样保留
    expect(forked.every((m) => m.session_id === 'fork-1')).toBe(true)
    expect(forked.some((m) => m.id === 'm1' || m.id === 'm2')).toBe(false)
    expect(forked[1]).toMatchObject({
      tool_calls: '[{"id":"c1","name":"read_file","arguments":{}}]',
      tool_results: '[{"toolCallId":"c1","content":"ok"}]',
    })

    // 源会话一行不改
    expect((await store.getMessages('src')).map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    // 会话行继承工作目录与 harness
    const sessions = await store.getAllSessions()
    expect(sessions.find((s) => s.id === 'fork-1')).toMatchObject({ working_dir: 'D:\proj', harness_mode: 'codex' })
  })

  it.each(['sqlite', 'json'] as const)('%s：同一锚点两次分叉互相独立', async (kind) => {
    const store = await seed(kind)
    await store.forkSession({ sourceSessionId: 'src', anchorMessageId: 'm1', newSessionId: 'fork-a' })
    await store.forkSession({ sourceSessionId: 'src', anchorMessageId: 'm1', newSessionId: 'fork-b' })
    const a = await store.getMessages('fork-a')
    const b = await store.getMessages('fork-b')
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(1)
    expect(a[0]!.id).not.toBe(b[0]!.id)
  })

  it.each(['sqlite', 'json'] as const)('%s：源会话截断或删除后分叉不变', async (kind) => {
    const store = await seed(kind)
    await store.forkSession({ sourceSessionId: 'src', anchorMessageId: 'm2', newSessionId: 'fork-1' })
    const before = (await store.getMessages('fork-1')).map((m) => m.content)
    await store.deleteMessagesFrom('src', 'm1')
    await store.deleteSession('src')
    expect((await store.getMessages('fork-1')).map((m) => m.content)).toEqual(before)
    expect((await store.getAllSessions()).map((s) => s.id)).toEqual(['fork-1'])
  })

  it.each(['sqlite', 'json'] as const)('%s：锚点不存在 / 工具序列未闭合 / 历史已变化时整体拒绝', async (kind) => {
    const store = await seed(kind)
    await store.addMessage({
      id: 'm4',
      session_id: 'src',
      role: 'assistant',
      content: '半截',
      timestamp: 13,
      tool_calls: '[{"id":"c2","name":"write_file","arguments":{}}]',
    })
    await expect(
      store.forkSession({ sourceSessionId: 'src', anchorMessageId: 'nope', newSessionId: 'f1' }),
    ).rejects.toThrow('fork-anchor-not-found')
    await expect(
      store.forkSession({ sourceSessionId: 'src', anchorMessageId: 'm4', newSessionId: 'f2' }),
    ).rejects.toThrow('fork-anchor-not-closed')
    await expect(
      store.forkSession({ sourceSessionId: 'src', anchorMessageId: 'm1', newSessionId: 'f3', expectedHistoryVersion: 'stale' }),
    ).rejects.toThrow('fork-history-changed')
    await expect(
      store.forkSession({ sourceSessionId: 'missing', anchorMessageId: 'm1', newSessionId: 'f4' }),
    ).rejects.toThrow('fork-source-not-found')

    // 失败的尝试不留半条会话
    expect((await store.getAllSessions()).map((s) => s.id)).toEqual(['src'])
    expect(await store.getMessages('f1')).toEqual([])
  })

  it.each(['sqlite', 'json'] as const)('%s：并发校验用当前持久化行算的版本', async (kind) => {
    const store = await seed(kind)
    const { forkHistoryVersion } = await import('../src/lib/session-fork')
    const rows = (await store.getMessages('src')) as never
    const result = await store.forkSession({
      sourceSessionId: 'src',
      anchorMessageId: 'm2',
      newSessionId: 'fork-ok',
      expectedHistoryVersion: forkHistoryVersion(rows),
    })
    expect(result.messageCount).toBe(2)
  })
})

describe('会话归档 / 恢复（两种引擎同语义）', () => {
  const seed = async (kind: 'sqlite' | 'json') => {
    const store = await createChatStore({
      userDataDir: workDir,
      ...(kind === 'sqlite' ? { wasmBinary: loadWasm() } : {}),
    })
    expect(store.kind).toBe(kind)
    await store.createSession({ id: 's1', title: '会话一', created_at: 1, updated_at: 10, working_dir: 'D:\proj' })
    await store.createSession({ id: 's2', title: '会话二', created_at: 2, updated_at: 20 })
    await store.addMessage({ id: 'm1', session_id: 's1', role: 'user', content: '你好', timestamp: 11 })
    return store
  }

  it.each(['sqlite', 'json'] as const)('%s：归档只打标记，消息与目录原样保留', async (kind) => {
    const store = await seed(kind)
    await store.setSessionArchived('s1', 1234)
    const row = (await store.getAllSessions()).find((s) => s.id === 's1')!
    expect(row.archived_at).toBe(1234)
    expect(row).toMatchObject({ title: '会话一', working_dir: 'D:\proj' })
    expect((await store.getMessages('s1')).map((m) => m.id)).toEqual(['m1'])
  })

  it.each(['sqlite', 'json'] as const)('%s：恢复清掉标记并刷新排序时间', async (kind) => {
    const store = await seed(kind)
    await store.setSessionArchived('s1', 1234)
    await store.setSessionArchived('s1', null)
    const row = (await store.getAllSessions()).find((s) => s.id === 's1')!
    expect(row.archived_at).toBeUndefined()
    expect(row.updated_at).toBeGreaterThan(20)
    expect((await store.getMessages('s1')).map((m) => m.id)).toEqual(['m1'])
  })

  it.each(['sqlite', 'json'] as const)('%s：重复归档 / 归档不存在的会话都不报错', async (kind) => {
    const store = await seed(kind)
    await store.setSessionArchived('s1', 1)
    await store.setSessionArchived('s1', 2)
    await store.setSessionArchived('nope', 3)
    expect((await store.getAllSessions()).find((s) => s.id === 's1')!.archived_at).toBe(2)
  })

  it.each(['sqlite', 'json'] as const)('%s：老数据（无 archived_at）视为活动会话，托盘列表不含归档', async (kind) => {
    const store = await seed(kind)
    expect((await store.getAllSessions()).every((s) => s.archived_at === undefined)).toBe(true)
    await store.setSessionArchived('s2', 5)
    const recents = await store.getRecentSessions()
    expect(recents.map((s) => s.id)).toEqual(['s1'])
  })

  it.each(['sqlite', 'json'] as const)('%s：归档状态跨重启保留', async (kind) => {
    const store = await seed(kind)
    await store.setSessionArchived('s1', 999)
    store.flush()
    const reopened = await createChatStore({
      userDataDir: workDir,
      ...(kind === 'sqlite' ? { wasmBinary: loadWasm() } : {}),
    })
    expect((await reopened.getAllSessions()).find((s) => s.id === 's1')!.archived_at).toBe(999)
  })
})

describe('对话正文搜索（两种引擎同口径）', () => {
  const seed = async (kind: 'sqlite' | 'json') => {
    const store = await createChatStore({
      userDataDir: workDir,
      ...(kind === 'sqlite' ? { wasmBinary: loadWasm() } : {}),
    })
    expect(store.kind).toBe(kind)
    await store.createSession({ id: 's1', title: '会话一', created_at: 1, updated_at: 10 })
    await store.createSession({ id: 's2', title: '归档会话', created_at: 2, updated_at: 20 })
    await store.setSessionArchived('s2', 5)
    await store.addMessage({ id: 'm1', session_id: 's1', role: 'user', content: '今天看看纸箱的状态', timestamp: 11 })
    await store.addMessage({ id: 'm2', session_id: 's1', role: 'assistant', content: 'PaperBox is fine', timestamp: 12 })
    await store.addMessage({ id: 'm3', session_id: 's2', role: 'user', content: '纸箱在归档里', timestamp: 13 })
    return store
  }

  it.each(['sqlite', 'json'] as const)('%s：中文子串命中，带摘录与高亮起点', async (kind) => {
    const store = await seed(kind)
    const hits = await store.searchMessages('纸箱')
    expect(hits.map((h) => h.messageId)).toEqual(['m1'])
    expect(hits[0]!.sessionId).toBe('s1')
    expect(hits[0]!.excerpt).toContain('纸箱')
    expect(hits[0]!.excerpt.slice(hits[0]!.matchIndex, hits[0]!.matchIndex + 2)).toBe('纸箱')
  })

  it.each(['sqlite', 'json'] as const)('%s：大小写不敏感，归档会话不参与搜索', async (kind) => {
    const store = await seed(kind)
    const hits = await store.searchMessages('paperbox')
    expect(hits.map((h) => h.messageId)).toEqual(['m2'])
    expect(await store.searchMessages('归档')).toEqual([])
  })

  it.each(['sqlite', 'json'] as const)('%s：后台通知只让界面可见的工作流内容参与搜索', async (kind) => {
    const store = await seed(kind)
    await store.addMessage({
      id: 'mixed-notice',
      session_id: 's1',
      role: 'user',
      is_sub_agent_notice: 1,
      content: [
        '<background-agent-notifications>',
        '<subagent-notification agentId="child" agent="worker" type="explore" status="completed">后台子任务正文</subagent-notification>',
        '<workflow-notification runId="wf" name="验证" status="completed">工作流验证结束</workflow-notification>',
        '</background-agent-notifications>',
      ].join('\n'),
      timestamp: 14,
    })
    expect(await store.searchMessages('后台子任务正文')).toEqual([])
    const hits = await store.searchMessages('工作流验证结束')
    expect(hits.map(({ messageId }) => messageId)).toEqual(['mixed-notice'])
    expect(hits[0]?.excerpt).not.toContain('后台子任务正文')
  })

  it.each(['sqlite', 'json'] as const)('%s：空查询不扫库，limit 生效', async (kind) => {
    const store = await seed(kind)
    expect(await store.searchMessages('   ')).toEqual([])
    expect(await store.searchMessages('纸箱', 1)).toHaveLength(1)
  })

  it.each(['sqlite', 'json'] as const)('%s：含引号/反斜杠的查询也能命中（LIKE 漏候选时退回扫描）', async (kind) => {
    const store = await seed(kind)
    await store.addMessage({ id: 'm4', session_id: 's1', role: 'user', content: '路径是 "D:\proj" 吗', timestamp: 14 })
    const hits = await store.searchMessages('"D:\proj"')
    expect(hits.map((h) => h.messageId)).toEqual(['m4'])
  })

  it.each(['sqlite', 'json'] as const)('%s：通配符不会被当成 LIKE 语法', async (kind) => {
    const store = await seed(kind)
    await store.addMessage({ id: 'm5', session_id: 's1', role: 'user', content: '100% 完成', timestamp: 15 })
    expect((await store.searchMessages('%')).length).toBeGreaterThanOrEqual(1)
    expect(await store.searchMessages('%%')).toEqual([])
  })
})
