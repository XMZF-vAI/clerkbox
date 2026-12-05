/**
 * 文档工具管理器：目录校验、下载校验、暂存解包边界、原子切换、回滚、禁用与解析。
 *
 * 全部用临时目录 + 本地假归档，绝不联网；下载实现与版本探测都注入，
 * 因此这些用例在断网机器上也是确定性的。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import { crc32 } from '../electron/document-tools-archive'
import { DocumentToolError, toDocumentToolError } from '../electron/document-tools-errors'
import { parseCatalog, validateCatalog, findBuild } from '../electron/document-tools-manifest'
import { DocumentToolsManager } from '../electron/document-tools-manager'
import type { DocumentToolBuild, DocumentToolCatalog } from '../src/types/document-tools'

const PLATFORM = { os: 'linux', arch: 'x64' }

// ── 假归档构造器 ─────────────────────────────────────────────────────────────

interface ZipEntry {
  name: string
  data: Buffer
  /** unix 模式；0o120777 即符号链接 */
  mode?: number
}

function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc32(entry.data), 14)
    local.writeUInt32LE(entry.data.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(nameBuffer.length, 26)
    local.writeUInt16LE(0, 28)
    const localRecord = Buffer.concat([local, nameBuffer, entry.data])
    locals.push(localRecord)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x031e, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc32(entry.data), 16)
    central.writeUInt32LE(entry.data.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(nameBuffer.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(((entry.mode ?? 0o755) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([central, nameBuffer]))

    offset += localRecord.length
  }
  const centralBuffer = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuffer, eocd])
}

interface TarEntry {
  name: string
  data: Buffer
  typeflag?: string
  mode?: number
}

function tarHeader(name: string, size: number, typeflag: string, mode: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\u0000`, 100, 'ascii')
  header.write('0000000\u0000', 108, 'ascii')
  header.write('0000000\u0000', 116, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\u0000`, 124, 'ascii')
  header.write('00000000000\u0000', 136, 'ascii')
  header.write('        ', 148, 'ascii')
  header.write(typeflag, 156, 'ascii')
  header.write('ustar\u0000', 257, 'ascii')
  header.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148, 'ascii')
  return header
}

function makeTarGz(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    blocks.push(tarHeader(entry.name, entry.data.length, entry.typeflag ?? '0', entry.mode ?? 0o755))
    blocks.push(entry.data)
    const padding = (512 - (entry.data.length % 512)) % 512
    if (padding > 0) blocks.push(Buffer.alloc(padding))
  }
  blocks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(blocks))
}

const sha256 = (buffer: Buffer): string => crypto.createHash('sha256').update(buffer).digest('hex')

// ── 目录夹具 ─────────────────────────────────────────────────────────────────

const PAYLOAD = Buffer.from('#!/bin/sh\necho alpha\n', 'utf8')

function tarBuild(version: string, overrides: Partial<DocumentToolBuild> = {}, archive?: Buffer): { build: DocumentToolBuild; archive: Buffer } {
  const buffer = archive ?? makeTarGz([{ name: `alpha-${version}/bin/alpha`, data: PAYLOAD }])
  return {
    archive: buffer,
    build: {
      version,
      os: 'linux',
      arch: 'x64',
      sourceUrl: `https://example.invalid/alpha-${version}.tar.gz`,
      archive: 'tar.gz',
      entry: `alpha-${version}/bin/alpha`,
      sha256: sha256(buffer),
      signature: { scheme: 'none' },
      license: 'MIT',
      maxDownloadBytes: 1_000_000,
      maxFileBytes: 4_096,
      maxTotalBytes: 16_384,
      ...overrides,
    },
  }
}

function catalogWith(builds: DocumentToolBuild[]): DocumentToolCatalog {
  return {
    schemaVersion: 1,
    catalogVersion: 'test',
    signatureKeys: {},
    tools: [
      {
        id: 'alpha',
        name: 'Alpha',
        summary: 'Test tool',
        license: 'MIT',
        system: { commands: ['alpha'], versionArgs: ['--version'] },
        builds,
      },
      {
        id: 'beta',
        name: 'Beta',
        summary: 'Tool without any official build',
        license: 'Apache-2.0',
        system: { commands: ['beta'], versionArgs: ['--version'] },
        builds: [],
      },
    ],
  }
}

// ── 生命周期 ─────────────────────────────────────────────────────────────────

let root: string
let downloads: string[]

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clerkbox-doc-tools-'))
  downloads = []
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

