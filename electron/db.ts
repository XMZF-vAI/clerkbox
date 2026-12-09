/**
 * 会话存储引擎（A3）：SQLite（sql.js WASM）主引擎 + 旧 JSON 引擎降级兜底。
 *
 * 设计要点（目标：老用户升级零事故）：
 * 1. IPC 契约不变：db* handler 的名称/参数/返回结构与 JSON 时代完全一致，渲染层零改动。
 * 2. 迁移：首次启动检测到 clerkbox-db.json 且 SQLite 库为空时，在单事务内整体导入；
 *    成功后旧 JSON 重命名为 clerkbox-db.json.migrated-<ts>.bak 永久保留（绝不删除用户数据）。
 * 3. 降级：SQLite 初始化/迁移任何一步失败 → 原地保留 clerkbox.db，并把迁移时改名走的
 *    旧 JSON 副本还原回来，回退到原 JSON 引擎继续可用（绝不删任何一份既有数据）。
 * 4. 写入：内存库即时生效 + 300ms 防抖落盘（自首次未落盘写入起最长 2s 强制落盘，
 *    避免流式高频写把落盘无限推迟）+ tmp fsync 后 rename 的原子写 + 退出前 flush；
 *    不再有「每次写消息都 JSON.stringify 全库」的写放大。
 * 5. 整行 JSON 入 data 列：保留行的全部字段（含未来新增字段），语义与 JSON 引擎逐一对齐
 *    （upsert 原位替换、消息插入序、自愈重建会话行、updated_at 触碰规则）。
 */
import { ipcMain } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { NEW_SESSION_TITLE, deriveSessionTitle as truncateSessionTitle } from '../src/lib/chat-row'
import { forkHistoryVersion, forkMessageRows, makeForkMessageId, planSessionFork } from '../src/lib/session-fork'
import { buildExcerpt, normalizeQuery, type MessageSearchHit } from '../src/lib/chat-search'
import { parseBackgroundAgentNotices } from '../src/lib/command-task-notices'
import { isSideSessionRow } from '../src/lib/selection-quote'
import type { MessageRow } from '../src/types/ipc'

type Row = Record<string, unknown>

function searchableMessageText(row: Row): string {
  const content = typeof row.content === 'string' ? row.content : ''
  if (row.is_sub_agent_notice !== 1) return content
  return parseBackgroundAgentNotices({ content, isSubAgentNotice: true }).workflows
    .map(({ name, body }) => `${name}\n${body}`)
    .join('\n')
}

// sql.js 的最小结构类型与动态加载：
// - 不用 import 静态引入（该包只有 UMD/CJS，Electron CJS 与 vitest ESM 两种加载环境形态不同）
// - exec/run 返回的表结构按本地类型消费，避免依赖 @types/sql.js 的导出细节
type SqlValueLike = string | number | Uint8Array | null

interface SqlJsDatabase {
  run(sql: string, params?: SqlValueLike[]): void
  exec(sql: string, params?: SqlValueLike[]): Array<{ columns: string[]; values: SqlValueLike[][] }>
  prepare(sql: string): { run(params?: SqlValueLike[]): void; free(): void }
  export(): Uint8Array
}

interface SqlJsStatic {
  Database: new (data?: ArrayLike<number> | null) => SqlJsDatabase
}

/** 跨 CJS/ESM 加载 sql.js 并注入 wasm 二进制（Electron 主进程打包路径与测试环境都能用） */
async function loadSqlJs(wasmBinary: Buffer): Promise<SqlJsStatic> {
  const mod: unknown = await import('sql.js')
  const candidate = (mod as { default?: unknown }).default ?? mod
  if (typeof candidate !== 'function') throw new Error('sql.js module shape unexpected')
  const initFn = candidate as (config: { wasmBinary: Buffer }) => Promise<SqlJsStatic>
  return await withTimeout(
    initFn({ wasmBinary }),
    // 启动窗口创建排在这一步之后：wasm 实例化一旦卡死就是「没有窗口、没有 IPC handler」，
    // 而启动动画只有固定超时兜底。到点改走 JSON 引擎，至少把应用开起来。
    ENGINE_BOOTSTRAP_TIMEOUT_MS,
    'sql.js 初始化'
  )
}

export interface TraySessionItem {
  id: string
  title: string
  updatedAt: number
}

export interface ChatStore {
  readonly kind: 'sqlite' | 'json'
  createSession(row: Row): Promise<void>
  updateSessionTitle(id: string, title: string, updatedAt: number): Promise<void>
  /**
   * 归档 / 恢复：只改会话行上的 archived_at，绝不走删除流程（消息、标题、工作目录原样保留）。
   * archivedAt = null 表示恢复（同时刷新 updated_at，让它回到活动列表顶部）。
   */
  setSessionArchived(id: string, archivedAt: number | null): Promise<void>
  deleteSession(id: string): Promise<void>
  getAllSessions(): Promise<Row[]>
  getRecents(): Promise<string[]>
  getRevision(): Promise<number>
  setRecents(recents: unknown): Promise<void>
  addMessage(row: Row): Promise<void>
  updateMessage(
    id: string,
    content: string,
    toolCalls?: string,
    toolResults?: string,
    thinkingContent?: string | null,
    finishReason?: string | null,
  ): Promise<void>
  getMessages(sessionId: string): Promise<Row[]>
  deleteMessagesBefore(sessionId: string, beforeId: string): Promise<void>
  /** 截断：删除 fromId **及其之后**的全部消息（消息撤回的落库原语，与 deleteMessagesBefore 方向相反） */
  deleteMessagesFrom(sessionId: string, fromId: string): Promise<void>
  /** 增量合并消息行的任意列（回滚快照三列走这条，不动 content 等既有字段） */
  patchMessage(id: string, patch: Row): Promise<void>
  clearMessages(sessionId: string): Promise<void>
  compactMessages(sessionId: string, rows: Row[]): Promise<void>
  /**
   * 会话分叉：按锚点复制有序前缀到一个新会话（原子批处理）。
   * 只复制持久化历史；运行控制器、排队、审批授权与后台任务都属于源会话，不在这里复制。
   */
  forkSession(input: ForkSessionInput): Promise<ForkSessionResult>
  /**
   * 对话正文搜索：按会话最近活跃度遍历有效（未归档）会话，命中即返回摘录。
   * 口径统一在 src/lib/chat-search.ts（大小写折叠 + 子串匹配），两个引擎不得各写一套。
   */
  searchMessages(query: string, limit?: number): Promise<MessageSearchHit[]>
  getRecentSessions(): Promise<TraySessionItem[]>
  /** 退出前强制落盘（同步）；JSON 引擎为 no-op */
  flush(): void
}

export interface ForkSessionInput {
  sourceSessionId: string
  anchorMessageId: string
  newSessionId: string
  /** 乐观并发：与 forkHistoryVersion(当前持久化行) 不一致则整体拒绝 */
  expectedHistoryVersion?: string
}

export interface ForkSessionResult {
  sessionId: string
  anchorMessageId: string
  messageCount: number
  /** 前缀里引用到的快照正文名：调用方据此把正文复制进新会话目录 */
  snapshotRefs: string[]
}

const LEGACY_JSON_NAME = 'clerkbox-db.json'
const SQLITE_NAME = 'clerkbox.db'
/** 内存库防抖落盘间隔：流式期间高频写合并成一次 export */
const PERSIST_DEBOUNCE_MS = 300
/** 防抖上限：流式写入每 50ms 就来一次（agent-core 的节流），只讲防抖会让落盘无限推迟，
 *  一整轮 run 都不落盘；崩溃/退出兜底失效时丢的是整段对话。超过此时点立即写。 */
const PERSIST_MAX_PENDING_MS = 2000
/** 磁盘忙（EBUSY/EACCES/写入失败）后的单次重试间隔 */
const PERSIST_RETRY_MS = 1000
/** wasm 引擎初始化上限：与启动动画的兜底时长同量级，超时即降级而不是把启动挂住 */
const ENGINE_BOOTSTRAP_TIMEOUT_MS = 15_000

/** 给一个可能永不 settle 的 Promise 加时限（超时抛错，交由调用方走非破坏降级） */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    )
  })
}

function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 会话自愈行的标题派生：切割规则取自 chat-row 的唯一实现（此处曾自有一套 20 字规则，
 *  与渲染层/宿主的 30 字规则并存，导致自愈建行的会话与正常改名的会话标题长度不一致） */
