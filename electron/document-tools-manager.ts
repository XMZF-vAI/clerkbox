/**
 * 文档工具管理器：检测系统已装工具、用户主动下载/更新官方固定版本、校验后暂存解包、
 * 原子切换生效版本、保留旧版本以便回滚。
 *
 * 三条硬规矩：
 *  1. 只有用户点「下载 / 更新 / 回滚」才会碰网络与磁盘写入，启动与列表查询永不下载；
 *  2. 校验（sha256 + 声明过的签名）不过就丢弃，暂存目录里的东西永远不会变成生效版本；
 *  3. 生效版本只是一个指针（state.json，临时文件 + rename 原子替换），
 *     中途崩溃时上一个生效版本原封不动。
 *
 * 目录（catalog）是数据，见 document-tools-catalog.ts；本文件不含任何硬编码版本号或下载地址。
 */
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { assertTreeInside, unpackArchive } from './document-tools-archive'
import { DOCUMENT_TOOLS_CATALOG } from './document-tools-catalog'
import { DocumentToolError, toDocumentToolError } from './document-tools-errors'
import { findBuild, isSupportedPlatform, normalizeArchivePath, parseCatalog } from './document-tools-manifest'
import type {
  DocumentToolActionResult,
  DocumentToolBuild,
  DocumentToolCatalog,
  DocumentToolCatalogEntry,
  DocumentToolInfo,
  DocumentToolStatus,
} from '../src/types/document-tools'

export const DOCUMENT_TOOLS_MANIFEST_ENV = 'CLERKBOX_DOCUMENT_TOOLS_MANIFEST'
export const DOCUMENT_TOOLS_ROOT_ENV = 'CLERKBOX_DOCUMENT_TOOLS_ROOT'

const STATE_SCHEMA = 1
const MAX_REDIRECTS = 5
const VERSION_PROBE_TIMEOUT_MS = 8_000
const DEFAULT_DETECTION_TTL_MS = 60_000

interface InstalledVersionRecord {
  installedAt: number
  sha256: string
}

interface ToolState {
  activeVersion: string | null
  disabled: boolean
  versions: Record<string, InstalledVersionRecord>
}

interface ManagerState {
  schema: number
  tools: Record<string, ToolState>
}

export interface DocumentToolsManagerOptions {
  /** 存放 state.json / versions/ / staging/ 的根目录（主进程传 userData 下的子目录） */
  rootDir: string
  catalog?: DocumentToolCatalog
  platform?: { os: string; arch: string }
  env?: NodeJS.ProcessEnv
  /** 下载实现；测试注入本地假归档，生产用 https 直连（跟随重定向，带体积上限） */
  download?: (url: string, maxBytes: number) => Promise<Buffer>
  /** 取版本号；测试注入纯函数，生产用 spawnSync 跑 `--version` 之类 */
  probeVersion?: (execPath: string, args: string[]) => string | null
  now?: () => number
  /** 系统工具探测缓存时长；测试传 0 强制每次重探 */
  systemDetectionTtlMs?: number
  /** 是否把清单路径写进主进程 process.env（子进程继承，前后台命令因此一致） */
  publishProcessEnv?: boolean
  /** 故障注入点：指针切换前调用，抛错用于模拟「切换中途崩溃」 */
  onBeforeActivate?: (toolId: string, version: string) => void
}

export interface ResolvedDocumentTool {
  origin: 'managed' | 'system' | 'disabled' | 'missing'
  path: string | null
  version: string | null
}

function emptyToolState(): ToolState {
  return { activeVersion: null, disabled: false, versions: {} }
}

function defaultProbeVersion(execPath: string, args: string[]): string | null {
  try {
    const result = spawnSync(execPath, args, { encoding: 'utf8', timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    const line = output.split(/\r?\n/).find((candidate) => candidate.trim().length > 0)
    return line ? line.trim().slice(0, 160) : null
  } catch {
    return null
  }
}

function defaultDownload(url: string, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const requestOnce = (target: string, redirectsLeft: number): void => {
      const client = target.startsWith('http://') ? http : https
      const request = client.get(target, { headers: { 'user-agent': 'ClerkBox document tools' } }, (response) => {
        const status = response.statusCode ?? 0
        const location = response.headers.location
        if (status >= 300 && status < 400 && location && redirectsLeft > 0) {
          response.resume()
          requestOnce(new URL(location, target).toString(), redirectsLeft - 1)
          return
        }
        if (status !== 200) {
          response.resume()
          reject(new DocumentToolError('network-error', `Download failed with HTTP ${status}`))
          return
        }
        const chunks: Buffer[] = []
        let received = 0
        response.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received > maxBytes) {
            response.destroy()
            reject(new DocumentToolError('size-limit-exceeded', `Download exceeds the ${maxBytes} byte limit`))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => resolve(Buffer.concat(chunks)))
        response.on('error', reject)
      })
      request.setTimeout(60_000, () => request.destroy(new Error('Download timed out')))
      request.on('error', reject)
    }
    requestOnce(url, MAX_REDIRECTS)
  })
}