let clock = 1_000

function makeManager(options: Partial<ConstructorParameters<typeof DocumentToolsManager>[0]> = {}): DocumentToolsManager {
  return new DocumentToolsManager({
    rootDir: path.join(root, 'store'),
    catalog: catalogWith([]),
    platform: PLATFORM,
    env: { PATH: '' },
    systemDetectionTtlMs: 0,
    now: () => (clock += 1_000),
    probeVersion: () => 'alpha 9.9.9 (system)',
    download: async (url) => {
      downloads.push(url)
      throw new Error(`unexpected download: ${url}`)
    },
    ...options,
  })
}

// ── 目录校验 ─────────────────────────────────────────────────────────────────

describe('文档工具目录校验', () => {
  it('缺校验和 / 许可 / 来源的构建一律拒绝', () => {
    const { build } = tarBuild('1.0.0')
    for (const missing of ['sha256', 'license', 'sourceUrl'] as const) {
      const broken = { ...build } as unknown as Record<string, unknown>
      delete broken[missing]
      const result = validateCatalog(catalogWith([broken as unknown as DocumentToolBuild]))
      expect(result.ok, missing).toBe(false)
      expect(result.errors.join(' ')).toContain(missing)
    }
    expect(validateCatalog(catalogWith([build])).ok).toBe(true)
  })

  it('校验和必须是 64 位十六进制，来源必须是 https', () => {
    const { build } = tarBuild('1.0.0')
    expect(validateCatalog(catalogWith([{ ...build, sha256: 'deadbeef' }])).ok).toBe(false)
    expect(validateCatalog(catalogWith([{ ...build, sourceUrl: 'http://example.invalid/a.tgz' }])).ok).toBe(false)
  })

  it('未知 os / arch 拒绝（不静默忽略）', () => {
    const { build } = tarBuild('1.0.0')
    const badOs = validateCatalog(catalogWith([{ ...build, os: 'sunos' as never }]))
    expect(badOs.ok).toBe(false)
    expect(badOs.errors.join(' ')).toContain('unsupported os')
    const badArch = validateCatalog(catalogWith([{ ...build, arch: 'mips' as never }]))
    expect(badArch.ok).toBe(false)
    expect(badArch.errors.join(' ')).toContain('unsupported arch')
  })

  it('归档入口必须是安全的相对路径，ed25519 签名必须能在目录里找到公钥', () => {
    const { build } = tarBuild('1.0.0')
    expect(validateCatalog(catalogWith([{ ...build, entry: '../outside' }])).ok).toBe(false)
    expect(validateCatalog(catalogWith([{ ...build, entry: '/etc/passwd' }])).ok).toBe(false)
    const signed = validateCatalog(catalogWith([{ ...build, signature: { scheme: 'ed25519', publicKeyId: 'missing', signatureBase64: 'AA==' } }]))
    expect(signed.ok).toBe(false)
    expect(signed.errors.join(' ')).toContain('signatureKeys')
  })

  it('parseCatalog 对非法目录抛错，findBuild 按平台取最高版本', () => {
    expect(() => parseCatalog({ schemaVersion: 99 })).toThrow(/Invalid document tools catalog/)
    const { build: v1 } = tarBuild('1.0.0')
    const { build: v2 } = tarBuild('2.0.0')
    const catalog = catalogWith([v1, v2])
    expect(findBuild(catalog.tools[0]!, 'linux', 'x64')?.version).toBe('2.0.0')
    expect(findBuild(catalog.tools[0]!, 'linux', 'arm64')).toBeNull()
  })
})

// ── 下载校验 ─────────────────────────────────────────────────────────────────