function deriveSessionTitle(content: unknown): string {
  const text = typeof content === 'string' ? content.trim().replace(/\s+/g, ' ') : ''
  return text ? truncateSessionTitle(text) : NEW_SESSION_TITLE
}

/** 会话行的 data 列里是否带归档时间戳（老数据没有这个键 = 活动会话） */
function isArchivedRow(data: unknown): boolean {
  if (typeof data !== 'string' || !data) return false
  try {
    const parsed: unknown = JSON.parse(data)
    return typeof (parsed as { archived_at?: unknown })?.archived_at === 'number'
  } catch {
    return false
  }
}

/** 会话行整行 JSON 里是不是划词侧聊（托盘「对话记录」不该列它） */
function isSideSessionData(data: unknown): boolean {
  if (typeof data !== 'string' || !data) return false
  try {
    return isSideSessionRow(JSON.parse(data) as Row)
  } catch {
    return false
  }
}

/** 原子写文件：tmp + fsync + rename，rename 失败降级 copy（与 rt-account 同模式） */
function writeFileAtomic(filePath: string, data: Buffer | string): void {
  const tmp = `${filePath}.tmp-${process.pid}`
  // 先写 tmp 再 rename：rename 是原子替换，但缓冲区里的字节不是。
  // 不 fsync 就改名，掉电后可能把「路径已替换、内容为空」的文件留下来当真库。
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try {
      fs.copyFileSync(tmp, filePath)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
    if (!fs.existsSync(filePath)) throw err
  }
}

/** kv 里的 recents 可能是空串/非 JSON（外来写入或半截状态）：宽容解析。
 *  这一步抛错会把整个 SQLite 引擎打回 JSON 降级分支，代价与数据丢失同量级。 */
function parseRecentsValue(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * 降级到 JSON 引擎前的自愈：迁移成功那一刻旧 JSON 被改名成 `*.migrated-<ts>.bak`，
 * 若此时直接去开不存在的 legacyPath，用户看到的就是「历史全空」。
 * 只复制一份回来，绝不删除任何一份既有文件。
 */
function restoreLegacyJson(legacyPath: string): void {
  if (fs.existsSync(legacyPath)) return
  const dir = path.dirname(legacyPath)
  const prefix = `${path.basename(legacyPath)}.migrated-`
  try {
    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
      .map((name) => ({ name, stamp: Number(name.slice(prefix.length, -4)) || 0 }))
      .sort((a, b) => b.stamp - a.stamp)
    const newest = backups[0]
    if (!newest) return
    fs.copyFileSync(path.join(dir, newest.name), legacyPath)
    console.warn(`[db] 降级到 JSON 引擎：已从 ${newest.name} 还原旧库副本`)
  } catch (error) {
    console.error('[db] 还原旧库副本失败，只能按空库继续：', error)
  }
}

/**
 * 降级元信息（BE-02）：把「这份 JSON 是降级期间用的」记在库本身，恢复时才能识别并增量合并，
 * 而不是把降级期间的新写入当成历史残留丢掉。
 *
 * 刻意**不在降级那一刻写文件**：降级路径的既有不变量是「有现成的 JSON 就绝不碰它」
 * （tests/db.test.ts 逐字节比对），标记等到第一次真实写入时再随写落盘。
 * 一次写入都没发生的降级没有增量要合并，也就不需要标记。
 */
interface DegradedMeta {
  degradedFromSqliteAt: number
  degradedBaseRevision: number
  degradedSqliteMeta?: { exists: boolean; size?: number; mtimeMs?: number }
}

function makeDegradedMeta(legacyPath: string, sqlitePath: string): DegradedMeta | undefined {
  try {
    const db: LegacyDatabase = fs.existsSync(legacyPath)
      ? parseLegacyJson(fs.readFileSync(legacyPath, 'utf-8'))
      : { sessions: [], messages: {}, recentsFolders: [], revision: 0 }
    // 连续降级（上一次还没恢复）：保留原标记/基线/墓碑，重置会把已记录的删除抹掉
    if (db.degradedFromSqliteAt != null) {
      return {
        degradedFromSqliteAt: db.degradedFromSqliteAt,
        degradedBaseRevision: db.degradedBaseRevision ?? db.revision ?? 0,
        degradedSqliteMeta: db.degradedSqliteMeta,
      }
    }
    const meta: DegradedMeta = {
      degradedFromSqliteAt: Date.now(),
      degradedBaseRevision: db.revision ?? 0,
    }
    try {
      if (fs.existsSync(sqlitePath)) {
        const st = fs.statSync(sqlitePath)
        meta.degradedSqliteMeta = { exists: true, size: st.size, mtimeMs: st.mtimeMs }
      } else {
        meta.degradedSqliteMeta = { exists: false }
      }
    } catch {
      meta.degradedSqliteMeta = { exists: false }
    }
    return meta
  } catch (error) {
    console.error('[db] 读取降级标记失败（恢复时将无法自动合并）:', error)
    return undefined
  }
}

// ── 旧 JSON 格式读取（迁移与降级引擎共用的宽容解析，语义同原 readDb）──

interface LegacyDatabase {
  sessions: Row[]
  messages: Record<string, Row[]>
  recentsFolders?: string[]
  revision?: number
  // BE-02 降级标记：只有降级分支会写。恢复时据此把「降级期间写过的 JSON」增量合并回 SQLite，
  // 而不是当成历史迁移残留忽略。缺字段（老文件/纯迁移残留）一律按「未降级」处理。
  degradedFromSqliteAt?: number
  /** 进入降级那一刻的 revision：恢复时 revision 未超过它 = 降级期间一笔没写，JSON 只是旧快照 */
  degradedBaseRevision?: number
  /** 降级时 SQLite 文件的可获得元信息（存在性/大小/mtime），供诊断分叉来源 */
  degradedSqliteMeta?: { exists: boolean; size?: number; mtimeMs?: number }
  /** 降级期间的删除墓碑：恢复合并时据此区分「SQLite 有而 JSON 没有」是删掉的还是 SQLite 侧新增的 */
  degradedTombstones?: { sessions: string[]; messages: string[] }
}

/** 墓碑宽容解析：外来写入/半截状态都不许把整个引擎打回降级 */
function parseTombstones(value: unknown): { sessions: string[]; messages: string[] } {
  const pick = (arr: unknown): string[] =>
    Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
  if (!isRecord(value)) return { sessions: [], messages: [] }
  return { sessions: pick(value.sessions), messages: pick(value.messages) }
}

/** 读一行（sql.js exec 不接受 undefined 绑定，统一转字符串） */
function selectOne(db: SqlJsDatabase, sql: string, params: (string | number)[] = []): Row | undefined {
  const result = db.exec(sql, params)
  if (result.length === 0 || !result[0]) return undefined
  const { columns, values } = result[0]
  const first = values[0]
  if (!first) return undefined
  const row: Row = {}
  columns.forEach((col, i) => { row[col] = first[i] as unknown })
  return row
}

/** 把当前 SQLite 内容导出成旧 JSON 形状：降级恢复后用它把 JSON 侧也拉到同一水位 */
function exportSqliteAsLegacy(db: SqlJsDatabase, recents: string[], revision: number): LegacyDatabase {
  const sessions: Row[] = []
  const sessionResult = db.exec('SELECT data FROM sessions')
  if (sessionResult[0]) {
    for (const value of sessionResult[0].values) {
      const raw = asString(value[0])
      try { sessions.push(JSON.parse(raw) as Row) } catch { /* 坏行跳过，不让导出整体失败 */ }
    }
  }
  const messages: Record<string, Row[]> = {}
  const messageResult = db.exec('SELECT data FROM messages ORDER BY rowid')
  if (messageResult[0]) {
    for (const value of messageResult[0].values) {
      const raw = asString(value[0])
      try {
        const row = JSON.parse(raw) as Row
        const sid = typeof row.session_id === 'string' ? row.session_id : ''
        if (!sid) continue
        if (!messages[sid]) messages[sid] = []
        messages[sid]!.push(row)
      } catch { /* 同上 */ }
    }
  }
  return { sessions, messages, recentsFolders: recents, revision }
}

/**
 * 降级恢复时的增量合并（BE-02）。
 *
 * 两侧都是「完整行集合」，所以合并 = 按 id 取并集：SQLite 侧有、JSON 侧没有的（降级前写入的
 * 新历史）原样保留；只有同 id 冲突才比新旧（updated_at / timestamp 新者胜出，败者整行进冲突
 * 备份文件，不丢）。降级期间的删除靠墓碑生效：墓碑命中的行从 SQLite 侧删掉。
 *
 * 任何一步抛错都 ROLLBACK：两侧文件都不删、不改，合并要么整体生效要么整体没发生。
 */
function mergeDegradedJsonIntoSqlite(
  db: SqlJsDatabase,
  legacyPath: string
): { merged: boolean; inserted: number; conflicts: number } {
  if (!fs.existsSync(legacyPath)) return { merged: false, inserted: 0, conflicts: 0 }
  let legacy: LegacyDatabase
  try {
    legacy = parseLegacyJson(fs.readFileSync(legacyPath, 'utf-8'))
  } catch {
    return { merged: false, inserted: 0, conflicts: 0 }
  }
  // 没有降级标记 = 纯历史迁移残留：那份 JSON 由既有的「空库才导入」路径处理，不是分叉
  if (legacy.degradedFromSqliteAt == null) return { merged: false, inserted: 0, conflicts: 0 }

  const tombstones = legacy.degradedTombstones ?? { sessions: [], messages: [] }
  const conflicts: Row[] = []
  let inserted = 0
  let mergedRecents: string[] = []
  let mergedRevision = 0

  db.run('BEGIN')
  try {
    for (const s of legacy.sessions) {
      const id = typeof s.id === 'string' ? s.id : ''
      if (!id) continue
      const existing = selectOne(db, 'SELECT id, updated_at, data FROM sessions WHERE id = ?', [id])
      if (!existing) {
        db.run('INSERT OR REPLACE INTO sessions (id, title, updated_at, data) VALUES (?, ?, ?, ?)', [
          id, asString(s.title), asNumber(s.updated_at), JSON.stringify(s),
        ])
        inserted += 1
        continue
      }
      const jsonTs = asNumber(s.updated_at)
      if (jsonTs > asNumber(existing.updated_at)) {
        conflicts.push(JSON.parse(asString(existing.data)) as Row)
        db.run('UPDATE sessions SET title = ?, updated_at = ?, data = ? WHERE id = ?', [
          asString(s.title), jsonTs, JSON.stringify(s), id,
        ])
      }
    }

    for (const [fallbackSessionId, msgs] of Object.entries(legacy.messages)) {
      for (const m of msgs) {
        const id = typeof m.id === 'string' ? m.id : ''
        if (!id) continue
        const sid = typeof m.session_id === 'string' && m.session_id ? m.session_id : fallbackSessionId
        const row = { ...m, session_id: sid }
        const existing = selectOne(db, 'SELECT id, timestamp, data FROM messages WHERE id = ?', [id])
        if (!existing) {
          db.run('INSERT OR REPLACE INTO messages (id, session_id, timestamp, data) VALUES (?, ?, ?, ?)', [
            id, sid, asNumber(m.timestamp), JSON.stringify(row),
          ])
          inserted += 1
          continue
        }
        const jsonTs = asNumber(m.timestamp)
        if (jsonTs > asNumber(existing.timestamp)) {
          conflicts.push(JSON.parse(asString(existing.data)) as Row)
          db.run('UPDATE messages SET session_id = ?, timestamp = ?, data = ? WHERE id = ?', [
            sid, jsonTs, JSON.stringify(row), id,
          ])
        }
      }
    }

    // 墓碑优先于并集：降级期间删掉的行，SQLite 侧必须跟着消失
    for (const sid of tombstones.sessions) {
      db.run('DELETE FROM messages WHERE session_id = ?', [sid])
      db.run('DELETE FROM sessions WHERE id = ?', [sid])
    }
    for (const mid of tombstones.messages) {
      db.run('DELETE FROM messages WHERE id = ?', [mid])
    }

    const recentsRaw = selectOne(db, `SELECT value FROM kv WHERE key = 'recentsFolders'`)?.value
    const sqliteRecents = parseRecentsValue(recentsRaw)
    mergedRecents = [...new Set([...sqliteRecents, ...(legacy.recentsFolders ?? [])])].slice(0, 8)
    db.run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('recentsFolders', ?)`, [
      JSON.stringify(mergedRecents),
    ])
    const revisionRaw = selectOne(db, `SELECT value FROM kv WHERE key = 'revision'`)?.value
    const sqliteRevision = typeof revisionRaw === 'string' ? Number(revisionRaw) || 0 : 0
    mergedRevision = Math.max(sqliteRevision, legacy.revision ?? 0) + 1
    db.run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('revision', ?)`, [String(mergedRevision)])
    db.run('COMMIT')
  } catch (error) {
    try { db.run('ROLLBACK') } catch { /* 回滚失败也不掩盖原始错误 */ }
    throw error
  }

  const stamp = Date.now()
  // 原 JSON 原样留一份：合并过程本身出错时还能人工核对（既有风格是只留副本、从不删）
  try {
    writeFileAtomic(`${legacyPath}.reconciled-${stamp}.bak`, fs.readFileSync(legacyPath))
  } catch (error) {
    console.error('[db] 合并前备份 JSON 失败（合并本身已完成）:', error)
  }
  if (conflicts.length > 0) {
    try {
      writeFileAtomic(`${legacyPath}.conflicts-${stamp}.json`, JSON.stringify(conflicts, null, 2))
    } catch (error) {
      console.error('[db] 冲突备份写入失败:', error)
    }
  }
  // 把 JSON 侧也拉到合并后的水位：下一次再降级时拿到的不是更旧的快照
  try {
    const exported = exportSqliteAsLegacy(db, mergedRecents, mergedRevision)
    writeFileAtomic(legacyPath, JSON.stringify(exported, null, 2))
  } catch (error) {
    console.error('[db] 回写合并后的 JSON 快照失败（SQLite 侧已合并，数据不丢）:', error)
  }
  console.log(`[db] merged degraded JSON into SQLite (${inserted} inserted, ${conflicts.length} conflicts)`)
  return { merged: true, inserted, conflicts: conflicts.length }
}