function execNames(command: string, platform: string): string[] {
  if (platform !== 'win32') return [command]
  return [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`]
}

function expandHome(candidate: string, home: string): string {
  return candidate.startsWith('~') ? path.join(home, candidate.slice(1).replace(/^[/\\]/, '')) : candidate
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

export class DocumentToolsManager {
  readonly rootDir: string
  readonly manifestPath: string

  private readonly catalog: DocumentToolCatalog
  private readonly platform: { os: string; arch: string }
  private readonly env: NodeJS.ProcessEnv
  private readonly downloadFile: (url: string, maxBytes: number) => Promise<Buffer>
  private readonly probeVersion: (execPath: string, args: string[]) => string | null
  private readonly now: () => number
  private readonly detectionTtlMs: number
  private readonly publishEnv: boolean
  private readonly onBeforeActivate?: (toolId: string, version: string) => void
  private readonly detectionCache = new Map<string, { at: number; path: string | null; version: string | null }>()

  constructor(options: DocumentToolsManagerOptions) {
    this.catalog = parseCatalog(options.catalog ?? DOCUMENT_TOOLS_CATALOG)
    this.platform = options.platform ?? { os: process.platform, arch: process.arch }
    this.env = options.env ?? process.env
    this.downloadFile = options.download ?? defaultDownload
    this.probeVersion = options.probeVersion ?? defaultProbeVersion
    this.now = options.now ?? (() => Date.now())
    this.detectionTtlMs = options.systemDetectionTtlMs ?? DEFAULT_DETECTION_TTL_MS
    this.publishEnv = options.publishProcessEnv ?? false
    this.onBeforeActivate = options.onBeforeActivate
    this.rootDir = path.resolve(options.rootDir)
    this.manifestPath = path.join(this.rootDir, 'document-tools-manifest.json')

    fs.mkdirSync(this.versionsDir, { recursive: true })
    fs.mkdirSync(this.stagingDir, { recursive: true })
    this.writeManifest()
    if (this.publishEnv) this.publishProcessEnv()
  }

  private get statePath(): string {
    return path.join(this.rootDir, 'state.json')
  }

  private get versionsDir(): string {
    return path.join(this.rootDir, 'versions')
  }

  private get stagingDir(): string {
    return path.join(this.rootDir, 'staging')
  }

  private entry(toolId: string): DocumentToolCatalogEntry | null {
    return this.catalog.tools.find((tool) => tool.id === toolId) ?? null
  }

  private requireEntry(toolId: string): DocumentToolCatalogEntry {
    const entry = this.entry(toolId)
    if (!entry) throw new DocumentToolError('unknown-tool', `Unknown document tool: ${toolId}`)
    return entry
  }

  private assertSafeSegment(value: string, label: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value)) {
      throw new DocumentToolError('unknown-tool', `Unsafe ${label}: ${value}`)
    }
  }

  private installDir(toolId: string, version: string): string {
    this.assertSafeSegment(toolId, 'tool id')
    this.assertSafeSegment(version, 'version')
    return path.join(this.versionsDir, toolId, version)
  }

  private readState(): ManagerState {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.statePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const raw = parsed as { schema?: unknown; tools?: unknown }
        if (raw.schema === STATE_SCHEMA && raw.tools && typeof raw.tools === 'object' && !Array.isArray(raw.tools)) {
          const tools: Record<string, ToolState> = {}
          for (const [toolId, value] of Object.entries(raw.tools as Record<string, unknown>)) {
            if (!value || typeof value !== 'object') continue
            const candidate = value as Partial<ToolState>
            const versions: Record<string, InstalledVersionRecord> = {}
            if (candidate.versions && typeof candidate.versions === 'object') {
              for (const [version, record] of Object.entries(candidate.versions as Record<string, unknown>)) {
                if (!record || typeof record !== 'object') continue
                const installedAt = (record as { installedAt?: unknown }).installedAt
                const sha256 = (record as { sha256?: unknown }).sha256
                versions[version] = {
                  installedAt: typeof installedAt === 'number' ? installedAt : 0,
                  sha256: typeof sha256 === 'string' ? sha256 : '',
                }
              }
            }
            tools[toolId] = {
              activeVersion: typeof candidate.activeVersion === 'string' ? candidate.activeVersion : null,
              disabled: candidate.disabled === true,
              versions,
            }
          }
          return { schema: STATE_SCHEMA, tools }
        }
      }
    } catch {
      // 状态文件缺失或损坏：按「什么都没装」处理，生效指针不会指向半成品
    }
    return { schema: STATE_SCHEMA, tools: {} }
  }

  /** 指针与状态的唯一写入路径：临时文件 + rename，rename 之前崩溃等于什么都没发生 */
  private writeState(state: ManagerState): void {
    const temporary = `${this.statePath}.tmp-${crypto.randomBytes(6).toString('hex')}`
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      fs.renameSync(temporary, this.statePath)
    } catch (error) {
      try { fs.unlinkSync(temporary) } catch { /* 临时文件已不存在 */ }
      throw toDocumentToolError(error)
    }
  }

  private toolState(state: ManagerState, toolId: string): ToolState {
    return state.tools[toolId] ?? emptyToolState()
  }

  /** 已安装且通过复核的版本（按安装时间倒序） */
  private installedVersions(entry: DocumentToolCatalogEntry, toolState: ToolState): string[] {
    return Object.keys(toolState.versions)
      .filter((version) => this.validateInstall(entry, version) !== null)
      .sort((a, b) => (toolState.versions[b]?.installedAt ?? 0) - (toolState.versions[a]?.installedAt ?? 0))
  }

  /** 复核一个已安装版本：目录与入口都必须真实存在，且 realpath 落在该版本目录内 */
  private validateInstall(entry: DocumentToolCatalogEntry, version: string): string | null {
    try {
      const dir = this.installDir(entry.id, version)
      if (!fs.statSync(dir).isDirectory()) return null
      const relative = normalizeArchivePath(this.entryPathFor(entry, version))
      if (relative === null) return null
      const realDir = fs.realpathSync(dir)
      const target = path.join(realDir, ...relative.split('/'))
      if (!fs.statSync(target).isFile()) return null
      const realTarget = fs.realpathSync(target)
      if (realTarget !== realDir && !realTarget.startsWith(realDir + path.sep)) return null
      return realTarget
    } catch {
      return null
    }
  }

  private entryPathFor(entry: DocumentToolCatalogEntry, version: string): string {
    const build = findBuild(entry, this.platform.os, this.platform.arch, version)
      ?? entry.builds.find((candidate) => candidate.version === version)
    return build?.entry ?? ''
  }

  private detectSystem(entry: DocumentToolCatalogEntry): { path: string | null; version: string | null } {
    const cached = this.detectionCache.get(entry.id)
    if (cached && this.now() - cached.at < this.detectionTtlMs) {
      return { path: cached.path, version: cached.version }
    }
    const home = this.env.HOME || this.env.USERPROFILE || os.homedir()
    const pathValue = this.env.PATH ?? this.env.Path ?? ''
    const directories = pathValue.split(path.delimiter).filter((directory) => directory.length > 0)
    const candidates: string[] = []
    for (const command of entry.system.commands) {
      for (const directory of directories) {
        for (const name of execNames(command, this.platform.os)) {
          const candidate = path.join(directory, name)
          if (isFile(candidate)) candidates.push(candidate)
        }
      }
    }
    for (const known of entry.system.knownPaths ?? []) {
      const candidate = expandHome(known, home)
      if (isFile(candidate)) candidates.push(candidate)
    }
    const found = candidates[0] ?? null
    const version = found ? this.probeVersion(found, entry.system.versionArgs) : null
    this.detectionCache.set(entry.id, { at: this.now(), path: found, version })
    return { path: found, version }
  }

  private describe(entry: DocumentToolCatalogEntry, state: ManagerState): DocumentToolInfo {
    const toolState = this.toolState(state, entry.id)
    const installed = this.installedVersions(entry, toolState)
    const activeVersion = toolState.activeVersion && installed.includes(toolState.activeVersion) ? toolState.activeVersion : null
    const managedPath = activeVersion && !toolState.disabled ? this.validateInstall(entry, activeVersion) : null
    const system = this.detectSystem(entry)
    const build = findBuild(entry, this.platform.os, this.platform.arch)
    const previousVersion = installed.find((version) => version !== activeVersion) ?? null

    let status: DocumentToolStatus
    if (toolState.disabled) status = 'disabled'
    else if (activeVersion) status = 'managed'
    else if (system.path) status = 'system'
    else if (build) status = 'missing'
    else status = 'unsupported'

    return {
      id: entry.id,
      name: entry.name,
      summary: entry.summary,
      license: entry.license,
      homepage: entry.homepage ?? null,
      platform: { os: this.platform.os, arch: this.platform.arch },
      status,
      disabled: toolState.disabled,
      version: activeVersion ?? system.version,
      managedVersion: activeVersion,
      managedPath,
      systemPath: system.path,
      systemVersion: system.version,
      installedVersions: installed,
      previousVersion,
      availableBuild: build
        ? {
            version: build.version,
            sourceUrl: build.sourceUrl,
            archive: build.archive,
            entry: build.entry,
            sha256: build.sha256,
            signature: build.signature,
            license: build.license,
            maxDownloadBytes: build.maxDownloadBytes,
            maxFileBytes: build.maxFileBytes,
            maxTotalBytes: build.maxTotalBytes,
          }
        : null,
      updateAvailable: Boolean(build && activeVersion && build.version !== activeVersion),
      canDownload: Boolean(build && !toolState.disabled && build.version !== activeVersion),
      canRollback: Boolean(previousVersion && !toolState.disabled),
    }
  }

  listTools(): DocumentToolInfo[] {
    const state = this.readState()
    return this.catalog.tools.map((entry) => this.describe(entry, state))
  }

  getTool(toolId: string): DocumentToolInfo {
    const state = this.readState()
    return this.describe(this.requireEntry(toolId), state)
  }

  /** 解析结果：禁用一律不给路径（禁用必须在解析路径上生效，而不是只在界面上变灰） */
  resolve(toolId: string): ResolvedDocumentTool {
    const entry = this.requireEntry(toolId)
    const state = this.readState()
    const toolState = this.toolState(state, entry.id)
    if (toolState.disabled) return { origin: 'disabled', path: null, version: null }
    const activeVersion = toolState.activeVersion
    if (activeVersion) {
      const managed = this.validateInstall(entry, activeVersion)
      if (managed) return { origin: 'managed', path: managed, version: activeVersion }
    }
    const system = this.detectSystem(entry)
    if (system.path) return { origin: 'system', path: system.path, version: system.version }
    return { origin: 'missing', path: null, version: null }
  }

  /** 官方管理版本的稳定绝对路径；未生效 / 被禁用时为 null（系统工具照常走 PATH） */
  resolveManagedPath(toolId: string): string | null {
    const resolved = this.resolve(toolId)
    return resolved.origin === 'managed' ? resolved.path : null
  }

  /** 传给子进程的环境变量：前台 executeCommand 与后台命令任务都从主进程 process.env 继承同一份 */
  documentToolsEnv(): Record<string, string> {
    return {
      [DOCUMENT_TOOLS_MANIFEST_ENV]: this.manifestPath,
      [DOCUMENT_TOOLS_ROOT_ENV]: this.rootDir,
    }
  }

  publishProcessEnv(): void {
    for (const [key, value] of Object.entries(this.documentToolsEnv())) {
      if (value) process.env[key] = value
    }
  }

  /** 清单文件：技能脚本据此决定「用官方管理版本 / 用系统工具 / 拒绝使用被禁用的工具」 */
  private writeManifest(): void {
    const tools: Record<string, unknown> = {}
    for (const info of this.listTools()) {
      tools[info.id] = {
        id: info.id,
        disabled: info.disabled,
        status: info.status,
        managedPath: info.managedPath,
        managedVersion: info.managedVersion,
        systemPath: info.systemPath,
        systemVersion: info.systemVersion,
      }
    }
    const payload = {
      schema: 1,
      generatedAt: this.now(),
      platform: { os: this.platform.os, arch: this.platform.arch },
      tools,
    }
    const temporary = `${this.manifestPath}.tmp-${crypto.randomBytes(6).toString('hex')}`
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      fs.renameSync(temporary, this.manifestPath)
    } catch (error) {
      try { fs.unlinkSync(temporary) } catch { /* 临时文件已不存在 */ }
      throw toDocumentToolError(error)
    }
  }

  private refresh(): void {
    this.detectionCache.clear()
    this.writeManifest()
    if (this.publishEnv) this.publishProcessEnv()
  }

  private failure(error: unknown, toolId: string): DocumentToolActionResult {
    const documentError = toDocumentToolError(error)
    let tool: DocumentToolInfo | undefined
    try {
      tool = this.getTool(toolId)
    } catch {
      tool = undefined
    }
    return { ok: false, code: documentError.code, message: documentError.message, ...(tool ? { tool } : {}) }
  }

  private success(toolId: string): DocumentToolActionResult {
    return { ok: true, tool: this.getTool(toolId) }
  }

  private verifySignature(build: DocumentToolBuild, buffer: Buffer): void {
    if (build.signature.scheme === 'none') return
    const key = this.catalog.signatureKeys?.[build.signature.publicKeyId ?? '']
    if (!key) throw new DocumentToolError('signature-invalid', 'Signature key is missing from the catalog')
    let publicKey: crypto.KeyObject
    try {
      publicKey = crypto.createPublicKey(key.publicKeyPem)
    } catch {
      throw new DocumentToolError('signature-invalid', 'Signature key in the catalog is not readable')
    }
    const signature = Buffer.from(build.signature.signatureBase64 ?? '', 'base64')
    if (signature.length === 0) throw new DocumentToolError('signature-invalid', 'Signature is empty')
    const ok = crypto.verify(null, buffer, publicKey, signature)
    if (!ok) throw new DocumentToolError('signature-invalid', 'Archive signature verification failed')
  }

  /**
   * 用户主动下载 / 更新到本平台的最新官方构建。
   * 顺序：取构建 → 下载 → 校验和 + 签名 → 暂存解包 → 复核 → 移入版本目录 → 切换指针。
   * 任一步失败都丢弃暂存目录，生效版本保持原样。
   */
  async download(toolId: string): Promise<DocumentToolActionResult> {
    try {
      const entry = this.requireEntry(toolId)
      if (!isSupportedPlatform(this.platform.os, this.platform.arch)) {
        throw new DocumentToolError('unsupported-platform', `No supported build for ${this.platform.os}/${this.platform.arch}`)
      }
      const build = findBuild(entry, this.platform.os, this.platform.arch)
      if (!build) {
        throw new DocumentToolError('unsupported-platform', `No official build of ${entry.name} for ${this.platform.os}/${this.platform.arch}`)
      }
      const state = this.readState()
      const toolState = this.toolState(state, entry.id)
      if (toolState.disabled) throw new DocumentToolError('tool-disabled', `${entry.name} is disabled`)

      const target = this.installDir(entry.id, build.version)
      if (this.validateInstall(entry, build.version) === null) {
        const staging = fs.mkdtempSync(path.join(this.stagingDir, 'download-'))
        try {
          const buffer = await this.downloadFile(build.sourceUrl, build.maxDownloadBytes)
          if (buffer.byteLength > build.maxDownloadBytes) {
            throw new DocumentToolError('size-limit-exceeded', `Download of ${entry.name} ${build.version} is larger than ${build.maxDownloadBytes} bytes`)
          }
          const digest = crypto.createHash('sha256').update(buffer).digest('hex')
          if (digest.toLowerCase() !== build.sha256.toLowerCase()) {
            throw new DocumentToolError('checksum-mismatch', `Checksum mismatch for ${entry.name} ${build.version} (expected ${build.sha256}, got ${digest})`)
          }
          this.verifySignature(build, buffer)

          const unpacked = path.join(staging, 'unpacked')
          fs.mkdirSync(unpacked, { recursive: true })
          const limits = { maxFileBytes: build.maxFileBytes, maxTotalBytes: build.maxTotalBytes }
          unpackArchive(build.archive, buffer, unpacked, limits)
          assertTreeInside(unpacked, limits)

          const entryRelative = normalizeArchivePath(build.entry)
          if (entryRelative === null) throw new DocumentToolError('unsafe-archive', `Entry path ${build.entry} is not safe`)
          const stagedEntry = path.join(unpacked, ...entryRelative.split('/'))
          if (!isFile(stagedEntry)) throw new DocumentToolError('unsafe-archive', `Archive does not contain the declared entry ${build.entry}`)
          if (process.platform !== 'win32') fs.chmodSync(stagedEntry, 0o755)

          fs.mkdirSync(path.dirname(target), { recursive: true })
          // 目标已存在说明上次切换中途崩了：它不是生效版本（否则上面就短路了），可以安全替换
          fs.rmSync(target, { recursive: true, force: true })
          fs.renameSync(unpacked, target)

          const next = this.readState()
          const nextToolState = this.toolState(next, entry.id)
          nextToolState.versions[build.version] = { installedAt: this.now(), sha256: build.sha256 }
          next.tools[entry.id] = nextToolState
          // 先落「已安装」记录（指针不动）：此后任何时刻崩溃，上一个生效版本都还在
          this.writeState(next)
          this.onBeforeActivate?.(entry.id, build.version)
          nextToolState.activeVersion = build.version
          this.writeState(next)
        } finally {
          try { fs.rmSync(staging, { recursive: true, force: true }) } catch { /* 暂存目录已清理 */ }
        }
      } else {
        // 版本目录已就位（例如上次切换指针前崩溃）：不重新下载，直接切指针
        const next = this.readState()
        const nextToolState = this.toolState(next, entry.id)
        nextToolState.versions[build.version] = nextToolState.versions[build.version] ?? { installedAt: this.now(), sha256: build.sha256 }
        next.tools[entry.id] = nextToolState
        this.writeState(next)
        this.onBeforeActivate?.(entry.id, build.version)
        nextToolState.activeVersion = build.version
        this.writeState(next)
      }

      this.refresh()
      return this.success(toolId)
    } catch (error) {
      return this.failure(error, toolId)
    }
  }

  /** 切到某个已安装版本：只翻指针（外加一次复核），不下载 */
  activate(toolId: string, version: string): DocumentToolActionResult {
    try {
      const entry = this.requireEntry(toolId)
      const state = this.readState()
      const toolState = this.toolState(state, entry.id)
      if (toolState.disabled) throw new DocumentToolError('tool-disabled', `${entry.name} is disabled`)
      if (this.validateInstall(entry, version) === null) {
        throw new DocumentToolError('not-installed', `${entry.name} ${version} is not installed`)
      }
      state.tools[entry.id] = toolState
      this.onBeforeActivate?.(entry.id, version)
      toolState.activeVersion = version
      this.writeState(state)
      this.refresh()
      return this.success(toolId)
    } catch (error) {
      return this.failure(error, toolId)
    }
  }

  /** 回滚到上一个已安装版本：指针切换 + 复核，不重新下载 */
  rollback(toolId: string): DocumentToolActionResult {
    try {
      const entry = this.requireEntry(toolId)
      const state = this.readState()
      const toolState = this.toolState(state, entry.id)
      if (toolState.disabled) throw new DocumentToolError('tool-disabled', `${entry.name} is disabled`)
      const installed = this.installedVersions(entry, toolState)
      const previous = installed.find((version) => version !== toolState.activeVersion)
      if (!previous) throw new DocumentToolError('not-installed', `No previous version of ${entry.name} to roll back to`)
      if (this.validateInstall(entry, previous) === null) {
        throw new DocumentToolError('not-installed', `Previous version ${previous} of ${entry.name} is no longer usable`)
      }
      state.tools[entry.id] = toolState
      this.onBeforeActivate?.(entry.id, previous)
      toolState.activeVersion = previous
      this.writeState(state)
      this.refresh()
      return this.success(toolId)
    } catch (error) {
      return this.failure(error, toolId)
    }
  }

  setDisabled(toolId: string, disabled: boolean): DocumentToolActionResult {
    try {
      const entry = this.requireEntry(toolId)
      const state = this.readState()
      const toolState = this.toolState(state, entry.id)
      toolState.disabled = disabled
      state.tools[entry.id] = toolState
      this.writeState(state)
      this.refresh()
      return this.success(toolId)
    } catch (error) {
      return this.failure(error, toolId)
    }
  }
}