describe('下载校验', () => {
  it('校验和不一致：拒绝，且什么都没装', async () => {
    const { archive, build } = tarBuild('1.0.0')
    const manager = makeManager({
      catalog: catalogWith([{ ...build, sha256: 'a'.repeat(64) }]),
      download: async () => archive,
    })
    const result = await manager.download('alpha')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('checksum-mismatch')
    expect(fs.existsSync(path.join(root, 'store', 'versions', 'alpha'))).toBe(false)
    expect(manager.getTool('alpha').managedVersion).toBeNull()
    expect(manager.resolve('alpha').origin).toBe('missing')
  })

  it('签名声明存在时必须验签通过', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
    const { archive, build } = tarBuild('1.0.0')
    const signature = crypto.sign(null, archive, privateKey).toString('base64')
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const catalog = catalogWith([{ ...build, signature: { scheme: 'ed25519', publicKeyId: 'test-key', signatureBase64: signature } }])
    catalog.signatureKeys = { 'test-key': { algorithm: 'ed25519', publicKeyPem } }

    const good = makeManager({ catalog, download: async () => archive })
    const okResult = await good.download('alpha')
    expect(okResult.ok).toBe(true)

    const badCatalog = catalogWith([{ ...build, signature: { scheme: 'ed25519', publicKeyId: 'test-key', signatureBase64: Buffer.from('tampered').toString('base64') } }])
    badCatalog.signatureKeys = { 'test-key': { algorithm: 'ed25519', publicKeyPem } }
    const bad = makeManager({ rootDir: path.join(root, 'store-2'), catalog: badCatalog, download: async () => archive })
    const badResult = await bad.download('alpha')
    expect(badResult.ok).toBe(false)
    if (!badResult.ok) expect(badResult.code).toBe('signature-invalid')
    expect(fs.existsSync(path.join(root, 'store-2', 'versions', 'alpha'))).toBe(false)
  })

  it('校验通过后才会解包并切换生效版本', async () => {
    const { archive, build } = tarBuild('1.0.0')
    const manager = makeManager({ catalog: catalogWith([build]), download: async () => archive })
    const result = await manager.download('alpha')
    expect(result.ok).toBe(true)
    const resolved = manager.resolve('alpha')
    expect(resolved.origin).toBe('managed')
    expect(resolved.version).toBe('1.0.0')
    expect(resolved.path).toBeTruthy()
    expect(fs.readFileSync(resolved.path!, 'utf8')).toContain('echo alpha')
    expect(manager.getTool('alpha').status).toBe('managed')
  })

  it('列表与构造都不会触发下载', async () => {
    const { build } = tarBuild('1.0.0')
    const manager = makeManager({ catalog: catalogWith([build]) })
    manager.listTools()
    manager.getTool('alpha')
    manager.resolve('alpha')
    expect(downloads).toEqual([])
  })
})

// ── 归档安全边界 ─────────────────────────────────────────────────────────────

describe('暂存解包的安全边界', () => {
  it('归档内的 ../ 越界路径被拒绝，且不会写到暂存目录之外', async () => {
    const archive = makeTarGz([
      { name: 'alpha-1.0.0/bin/alpha', data: PAYLOAD },
      { name: '../escaped.txt', data: Buffer.from('owned', 'utf8') },
    ])
    const { build } = tarBuild('1.0.0', {}, archive)
    const manager = makeManager({ catalog: catalogWith([build]), download: async () => archive })
    const result = await manager.download('alpha')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('unsafe-archive')
    expect(fs.existsSync(path.join(root, 'store', 'escaped.txt'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'store', 'versions', 'alpha'))).toBe(false)
  })

  it('tar 里的符号链接条目被拒绝（zip 同理）', async () => {
    const tarArchive = makeTarGz([
      { name: 'alpha-1.0.0/bin/alpha', data: PAYLOAD },
      { name: 'alpha-1.0.0/link', data: Buffer.from('/etc/passwd', 'utf8'), typeflag: '2' },
    ])
    const tar = tarBuild('1.0.0', {}, tarArchive)
    const tarManager = makeManager({ catalog: catalogWith([tar.build]), download: async () => tarArchive })
    const tarResult = await tarManager.download('alpha')
    expect(tarResult.ok).toBe(false)
    if (!tarResult.ok) expect(tarResult.code).toBe('unsafe-archive')

    const zipArchive = makeZip([
      { name: 'alpha-1.0.0/bin/alpha', data: PAYLOAD },
      { name: 'alpha-1.0.0/link', data: Buffer.from('/etc/passwd', 'utf8'), mode: 0o120777 },
    ])
    const zipBuild: DocumentToolBuild = { ...tar.build, archive: 'zip', sha256: sha256(zipArchive), entry: 'alpha-1.0.0/bin/alpha' }
    const zipManager = makeManager({ rootDir: path.join(root, 'store-zip'), catalog: catalogWith([zipBuild]), download: async () => zipArchive })
    const zipResult = await zipManager.download('alpha')
    expect(zipResult.ok).toBe(false)
    if (!zipResult.ok) expect(zipResult.code).toBe('unsafe-archive')
    expect(fs.existsSync(path.join(root, 'store-zip', 'versions', 'alpha'))).toBe(false)
  })

  it('单文件与总体积超限被拒绝', async () => {
    const big = makeTarGz([
      { name: 'alpha-1.0.0/bin/alpha', data: PAYLOAD },
      { name: 'alpha-1.0.0/blob.bin', data: Buffer.alloc(8_192, 1) },
    ])
    const perFile = tarBuild('1.0.0', { maxFileBytes: 1_024 }, big)
    const perFileManager = makeManager({ catalog: catalogWith([perFile.build]), download: async () => big })
    const perFileResult = await perFileManager.download('alpha')
    expect(perFileResult.ok).toBe(false)
    if (!perFileResult.ok) expect(perFileResult.code).toBe('size-limit-exceeded')

    const total = tarBuild('1.0.0', { maxFileBytes: 8_192, maxTotalBytes: 8_192 }, big)
    const totalManager = makeManager({ rootDir: path.join(root, 'store-total'), catalog: catalogWith([total.build]), download: async () => big })
    const totalResult = await totalManager.download('alpha')
    expect(totalResult.ok).toBe(false)
    if (!totalResult.ok) expect(totalResult.code).toBe('size-limit-exceeded')
    expect(fs.existsSync(path.join(root, 'store-total', 'versions', 'alpha'))).toBe(false)
  })

  it('下载体积超限同样拒绝', async () => {
    const { archive, build } = tarBuild('1.0.0')
    const manager = makeManager({
      catalog: catalogWith([{ ...build, maxDownloadBytes: 8 }]),
      download: async () => archive,
    })
    const result = await manager.download('alpha')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('size-limit-exceeded')
  })
})