function parseLegacyJson(text: string): LegacyDatabase {
  const parsed: unknown = JSON.parse(text)
  if (!isRecord(parsed)) throw new Error('Database root must be an object')
  const meta = isRecord(parsed.degradedSqliteMeta)
    ? {
        exists: parsed.degradedSqliteMeta.exists === true,
        size: typeof parsed.degradedSqliteMeta.size === 'number' ? parsed.degradedSqliteMeta.size : undefined,
        mtimeMs: typeof parsed.degradedSqliteMeta.mtimeMs === 'number' ? parsed.degradedSqliteMeta.mtimeMs : undefined,
      }
    : undefined
  return {
    sessions: Array.isArray(parsed.sessions) ? parsed.sessions.filter(isRecord) : [],
    messages: isRecord(parsed.messages)
      ? Object.fromEntries(
          Object.entries(parsed.messages).map(([id, rows]) => [
            id,
            Array.isArray(rows) ? rows.filter(isRecord) : [],
          ]),
        )
      : {},
    recentsFolders: Array.isArray(parsed.recentsFolders)
      ? parsed.recentsFolders.filter((f): f is string => typeof f === 'string')
      : [],
    revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
    degradedFromSqliteAt: typeof parsed.degradedFromSqliteAt === 'number' ? parsed.degradedFromSqliteAt : undefined,
    degradedBaseRevision: typeof parsed.degradedBaseRevision === 'number' ? parsed.degradedBaseRevision : undefined,
    degradedSqliteMeta: meta,
    degradedTombstones: parseTombstones(parsed.degradedTombstones),
  }
}