// ── 原子切换与回滚 ───────────────────────────────────────────────────────────

describe('原子切换与回滚', () => {
  it('切换指针前崩溃：上一个生效版本原封不动', async () => {
    const v1 = tarBuild('1.0.0')
    const v2 = tarBuild('2.0.0')
    const store = path.join(root, 'store')

    const first = makeManager({ rootDir: store, catalog: catalogWith([v1.build]), download: async () => v1.archive })
    expect((await first.download('alpha')).ok).toBe(true)
    const v1Path = first.resolve('alpha').path
    expect(v1Path).toBeTruthy()

    const crashing = makeManager({
      rootDir: store,
      catalog: catalogWith([v1.build, v2.build]),
      download: async () => v2.archive,
      onBeforeActivate: () => { throw new Error('simulated crash before the pointer flip') },
    })
    const crashed = await crashing.download('alpha')
    expect(crashed.ok).toBe(false)

    // 状态文件仍然可解析，且仍指向旧版本；旧版本可继续使用
    const state = JSON.parse(fs.readFileSync(path.join(store, 'state.json'), 'utf8'))
    expect(state.tools.alpha.activeVersion).toBe('1.0.0')
    const after = makeManager({ rootDir: store, catalog: catalogWith([v1.build, v2.build]) })
    expect(after.resolve('alpha').origin).toBe('managed')
    expect(after.resolve('alpha').version).toBe('1.0.0')
    expect(fs.readFileSync(after.resolve('alpha').path!, 'utf8')).toContain('echo alpha')

    // 新版本目录已经就位但未生效：下一次切换不需要重新下载
    const recovering = makeManager({ rootDir: store, catalog: catalogWith([v1.build, v2.build]), download: async () => { throw new Error('must not download again') } })
    const recovered = await recovering.download('alpha')
    expect(recovered.ok).toBe(true)
    expect(recovering.resolve('alpha').version).toBe('2.0.0')
    expect(fs.existsSync(path.join(store, 'versions', 'alpha', '1.0.0'))).toBe(true)
    expect(fs.existsSync(path.join(store, 'versions', 'alpha', '2.0.0'))).toBe(true)
  })

  it('回滚只翻指针，不重新下载，并恢复上一个版本', async () => {
    const v1 = tarBuild('1.0.0')
    const v2 = tarBuild('2.0.0')
    const store = path.join(root, 'store')
    const first = makeManager({ rootDir: store, catalog: catalogWith([v1.build]), download: async () => v1.archive })
    await first.download('alpha')
    const second = makeManager({ rootDir: store, catalog: catalogWith([v1.build, v2.build]), download: async () => v2.archive })
    expect((await second.download('alpha')).ok).toBe(true)
    expect(second.resolve('alpha').version).toBe('2.0.0')

    const rollbackManager = makeManager({
      rootDir: store,
      catalog: catalogWith([v1.build, v2.build]),
      download: async () => { throw new Error('rollback must not download') },
    })
    expect(downloads).toEqual([])
    const rolled = rollbackManager.rollback('alpha')
    expect(rolled.ok).toBe(true)
    expect(rollbackManager.resolve('alpha').version).toBe('1.0.0')
    expect(fs.readFileSync(rollbackManager.resolve('alpha').path!, 'utf8')).toContain('echo alpha')
    expect(rollbackManager.getTool('alpha').installedVersions.sort()).toEqual(['1.0.0', '2.0.0'])
  })

  it('没有旧版本时回滚报 not-installed，而不是重新下载', () => {
    const manager = makeManager()
    const result = manager.rollback('alpha')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('not-installed')
  })

  it('activate 指向未安装的版本会被拒绝', () => {
    const { build } = tarBuild('1.0.0')
    const manager = makeManager({ catalog: catalogWith([build]) })
    const result = manager.activate('alpha', '1.0.0')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('not-installed')
  })
})