// ── SQLite 引擎（sql.js WASM，内存库 + 防抖原子落盘）──

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
-- 引擎标记：本引擎创建/接管的库才有此键，用于识别「遗留库」与「我们自己的库」
INSERT OR IGNORE INTO kv (key, value) VALUES ('engineVersion', 'sqlite-1');
`

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

class SqliteChatStore implements ChatStore {
  readonly kind = 'sqlite' as const
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  /** 首次未落盘写入的时刻（0 = 无待落盘内容）；用于给防抖设上限 */
  private pendingSince = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly db: SqlJsDatabase,
    private readonly filePath: string,
    private revision: number,
    private recents: string[],
    private readonly onSessionDeleted?: (id: string) => void,
  ) {}

  /** 每次写操作后调用：全局修订号 +1（供另一端 dbGetRevision 廉价检测）并调度落盘 */
  private afterMutation(): void {
    this.revision += 1
    this.db.run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('revision', ?)`, [String(this.revision)])
    const now = Date.now()
    if (!this.pendingSince) this.pendingSince = now
    if (this.persistTimer) clearTimeout(this.persistTimer)
    // 常规 300ms 防抖，但自第一次未落盘写入起最多再等 PERSIST_MAX_PENDING_MS：
    // 持续写入（流式）只能推迟落盘，不能无限期取消它
    const deadline = this.pendingSince + PERSIST_MAX_PENDING_MS - now
    if (deadline <= 0) {
      this.persistTimer = null
      this.flush()
      return
    }
    this.persistTimer = setTimeout(() => this.flush(), Math.min(PERSIST_DEBOUNCE_MS, deadline))
    this.persistTimer.unref?.()
  }

  /** 强制落盘（同步）：退出路径与防抖回调共用；失败记日志并择机重试一次 */
  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.pendingSince = 0
    try {
      writeFileAtomic(this.filePath, Buffer.from(this.db.export()))
    } catch (error) {
      console.error('[db] sqlite persist failed:', error)
      // 磁盘忙/临时锁定多是瞬时的：静默失败等于此后整段对话只活在内存里
      if (!this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null
          this.flush()
        }, PERSIST_RETRY_MS)
        this.retryTimer.unref?.()
      }
    }
  }

  private queryRows(sql: string, params: (string | number)[]): Row[] {
    const result = this.db.exec(sql, params)
    if (result.length === 0 || !result[0]) return []
    const { columns, values } = result[0]
    return values.map((v) => {
      const obj: Row = {}
      columns.forEach((col, i) => {
        obj[col] = v[i] as unknown
      })
      return obj
    })
  }

  private queryDataRows(sql: string, params: (string | number)[]): Row[] {
    return this.queryRows(sql, params).map((row) => JSON.parse(asString(row.data)) as Row)
  }

  /** 同步会话 updated_at（列与整行 JSON 双写，与旧引擎 touchSessionUpdatedAt 同义） */
  private touchSession(sessionId: string, ts: number): void {
    const rows = this.queryDataRows('SELECT data FROM sessions WHERE id = ?', [sessionId])
    if (rows.length === 0 || !rows[0]) return
    const session = rows[0]
    session.updated_at = ts
    this.db.run('UPDATE sessions SET updated_at = ?, data = ? WHERE id = ?', [
      ts,
      JSON.stringify(session),
      sessionId,
    ])
  }

  /** 会话行缺失时自愈重建（与旧引擎同策略：消息不成孤儿） */
  private ensureSessionRow(sessionId: string, ts: number, contentForTitle: unknown): void {
    const exists = this.queryRows('SELECT id FROM sessions WHERE id = ?', [sessionId])
    if (exists.length > 0) return
    const row: Row = {
      id: sessionId,
      title: deriveSessionTitle(contentForTitle),
      created_at: ts,
      updated_at: ts,
    }
    this.db.run('INSERT INTO sessions (id, title, updated_at, data) VALUES (?, ?, ?, ?)', [
      sessionId,
      asString(row.title),
      ts,
      JSON.stringify(row),
    ])
  }

  // ── 读操作（内存库直查，无磁盘 I/O）──

  async getAllSessions(): Promise<Row[]> {
    return this.queryDataRows('SELECT data FROM sessions ORDER BY rowid', [])
  }

  async getMessages(sessionId: string): Promise<Row[]> {
    // ORDER BY rowid = 插入序（与 JSON 数组序一致）；upsert 走 UPDATE 原位不打乱顺序
    return this.queryDataRows('SELECT data FROM messages WHERE session_id = ? ORDER BY rowid', [sessionId])
  }

  async getRecents(): Promise<string[]> {
    return [...this.recents]
  }

  async getRevision(): Promise<number> {
    return this.revision
  }

  async getRecentSessions(): Promise<TraySessionItem[]> {
    // 归档会话不进托盘「对话记录」：归档的语义就是从日常入口隐退
    return this.queryRows('SELECT id, title, updated_at, data FROM sessions ORDER BY updated_at DESC', [])
      .map((row) => ({
        id: asString(row.id),
        title: asString(row.title),
        updatedAt: asNumber(row.updated_at),
        archived: isArchivedRow(row.data),
        side: isSideSessionData(row.data),
      }))
      .filter((row) => !row.archived && !row.side)
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
  }

  // ── 写操作（语义与旧 JSON 引擎逐一对齐）──

  async createSession(row: Row): Promise<void> {
    if (typeof row?.id !== 'string' || !row.id) throw new Error('Invalid session row')
    const existing = this.queryDataRows('SELECT data FROM sessions WHERE id = ?', [row.id])
    const merged: Row = existing.length > 0 ? { ...existing[0], ...row } : row
    // 用 UPSERT 而不是 INSERT OR REPLACE：后者是「删了再插」，会重发行号，
    // 而 getAllSessions 按 rowid 排序——重新打开一个会话就把它甩到列表末尾。
    // 旧 JSON 引擎是数组原位替换，消息侧同理走 UPDATE（见 addMessage），会话必须同构。
    this.db.run(
      `INSERT INTO sessions (id, title, updated_at, data) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at, data = excluded.data`,
      [row.id, asString(merged.title), asNumber(merged.updated_at), JSON.stringify(merged)],
    )
    this.afterMutation()
  }

  async updateSessionTitle(id: string, title: string, updatedAt: number): Promise<void> {
    const rows = this.queryDataRows('SELECT data FROM sessions WHERE id = ?', [id])
    if (rows.length > 0 && rows[0]) {
      const session = rows[0]
      session.title = title
      session.updated_at = updatedAt
      this.db.run('UPDATE sessions SET title = ?, updated_at = ?, data = ? WHERE id = ?', [
        title,
        updatedAt,
        JSON.stringify(session),
        id,
      ])
    }
    // 与旧引擎一致：会话不存在也照常提交（修订号照常 +1）
    this.afterMutation()
  }

  async deleteSession(id: string): Promise<void> {
    this.db.run('DELETE FROM sessions WHERE id = ?', [id])
    this.db.run('DELETE FROM messages WHERE session_id = ?', [id])
    this.afterMutation()
    this.onSessionDeleted?.(id)
  }

  /**
   * 归档 / 恢复：只改会话行（archived_at 存在整行 JSON 里，不新增列 —— 老库无需迁移，
   * 缺字段一律按活动会话读）。归档不碰 updated_at；恢复时刷新它，让会话回到活动列表顶部。
   */
  async setSessionArchived(id: string, archivedAt: number | null): Promise<void> {
    const rows = this.queryDataRows('SELECT data FROM sessions WHERE id = ?', [id])
    if (rows.length === 0 || !rows[0]) return
    const session = rows[0]
    if (archivedAt === null) {
      delete session.archived_at
      session.updated_at = Date.now()
    } else {
      session.archived_at = archivedAt
    }
    this.db.run('UPDATE sessions SET updated_at = ?, data = ? WHERE id = ?', [
      asNumber(session.updated_at),
      JSON.stringify(session),
      id,
    ])
    this.afterMutation()
  }

  async setRecents(recents: unknown): Promise<void> {
    this.recents = Array.isArray(recents)
      ? recents.filter((f): f is string => typeof f === 'string').slice(0, 8)
      : []
    this.db.run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('recentsFolders', ?)`, [
      JSON.stringify(this.recents),
    ])
    this.afterMutation()
  }

  async addMessage(row: Row): Promise<void> {
    if (typeof row?.id !== 'string' || !row.id || typeof row.session_id !== 'string' || !row.session_id) {
      throw new Error('Invalid message row')
    }
    const ts = asNumber(row.timestamp, Date.now())
    this.db.run('BEGIN')
    try {
      const existing = this.queryRows('SELECT rowid FROM messages WHERE id = ?', [row.id])
      const data = JSON.stringify(row)
      if (existing.length > 0) {
        // 原位更新保持插入序（同旧引擎的 msgs[idx] = row）
        this.db.run('UPDATE messages SET session_id = ?, timestamp = ?, data = ? WHERE id = ?', [
          row.session_id,
          ts,
          data,
          row.id,
        ])
      } else {
        this.db.run('INSERT INTO messages (id, session_id, timestamp, data) VALUES (?, ?, ?, ?)', [
          row.id,
          row.session_id,
          ts,
          data,
        ])
      }
      this.ensureSessionRow(row.session_id, ts, row.content)
      this.touchSession(row.session_id, ts)
      this.db.run('COMMIT')
    } catch (error) {
      this.db.run('ROLLBACK')
      throw error
    }
    this.afterMutation()
  }

  async updateMessage(
    id: string,
    content: string,
    toolCalls?: string,
    toolResults?: string,
    thinkingContent?: string | null,
    finishReason?: string | null,
  ): Promise<void> {
    const rows = this.queryDataRows('SELECT data FROM messages WHERE id = ?', [id])
    if (rows.length === 0 || !rows[0]) return // 未找到：与旧引擎一致不写不 bump
    const row = rows[0]
    row.content = content
    if (toolCalls !== undefined) row.tool_calls = toolCalls
    if (toolResults !== undefined) row.tool_results = toolResults
    if (thinkingContent !== undefined) row.thinking_content = thinkingContent
    if (finishReason !== undefined) row.finish_reason = finishReason

    this.db.run('BEGIN')
    try {
      this.db.run('UPDATE messages SET data = ? WHERE id = ?', [JSON.stringify(row), id])
      this.touchSession(asString(row.session_id), Date.now())
      this.db.run('COMMIT')
    } catch (error) {
      this.db.run('ROLLBACK')
      throw error
    }
    this.afterMutation()
  }

  async deleteMessagesBefore(sessionId: string, beforeId: string): Promise<void> {
    const found = this.queryRows('SELECT rowid FROM messages WHERE session_id = ? AND id = ?', [
      sessionId,
      beforeId,
    ])
    if (found.length === 0 || !found[0]) return
    this.db.run('DELETE FROM messages WHERE session_id = ? AND rowid < ?', [
      sessionId,
      asNumber(found[0].rowid),
    ])
    this.afterMutation()
  }

  async clearMessages(sessionId: string): Promise<void> {
    this.db.run('DELETE FROM messages WHERE session_id = ?', [sessionId])
    this.afterMutation()
  }

  /**
   * 截断到点：删掉 fromId 及其之后的所有消息。
   * 按 rowid 而不是 timestamp —— 插入序才是对话序，时间戳在同毫秒写入时会打乱分支。
   */
  async deleteMessagesFrom(sessionId: string, fromId: string): Promise<void> {
    const found = this.queryRows('SELECT rowid FROM messages WHERE session_id = ? AND id = ?', [
      sessionId,
      fromId,
    ])
    if (found.length === 0 || !found[0]) return
    this.db.run('BEGIN')
    try {
      this.db.run('DELETE FROM messages WHERE session_id = ? AND rowid >= ?', [
        sessionId,
        asNumber(found[0].rowid),
      ])
      this.touchSession(sessionId, Date.now())
      this.db.run('COMMIT')
    } catch (error) {
      this.db.run('ROLLBACK')
      throw error
    }
    this.afterMutation()
    // 撤回之后会回收快照；先落下截断结果，缩短旧历史仍在磁盘的窗口。
    this.flush()
  }

  /** 合并写入消息行的指定列（未出现在 patch 里的键保持原值） */
  async patchMessage(id: string, patch: Row): Promise<void> {
    if (!isRecord(patch)) return
    const rows = this.queryDataRows('SELECT data FROM messages WHERE id = ?', [id])
    if (rows.length === 0 || !rows[0]) return
    const row = { ...rows[0], ...patch }

    this.db.run('BEGIN')
    try {
      this.db.run('UPDATE messages SET data = ? WHERE id = ?', [JSON.stringify(row), id])
      this.touchSession(asString(row.session_id), Date.now())
      this.db.run('COMMIT')
    } catch (error) {
      this.db.run('ROLLBACK')
      throw error
    }
    this.afterMutation()
  }

  /** 原子压缩：事务内整体替换该会话消息（对应旧引擎借 writeDb 原子性的语义） */
  async compactMessages(sessionId: string, rows: Row[]): Promise<void> {
    if (typeof sessionId !== 'string' || !sessionId || !Array.isArray(rows)) {
      throw new Error('Invalid compact payload')
    }
    for (const row of rows) {
      if (!isRecord(row) || typeof row.id !== 'string' || !row.id) {
        throw new Error('Invalid message row in compact payload')
      }
    }
    this.db.run('BEGIN')
    try {
      this.db.run('DELETE FROM messages WHERE session_id = ?', [sessionId])
      for (const row of rows) {
        this.db.run('INSERT INTO messages (id, session_id, timestamp, data) VALUES (?, ?, ?, ?)', [
          asString(row.id),
          sessionId,
          asNumber(row.timestamp, Date.now()),
          JSON.stringify(row),
        ])
      }
      if (rows.length > 0) {
        const last = rows[rows.length - 1]!
        this.ensureSessionRow(sessionId, asNumber(last.timestamp, Date.now()), last.content)
      }
      this.touchSession(sessionId, Date.now())
      this.db.run('COMMIT')
    } catch (error) {
      this.db.run('ROLLBACK')
      throw error
    }
    this.afterMutation()
  }

  /**
   * 会话分叉：单事务内「读源行 → 选前缀 → 写新会话行与全部消息行」。
   * 任何一步失败都整体回滚 —— 不会出现「会话行建了、消息只复制了一半」的半条会话。
   */
  async forkSession(input: ForkSessionInput): Promise<ForkSessionResult> {
    const { sourceSessionId, anchorMessageId, newSessionId, expectedHistoryVersion } = input
    if (typeof sourceSessionId !== 'string' || !sourceSessionId) throw new Error('fork-invalid-source')
    if (typeof anchorMessageId !== 'string' || !anchorMessageId) throw new Error('fork-invalid-anchor')
    if (typeof newSessionId !== 'string' || !newSessionId) throw new Error('fork-invalid-target')

    let result: ForkSessionResult | null = null
    this.db.run('BEGIN')
    try {
      const sourceRows = this.queryDataRows('SELECT data FROM sessions WHERE id = ?', [sourceSessionId])
      if (sourceRows.length === 0 || !sourceRows[0]) throw new Error('fork-source-not-found')
      const rows = this.queryDataRows(
        'SELECT data FROM messages WHERE session_id = ? ORDER BY rowid',
        [sourceSessionId],
      ) as unknown as MessageRow[]
      const decision = planSessionFork(rows, anchorMessageId, expectedHistoryVersion)
      if (!decision.ok) throw new Error(`fork-${decision.error}`)

      const now = Date.now()
      // 继承工作目录、harness 与其余会话字段；只换身份与时间戳
      const session: Row = { ...sourceRows[0], id: newSessionId, created_at: now, updated_at: now }
      this.db.run('INSERT INTO sessions (id, title, updated_at, data) VALUES (?, ?, ?, ?)', [
        newSessionId,
        asString(session.title),
        now,
        JSON.stringify(session),
      ])
      const copies = forkMessageRows(decision.plan.prefix, newSessionId, makeForkMessageId)
      for (const row of copies) {
        this.db.run('INSERT INTO messages (id, session_id, timestamp, data) VALUES (?, ?, ?, ?)', [
          asString(row.id),
          newSessionId,
          asNumber(row.timestamp, now),
          JSON.stringify(row),
        ])
      }
      this.db.run('COMMIT')
      result = {
        sessionId: newSessionId,
        anchorMessageId,
        messageCount: copies.length,
        snapshotRefs: decision.plan.snapshotRefs,
      }
    } catch (error) {
      this.db.run('ROLLBACK')
      throw error
    }
    this.afterMutation()
    return result
  }
  /**
   * 对话正文搜索（SQLite）：LIKE 只做候选粗筛，真正的命中判定与摘录走 chat-search 的统一口径。
   * 查询里带 JSON 会转义的字符（引号、反斜杠、控制符）时 LIKE 必然漏候选，此时退回整会话扫描。
   */
  async searchMessages(query: string, limit = 40): Promise<MessageSearchHit[]> {
    const normalized = normalizeQuery(query)
    if (!normalized) return []
    const cap = Math.min(Math.max(Math.trunc(limit) || 40, 1), 200)
    const needsFullScan = normalized.includes('"') || normalized.includes(String.fromCharCode(92)) || normalized.split('').some((ch) => ch.charCodeAt(0) < 32)
    const likePattern = '%' + normalized.split('').map((ch) => (ch === '%' || ch === '_' ? String.fromCharCode(92) + ch : ch)).join('') + '%'
    const sessions = this.queryDataRows('SELECT data FROM sessions ORDER BY updated_at DESC', [])
    const hits: MessageSearchHit[] = []
    for (const session of sessions) {
      if (hits.length >= cap) break
      const sessionId = asString(session.id)
      // 划词侧聊不是主对话：正文搜索不该把它当成可跳转的历史
      if (!sessionId || typeof session.archived_at === 'number' || isSideSessionRow(session)) continue
      const rows = needsFullScan
        ? this.queryDataRows('SELECT data FROM messages WHERE session_id = ? ORDER BY rowid', [sessionId])
        : this.queryDataRows('SELECT data FROM messages WHERE session_id = ? AND data LIKE ? ESCAPE ? ORDER BY rowid', [sessionId, likePattern, String.fromCharCode(92)])
      for (const row of rows) {
        const match = buildExcerpt(searchableMessageText(row), normalized)
        if (!match) continue
        hits.push({
          sessionId,
          messageId: asString(row.id),
          excerpt: match.excerpt,
          matchIndex: match.matchIndex,
          timestamp: asNumber(row.timestamp),
        })
        if (hits.length >= cap) break
      }
    }
    return hits
  }

}

// ── JSON 引擎（旧实现原样保留为降级路径：SQLite 不可用时行为与旧版完全一致）──

class JsonChatStore implements ChatStore {
  readonly kind = 'json' as const
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath: string,
    private readonly degradedMeta?: DegradedMeta,
    private readonly onSessionDeleted?: (id: string) => void,
  ) {}

  private enqueue(fn: () => void): Promise<void> {
    const write = this.writeQueue.then(fn)
    this.writeQueue = write.catch((err) => {
      console.error('[db] JSON write failed:', err)
    })
    return write
  }

  private async settled(): Promise<void> {
    await this.writeQueue
  }

  private readDb(): LegacyDatabase {
    try {
      if (fs.existsSync(this.filePath)) {
        return parseLegacyJson(fs.readFileSync(this.filePath, 'utf-8'))
      }
    } catch {
      // 损坏时备份后按空库处理（与旧引擎一致，绝不阻塞启动）
      try {
        if (fs.existsSync(this.filePath)) {
          fs.copyFileSync(this.filePath, `${this.filePath}.backup.${Date.now()}`)
          console.error('[db] JSON corrupt, backed up')
        }
      } catch { /* 备份失败保留原始错误 */ }
    }
    return { sessions: [], messages: {}, recentsFolders: [], revision: 0 }
  }

  private writeDb(db: LegacyDatabase): void {
    // 降级标记随第一次真实写入落盘，降级本身不碰文件
    if (this.degradedMeta && db.degradedFromSqliteAt == null) {
      db.degradedFromSqliteAt = this.degradedMeta.degradedFromSqliteAt
      db.degradedBaseRevision = this.degradedMeta.degradedBaseRevision
      db.degradedSqliteMeta = this.degradedMeta.degradedSqliteMeta
    }
    db.revision = (db.revision || 0) + 1
    writeFileAtomic(this.filePath, JSON.stringify(db, null, 2))
  }

  private touch(db: LegacyDatabase, sessionId: string, ts: number): void {
    const session = db.sessions.find((s) => s.id === sessionId)
    if (session) session.updated_at = ts
  }

  private messageIds(rows: Row[] | undefined): string[] {
    return (rows ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
  }

  /** 降级期间的删除必须留墓碑：否则恢复时无法区分「SQLite 有而 JSON 没有」是删掉的还是 SQLite 侧新增的 */
  private addTombstones(db: LegacyDatabase, sessionId: string | null, messageIds: string[]): void {
    const t = db.degradedTombstones ?? (db.degradedTombstones = { sessions: [], messages: [] })
    if (sessionId && !t.sessions.includes(sessionId)) t.sessions.push(sessionId)
    for (const id of messageIds) if (!t.messages.includes(id)) t.messages.push(id)
  }

  flush(): void { /* JSON 引擎每次写入即落盘，无需 flush */ }

  async createSession(row: Row): Promise<void> {
    await this.enqueue(() => {
      if (typeof row?.id !== 'string' || !row.id) throw new Error('Invalid session row')
      const db = this.readDb()
      const idx = db.sessions.findIndex((s) => s.id === row.id)
      if (idx === -1) db.sessions.push(row)
      else db.sessions[idx] = { ...db.sessions[idx], ...row }
      if (!db.messages[row.id]) db.messages[row.id] = []
      this.writeDb(db)
    })
  }

  async updateSessionTitle(id: string, title: string, updatedAt: number): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      const session = db.sessions.find((s) => s.id === id)
      if (session) {
        session.title = title
        session.updated_at = updatedAt
      }
      this.writeDb(db)
    })
  }

  async deleteSession(id: string): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      this.addTombstones(db, id, this.messageIds(db.messages[id]))
      db.sessions = db.sessions.filter((s) => s.id !== id)
      delete db.messages[id]
      this.writeDb(db)
      this.onSessionDeleted?.(id)
    })
  }

  /** 归档 / 恢复：与 SQLite 引擎同语义（只改会话行；恢复时刷新 updated_at） */
  async setSessionArchived(id: string, archivedAt: number | null): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      const session = db.sessions.find((s) => s.id === id)
      if (!session) return
      if (archivedAt === null) {
        delete session.archived_at
        session.updated_at = Date.now()
      } else {
        session.archived_at = archivedAt
      }
      this.writeDb(db)
    })
  }

  async getAllSessions(): Promise<Row[]> {
    await this.settled()
    return this.readDb().sessions
  }

  async getRecents(): Promise<string[]> {
    await this.settled()
    return this.readDb().recentsFolders || []
  }

  async getRevision(): Promise<number> {
    await this.settled()
    return this.readDb().revision || 0
  }

  async getRecentSessions(): Promise<TraySessionItem[]> {
    await this.settled()
    return this.readDb()
      .sessions.map((row) => ({
        id: asString(row.id),
        title: asString(row.title),
        updatedAt: asNumber(row.updated_at),
        archived: typeof row.archived_at === 'number',
        side: isSideSessionRow(row),
      }))
      .filter((row) => row.id !== '' && !row.archived && !row.side)
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async setRecents(recents: unknown): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      db.recentsFolders = Array.isArray(recents)
        ? recents.filter((f): f is string => typeof f === 'string').slice(0, 8)
        : []
      this.writeDb(db)
    })
  }

  async addMessage(row: Row): Promise<void> {
    await this.enqueue(() => {
      if (typeof row?.id !== 'string' || !row.id || typeof row.session_id !== 'string' || !row.session_id) {
        throw new Error('Invalid message row')
      }
      const db = this.readDb()
      if (!db.messages[row.session_id]) db.messages[row.session_id] = []
      const msgs = db.messages[row.session_id]!
      const idx = msgs.findIndex((m) => m.id === row.id)
      if (idx !== -1) msgs[idx] = row
      else msgs.push(row)
      const ts = asNumber(row.timestamp, Date.now())
      if (!db.sessions.some((s) => s.id === row.session_id)) {
        db.sessions.push({
          id: row.session_id,
          title: deriveSessionTitle(row.content),
          created_at: ts,
          updated_at: ts,
        })
      }
      this.touch(db, row.session_id, ts)
      this.writeDb(db)
    })
  }

  async updateMessage(
    id: string,
    content: string,
    toolCalls?: string,
    toolResults?: string,
    thinkingContent?: string | null,
    finishReason?: string | null,
  ): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      let found = false
      for (const [sessionId, msgs] of Object.entries(db.messages)) {
        const msg = msgs.find((m) => m.id === id)
        if (msg) {
          msg.content = content
          if (toolCalls !== undefined) msg.tool_calls = toolCalls
          if (toolResults !== undefined) msg.tool_results = toolResults
          if (thinkingContent !== undefined) msg.thinking_content = thinkingContent
          if (finishReason !== undefined) msg.finish_reason = finishReason
          this.touch(db, sessionId, Date.now())
          found = true
          break
        }
      }
      if (found) this.writeDb(db)
    })
  }

  async getMessages(sessionId: string): Promise<Row[]> {
    await this.settled()
    return this.readDb().messages[sessionId] || []
  }

  async deleteMessagesBefore(sessionId: string, beforeId: string): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      const msgs = db.messages[sessionId]
      if (!msgs) return
      const idx = msgs.findIndex((m) => m.id === beforeId)
      if (idx === -1) return
      this.addTombstones(db, null, this.messageIds(msgs.slice(0, idx)))
      db.messages[sessionId] = msgs.slice(idx)
      this.writeDb(db)
    })
  }

  async clearMessages(sessionId: string): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      this.addTombstones(db, null, this.messageIds(db.messages[sessionId]))
      db.messages[sessionId] = []
      this.writeDb(db)
    })
  }

  async deleteMessagesFrom(sessionId: string, fromId: string): Promise<void> {
    await this.enqueue(() => {
      const db = this.readDb()
      const msgs = db.messages[sessionId]
      if (!msgs) return
      const idx = msgs.findIndex((m) => m.id === fromId)
      if (idx === -1) return
      // 恢复 SQLite 时也要删除被撤回的尾段，不能把保留下来的前缀标成已删除。
      this.addTombstones(db, null, this.messageIds(msgs.slice(idx)))
      db.messages[sessionId] = msgs.slice(0, idx)
      this.touch(db, sessionId, Date.now())
      this.writeDb(db)
    })
  }

  async patchMessage(id: string, patch: Row): Promise<void> {
    await this.enqueue(() => {
      if (!isRecord(patch)) return
      const db = this.readDb()
      for (const [sessionId, msgs] of Object.entries(db.messages)) {
        const msg = msgs.find((m) => m.id === id)
        if (msg) {
          db.messages[sessionId] = msgs.map((m) => (m.id === id ? { ...m, ...patch } : m))
          this.touch(db, sessionId, Date.now())
          this.writeDb(db)
          return
        }
      }
    })
  }

  async compactMessages(sessionId: string, rows: Row[]): Promise<void> {
    await this.enqueue(() => {
      if (typeof sessionId !== 'string' || !sessionId || !Array.isArray(rows)) {
        throw new Error('Invalid compact payload')
      }
      for (const row of rows) {
        if (!isRecord(row) || typeof row.id !== 'string' || !row.id) {
          throw new Error('Invalid message row in compact payload')
        }
      }
      const db = this.readDb()
      const kept = new Set(rows.map((r) => r.id))
      // 压缩整段替换：被摘掉的旧消息在恢复时要从 SQLite 侧一并删掉，否则它们会复活
      this.addTombstones(db, null, this.messageIds(db.messages[sessionId]).filter((id) => !kept.has(id)))
      db.messages[sessionId] = [...rows]
      if (rows.length > 0 && !db.sessions.some((s) => s.id === sessionId)) {
        const last = rows[rows.length - 1]!
        const ts = asNumber(last.timestamp, Date.now())
        db.sessions.push({ id: sessionId, title: deriveSessionTitle(last.content), created_at: ts, updated_at: ts })
      }
      this.touch(db, sessionId, Date.now())
      this.writeDb(db)
    })
  }

  /**
   * 会话分叉（JSON 引擎）：整份读写在一次 enqueue 内完成，写盘走原子替换，
   * 因此与 SQLite 的单事务等价 —— 失败时磁盘上不会留下半条会话。
   */
  async forkSession(input: ForkSessionInput): Promise<ForkSessionResult> {
    const { sourceSessionId, anchorMessageId, newSessionId, expectedHistoryVersion } = input
    if (typeof sourceSessionId !== 'string' || !sourceSessionId) throw new Error('fork-invalid-source')
    if (typeof anchorMessageId !== 'string' || !anchorMessageId) throw new Error('fork-invalid-anchor')
    if (typeof newSessionId !== 'string' || !newSessionId) throw new Error('fork-invalid-target')

    let result: ForkSessionResult | null = null
    await this.enqueue(() => {
      const db = this.readDb()
      const source = db.sessions.find((s) => s.id === sourceSessionId)
      if (!source) throw new Error('fork-source-not-found')
      if (db.sessions.some((s) => s.id === newSessionId)) throw new Error('fork-target-exists')
      const rows = (db.messages[sourceSessionId] ?? []) as unknown as MessageRow[]
      const decision = planSessionFork(rows, anchorMessageId, expectedHistoryVersion)
      if (!decision.ok) throw new Error(`fork-${decision.error}`)

      const now = Date.now()
      db.sessions.push({ ...source, id: newSessionId, created_at: now, updated_at: now })
      const copies = forkMessageRows(decision.plan.prefix, newSessionId, makeForkMessageId)
      db.messages[newSessionId] = copies as unknown as Row[]
      this.writeDb(db)
      result = {
        sessionId: newSessionId,
        anchorMessageId,
        messageCount: copies.length,
        snapshotRefs: decision.plan.snapshotRefs,
      }
    })
    if (!result) throw new Error('fork-failed')
    return result
  }
  /** 对话正文搜索（JSON 引擎）：有界扫描 —— 命中数到上限即停，不把整库读进内存反复解析 */
  async searchMessages(query: string, limit = 40): Promise<MessageSearchHit[]> {
    await this.settled()
    const normalized = normalizeQuery(query)
    if (!normalized) return []
    const cap = Math.min(Math.max(Math.trunc(limit) || 40, 1), 200)
    const db = this.readDb()
    const sessions = [...db.sessions].sort((a, b) => asNumber(b.updated_at) - asNumber(a.updated_at))
    const hits: MessageSearchHit[] = []
    for (const session of sessions) {
      if (hits.length >= cap) break
      const sessionId = asString(session.id)
      // 划词侧聊不是主对话：正文搜索不该把它当成可跳转的历史
      if (!sessionId || typeof session.archived_at === 'number' || isSideSessionRow(session)) continue
      for (const row of db.messages[sessionId] ?? []) {
        const match = buildExcerpt(searchableMessageText(row), normalized)
        if (!match) continue
        hits.push({
          sessionId,
          messageId: asString(row.id),
          excerpt: match.excerpt,
          matchIndex: match.matchIndex,
          timestamp: asNumber(row.timestamp),
        })
        if (hits.length >= cap) break
      }
    }
    return hits
  }

}


// ── 工厂：优先 SQLite（含旧 JSON 迁移），任何失败降级到 JSON 引擎 ──

export interface CreateChatStoreOptions {
  userDataDir: string
  /** sql-wasm.wasm 的字节；缺失（打包异常等）直接降级 JSON 引擎 */
  wasmBinary?: Buffer
  onSessionDeleted?: (id: string) => void
}

export async function createChatStore(options: CreateChatStoreOptions): Promise<ChatStore> {
  const sqlitePath = path.join(options.userDataDir, SQLITE_NAME)
  const legacyPath = path.join(options.userDataDir, LEGACY_JSON_NAME)

  try {
    if (!options.wasmBinary || options.wasmBinary.length === 0) {
      throw new Error('sql.js wasm binary missing')
    }
    const SQL = await loadSqlJs(options.wasmBinary)

    // 遗留文件判定（老用户升级安全的关键）：
    // clerkbox.db 若已存在但没有引擎标记（engineVersion），说明它来自旧版本/其他引擎，
    // 其 schema 可能与当前不一致、数据也可能过期 —— 一律改名备份后重建，绝不直接复用。
    // v2.5.1 及更早版本的真正数据源是 clerkbox-db.json，因此「有 JSON 就以 JSON 为准」。
    let hasOurMarker = false
    if (fs.existsSync(sqlitePath)) {
      try {
        const probe = new SQL.Database(fs.readFileSync(sqlitePath))
        const probeResult = probe.exec(`SELECT value FROM kv WHERE key = 'engineVersion'`)
        hasOurMarker = (probeResult[0]?.values.length ?? 0) > 0
        // 有标记的库还要能通过自身 schema 自检，否则同样视为损坏
        if (hasOurMarker) {
          probe.run(SCHEMA_SQL)
          probe.exec('SELECT COUNT(*) FROM sessions')
        }
      } catch {
        hasOurMarker = false
      }
      if (!hasOurMarker) {
        try { fs.renameSync(sqlitePath, `${sqlitePath}.legacy-unmarked-${Date.now()}.bak`) } catch { /* ignore */ }
      }
    }

    let db: SqlJsDatabase
    if (fs.existsSync(sqlitePath) && hasOurMarker) {
      try {
        db = new SQL.Database(fs.readFileSync(sqlitePath))
        db.run(SCHEMA_SQL)
        db.exec('SELECT COUNT(*) FROM sessions')
      } catch {
        // 库文件损坏：备份后重建（数据可从 *.corrupt-*.bak 或旧 JSON 恢复）
        try { fs.copyFileSync(sqlitePath, `${sqlitePath}.corrupt-${Date.now()}.bak`) } catch { /* ignore */ }
        db = new SQL.Database()
        db.run(SCHEMA_SQL)
      }
    } else {
      db = new SQL.Database()
      db.run(SCHEMA_SQL)
    }

    // 降级恢复：JSON 侧带着降级标记时，先把增量并回 SQLite（BE-02）。
    // 必须跑在「空库才导入旧 JSON」之前——降级后的 JSON 已经是合并结果的一部分，
    // 走那条路径只会把它当成历史残留改名归档，分叉就永远留在库里。
    try {
      mergeDegradedJsonIntoSqlite(db, legacyPath)
    } catch (error) {
      console.error('[db] 降级恢复合并失败，保持两侧原样等下次启动重试:', error)
    }

    // 迁移触发条件：库是新建的、或损坏重建后为空的，且旧 JSON 存在
    const empty =
      db.exec('SELECT COUNT(*) FROM sessions')[0]?.values[0]?.[0] === 0 &&
      db.exec('SELECT COUNT(*) FROM messages')[0]?.values[0]?.[0] === 0
    if (empty && fs.existsSync(legacyPath)) {
      const legacy = parseLegacyJson(fs.readFileSync(legacyPath, 'utf-8'))
      db.run('BEGIN')
      try {
        const insertSession = db.prepare(
          'INSERT OR REPLACE INTO sessions (id, title, updated_at, data) VALUES (?, ?, ?, ?)',
        )
        for (const s of legacy.sessions) {
          const sessionId = s.id
          if (typeof sessionId !== 'string' || !sessionId) continue
          insertSession.run([sessionId, asString(s.title), asNumber(s.updated_at), JSON.stringify(s)])
        }
        insertSession.free()
        const insertMessage = db.prepare(
          'INSERT OR REPLACE INTO messages (id, session_id, timestamp, data) VALUES (?, ?, ?, ?)',
        )
        for (const [fallbackSessionId, msgs] of Object.entries(legacy.messages)) {
          for (const m of msgs) {
            const messageId = m.id
            if (typeof messageId !== 'string' || !messageId) continue
            const sid = typeof m.session_id === 'string' && m.session_id ? m.session_id : fallbackSessionId
            const row = { ...m, session_id: sid }
            insertMessage.run([messageId, sid, asNumber(m.timestamp), JSON.stringify(row)])
          }
        }
        insertMessage.free()
        db.run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('revision', ?)`, [String(legacy.revision ?? 0)])
        db.run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('recentsFolders', ?)`, [
          JSON.stringify(legacy.recentsFolders ?? []),
        ])
        // 迁移标记：后续启动据此判断「库是本引擎的」，避免重复导入或被遗留库干扰
        db.run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('migratedFromJsonAt', ?)`, [
          String(Date.now()),
        ])
        db.run('COMMIT')
      } catch (error) {
        db.run('ROLLBACK')
        throw error
      }
      // 迁移成功才改名旧文件（永久保留为 .bak，绝不删除）
      try {
        fs.renameSync(legacyPath, `${legacyPath}.migrated-${Date.now()}.bak`)
      } catch { /* 改名失败不致命：下次启动库非空，不会重复迁移 */ }
      console.log(`[db] migrated legacy JSON store → SQLite (${legacy.sessions.length} sessions)`)
    }

    const revisionRow = db.exec(`SELECT value FROM kv WHERE key = 'revision'`)
    const recentsRow = db.exec(`SELECT value FROM kv WHERE key = 'recentsFolders'`)
    const store = new SqliteChatStore(
      db,
      sqlitePath,
      Number(revisionRow[0]?.values[0]?.[0] ?? 0) || 0,
      parseRecentsValue(recentsRow[0]?.values[0]?.[0]),
      options.onSessionDeleted,
    )
    store.flush() // 迁移/建库后立即落盘，确保崩溃不丢迁移成果
    return store
  } catch (error) {
    // 降级必须非破坏：这里曾经删掉过 clerkbox.db，而那一刻旧 JSON 早已在迁移时改名移走，
    // 结果一次 wasm 读取失败（杀软占用 / asarUnpack 漂移）就把已迁移用户打成「历史全空」，
    // 且第一次写入会重建空 JSON，下次启动按「空库 + 旧 JSON 存在」再迁移，回退分支永久胜出。
    // 现在：库文件原地保留，只还原一份 JSON 副本继续干活。
    console.error('[db] SQLite init/migrate failed, falling back to legacy JSON store (sqlite file kept):', error)
    restoreLegacyJson(legacyPath)
    // 降级标记：这一次降级期间写入的内容，恢复时要并回 SQLite（BE-02）。
    // 不带标记的话，恢复时这份 JSON 只会被当成历史迁移残留，新增消息直接看不见。
    const degradedMeta = makeDegradedMeta(legacyPath, sqlitePath)
    return new JsonChatStore(legacyPath, degradedMeta, options.onSessionDeleted)
  }
}

// ── IPC 注册：handler 名称/参数/返回与旧 JSON 时代完全一致（渲染层零改动）──

export function registerDbIpcHandlers(store: ChatStore): void {
  ipcMain.handle('dbCreateSession', (_e, row: Row) => store.createSession(row))
  ipcMain.handle('dbUpdateSessionTitle', (_e, id: string, title: string, updatedAt: number) =>
    store.updateSessionTitle(id, title, updatedAt),
  )
  ipcMain.handle('dbDeleteSession', (_e, id: string) => store.deleteSession(id))
  // 归档只接受「有限数字」或 null（恢复）；其它输入一律拒绝，避免把脏值写进会话行
  ipcMain.handle('dbSetSessionArchived', (_e, id: unknown, archivedAt: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('Invalid session id')
    if (archivedAt !== null && (typeof archivedAt !== 'number' || !Number.isFinite(archivedAt))) {
      throw new Error('Invalid archivedAt')
    }
    return store.setSessionArchived(id, archivedAt)
  })
  ipcMain.handle('dbGetAllSessions', () => store.getAllSessions())
  ipcMain.handle('dbGetRecents', () => store.getRecents())
  ipcMain.handle('dbGetRevision', () => store.getRevision())
  ipcMain.handle('dbSetRecents', (_e, recents: unknown) => store.setRecents(recents))
  ipcMain.handle('dbAddMessage', (_e, row: Row) => store.addMessage(row))
  ipcMain.handle(
    'dbUpdateMessage',
    (
      _e,
      id: string,
      content: string,
      toolCalls?: string,
      toolResults?: string,
      thinkingContent?: string | null,
      finishReason?: string | null,
    ) => store.updateMessage(id, content, toolCalls, toolResults, thinkingContent, finishReason),
  )
  ipcMain.handle('dbGetMessages', (_e, sessionId: string) => store.getMessages(sessionId))
  // 对话正文搜索：只读，但会扫描全库内容，远程一律 403（见 webui-server.ts 黑名单）
  ipcMain.handle('dbSearchMessages', (_e, query: unknown, limit: unknown) =>
    store.searchMessages(typeof query === 'string' ? query : '', typeof limit === 'number' ? limit : 40),
  )
  ipcMain.handle('dbDeleteMessagesBefore', (_e, sessionId: string, beforeId: string) =>
    store.deleteMessagesBefore(sessionId, beforeId),
  )
  ipcMain.handle('dbClearMessages', (_e, sessionId: string) => store.clearMessages(sessionId))
  ipcMain.handle('dbCompactMessages', (_e, sessionId: string, rows: Row[]) =>
    store.compactMessages(sessionId, rows),
  )
  // ── 消息撤回 / 改动回滚 ──
  // 两条都是「改写既有对话历史」的原语，只在本地窗口与宿主内部使用；
  // 远程 /api/invoke 一律 403（见 webui-server.ts 的 REMOTE_INVOKE_BLOCKLIST）。
  ipcMain.handle('dbDeleteMessagesFrom', (_e, sessionId: string, fromId: string) =>
    store.deleteMessagesFrom(sessionId, fromId),
  )
  ipcMain.handle('dbPatchMessage', (_e, id: string, patch: Row) => store.patchMessage(id, patch))
}