// ── 状态可读性 ───────────────────────────────────────────────────────────────

describe('失败状态各不相同', () => {
  it('断网 / 权限 / 校验和 / 无受支持构建各有一个可读状态', async () => {
    const { archive, build } = tarBuild('1.0.0')

    const offline = makeManager({
      catalog: catalogWith([build]),
      download: async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) },
    })
    const offlineResult = await offline.download('alpha')
    expect(offlineResult.ok).toBe(false)
    if (!offlineResult.ok) expect(offlineResult.code).toBe('offline')

    const denied = makeManager({
      rootDir: path.join(root, 'store-denied'),
      catalog: catalogWith([build]),
      download: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) },
    })
    const deniedResult = await denied.download('alpha')
    expect(deniedResult.ok).toBe(false)
    if (!deniedResult.ok) expect(deniedResult.code).toBe('permission-denied')

    const mismatch = makeManager({
      rootDir: path.join(root, 'store-mismatch'),
      catalog: catalogWith([{ ...build, sha256: 'b'.repeat(64) }]),
      download: async () => archive,
    })
    const mismatchResult = await mismatch.download('alpha')
    expect(mismatchResult.ok).toBe(false)
    if (!mismatchResult.ok) expect(mismatchResult.code).toBe('checksum-mismatch')

    const unsupported = makeManager({ platform: { os: 'linux', arch: 'arm64' }, catalog: catalogWith([build]) })
    const unsupportedResult = await unsupported.download('alpha')
    expect(unsupportedResult.ok).toBe(false)
    if (!unsupportedResult.ok) expect(unsupportedResult.code).toBe('unsupported-platform')

    const codes = new Set([
      offlineResult.ok ? 'ok' : offlineResult.code,
      deniedResult.ok ? 'ok' : deniedResult.code,
      mismatchResult.ok ? 'ok' : mismatchResult.code,
      unsupportedResult.ok ? 'ok' : unsupportedResult.code,
    ])
    expect(codes.size).toBe(4)
  })

  it('错误分类：EACCES / EPERM 归权限，DNS 与连接类归断网', () => {
    expect(toDocumentToolError(Object.assign(new Error('x'), { code: 'EACCES' })).code).toBe('permission-denied')
    expect(toDocumentToolError(Object.assign(new Error('x'), { code: 'EPERM' })).code).toBe('permission-denied')
    expect(toDocumentToolError(Object.assign(new Error('x'), { code: 'ENOTFOUND' })).code).toBe('offline')
    expect(toDocumentToolError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })).code).toBe('offline')
    expect(toDocumentToolError(new Error('boom')).code).toBe('io-error')
    expect(toDocumentToolError(new DocumentToolError('checksum-mismatch', 'x')).code).toBe('checksum-mismatch')
  })

  it('本平台无官方构建：界面拿得到 unsupported 与 availableBuild=null', () => {
    const manager = makeManager()
    const beta = manager.getTool('beta')
    expect(beta.status).toBe('unsupported')
    expect(beta.availableBuild).toBeNull()
    expect(beta.canDownload).toBe(false)
  })

  it('未知工具不抛未捕获异常', async () => {
    const manager = makeManager()
    const result = await manager.download('nope')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('unknown-tool')
  })
})

// ── 系统工具与禁用 ───────────────────────────────────────────────────────────

describe('系统工具探测与禁用', () => {
  function systemBinDir(): string {
    const dir = path.join(root, 'bin')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'alpha'), '#!/bin/sh\n', 'utf8')
    return dir
  }

  it('没有官方管理版本时沿用系统工具', () => {
    const bin = systemBinDir()
    const { build } = tarBuild('1.0.0')
    const manager = makeManager({ catalog: catalogWith([build]), env: { PATH: bin } })
    const tool = manager.getTool('alpha')
    expect(tool.status).toBe('system')
    expect(tool.systemPath).toBe(path.join(bin, 'alpha'))
    expect(tool.systemVersion).toContain('9.9.9')
    expect(manager.resolve('alpha')).toEqual({ origin: 'system', path: path.join(bin, 'alpha'), version: 'alpha 9.9.9 (system)' })
    expect(manager.resolveManagedPath('alpha')).toBeNull()
  })

  it('官方管理版本生效后优先于系统工具，回滚后系统工具继续可用', async () => {
    const bin = systemBinDir()
    const v1 = tarBuild('1.0.0')
    const store = path.join(root, 'store')
    const manager = makeManager({ rootDir: store, catalog: catalogWith([v1.build]), env: { PATH: bin }, download: async () => v1.archive })
    expect(manager.getTool('alpha').status).toBe('system')
    expect((await manager.download('alpha')).ok).toBe(true)
    expect(manager.getTool('alpha').status).toBe('managed')
    expect(manager.resolve('alpha').origin).toBe('managed')
    expect(manager.resolve('alpha').path).not.toBe(path.join(bin, 'alpha'))

    // 模拟「回到没有官方版本」：指针被清掉后系统工具照常可用
    const statePath = path.join(store, 'state.json')
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    state.tools.alpha.activeVersion = null
    fs.writeFileSync(statePath, JSON.stringify(state))
    const next = makeManager({ rootDir: store, catalog: catalogWith([v1.build]), env: { PATH: bin } })
    expect(next.resolve('alpha').origin).toBe('system')
  })

  it('禁用的工具在解析路径上真的不可用', async () => {
    const bin = systemBinDir()
    const v1 = tarBuild('1.0.0')
    const store = path.join(root, 'store')
    const manager = makeManager({ rootDir: store, catalog: catalogWith([v1.build]), env: { PATH: bin }, download: async () => v1.archive })
    await manager.download('alpha')
    expect(manager.resolve('alpha').origin).toBe('managed')

    const disabled = manager.setDisabled('alpha', true)
    expect(disabled.ok).toBe(true)
    expect(manager.resolve('alpha')).toEqual({ origin: 'disabled', path: null, version: null })
    expect(manager.resolveManagedPath('alpha')).toBeNull()
    expect(manager.getTool('alpha').status).toBe('disabled')
    expect(manager.getTool('alpha').managedPath).toBeNull()

    // 技能脚本读到的清单也必须标记为禁用
    const manifest = JSON.parse(fs.readFileSync(manager.manifestPath, 'utf8'))
    expect(manifest.tools.alpha.disabled).toBe(true)
    expect(manifest.tools.alpha.managedPath).toBeNull()

    // 禁用期间既不能下载也不能回滚
    const blocked = await manager.download('alpha')
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe('tool-disabled')
    const rollback = manager.rollback('alpha')
    expect(rollback.ok).toBe(false)
    if (!rollback.ok) expect(rollback.code).toBe('tool-disabled')

    // 重新启用后恢复
    expect(manager.setDisabled('alpha', false).ok).toBe(true)
    expect(manager.resolve('alpha').origin).toBe('managed')
  })

  it('清单文件给出稳定绝对路径与系统路径，供技能脚本解析', async () => {
    const bin = systemBinDir()
    const v1 = tarBuild('1.0.0')
    const manager = makeManager({ rootDir: path.join(root, 'store'), catalog: catalogWith([v1.build]), env: { PATH: bin }, download: async () => v1.archive })
    await manager.download('alpha')
    const manifest = JSON.parse(fs.readFileSync(manager.manifestPath, 'utf8'))
    expect(manifest.tools.alpha.managedPath).toBe(manager.resolve('alpha').path)
    expect(manifest.tools.alpha.managedVersion).toBe('1.0.0')
    expect(manifest.tools.alpha.systemPath).toBe(path.join(bin, 'alpha'))
    expect(manifest.tools.beta.disabled).toBe(false)
    expect(manager.documentToolsEnv().CLERKBOX_DOCUMENT_TOOLS_MANIFEST).toBe(manager.manifestPath)
  })
})
