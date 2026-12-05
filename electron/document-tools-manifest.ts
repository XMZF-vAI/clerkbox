/**
 * 文档工具目录的**结构校验**与查询。目录本身是数据（document-tools-catalog.ts），
 * 这里只负责「这份数据能不能用」和「当前平台有没有构建」。
 *
 * 校验宁可报错也不要放行：来源 / 许可 / 校验和缺一不可，签名声明必须自洽，
 * 归档入口必须是相对路径 —— 主进程会照着这些字段下载并解包，字段残缺等于没有校验。
 */
import type {
  DocumentToolArch,
  DocumentToolBuild,
  DocumentToolCatalog,
  DocumentToolCatalogEntry,
  DocumentToolOs,
} from '../src/types/document-tools'

export const DOCUMENT_TOOLS_SCHEMA_VERSION = 1

export const SUPPORTED_OSES: readonly DocumentToolOs[] = ['win32', 'darwin', 'linux']
export const SUPPORTED_ARCHES: readonly DocumentToolArch[] = ['x64', 'arm64']

const TOOL_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/i
const ARCHIVE_KINDS = new Set(['zip', 'tar.gz'])

export interface CatalogValidationResult {
  ok: boolean
  errors: string[]
}

/** 归档内路径是否安全：相对、无 `..`、无盘符、无 NUL。返回 null 表示安全（已归一为 posix 相对路径） */
export function normalizeArchivePath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (raw.includes('\u0000')) return null
  const unified = raw.replace(/\\/g, '/')
  if (unified.startsWith('/')) return null
  if (/^[A-Za-z]:/.test(unified)) return null
  const segments = unified.split('/')
  const kept: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return null
    kept.push(segment)
  }
  if (kept.length === 0) return null
  return kept.join('/')
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isSupportedOs(value: unknown): value is DocumentToolOs {
  return typeof value === 'string' && (SUPPORTED_OSES as readonly string[]).includes(value)
}

function isSupportedArch(value: unknown): value is DocumentToolArch {
  return typeof value === 'string' && (SUPPORTED_ARCHES as readonly string[]).includes(value)
}

function validateBuild(
  toolId: string,
  build: unknown,
  index: number,
  signatureKeys: Record<string, unknown>,
  errors: string[],
): void {
  const at = `tools[${toolId}].builds[${index}]`
  if (!build || typeof build !== 'object' || Array.isArray(build)) {
    errors.push(`${at}: build must be an object`)
    return
  }
  const raw = build as Record<string, unknown>

  if (!isNonEmptyString(raw.version)) errors.push(`${at}: version is required`)
  if (!isSupportedOs(raw.os)) errors.push(`${at}: unsupported os ${JSON.stringify(raw.os)}`)
  if (!isSupportedArch(raw.arch)) errors.push(`${at}: unsupported arch ${JSON.stringify(raw.arch)}`)

  if (!isNonEmptyString(raw.sourceUrl)) {
    errors.push(`${at}: sourceUrl is required`)
  } else {
    try {
      const url = new URL(raw.sourceUrl)
      if (url.protocol !== 'https:') errors.push(`${at}: sourceUrl must use https`)
    } catch {
      errors.push(`${at}: sourceUrl is not a valid URL`)
    }
  }

  if (!isNonEmptyString(raw.license)) errors.push(`${at}: license is required`)
  if (!isNonEmptyString(raw.sha256) || !SHA256_PATTERN.test(raw.sha256)) {
    errors.push(`${at}: sha256 must be 64 hex characters`)
  }
  if (typeof raw.archive !== 'string' || !ARCHIVE_KINDS.has(raw.archive)) {
    errors.push(`${at}: archive must be one of ${[...ARCHIVE_KINDS].join(', ')}`)
  }
  if (!isNonEmptyString(raw.entry) || normalizeArchivePath(raw.entry) === null) {
    errors.push(`${at}: entry must be a safe relative path inside the archive`)
  }

  const signature = raw.signature
  if (!signature || typeof signature !== 'object' || Array.isArray(signature)) {
    errors.push(`${at}: signature is required`)
  } else {
    const sig = signature as Record<string, unknown>
    if (sig.scheme !== 'none' && sig.scheme !== 'ed25519') {
      errors.push(`${at}: signature.scheme must be 'none' or 'ed25519'`)
    } else if (sig.scheme === 'ed25519') {
      if (!isNonEmptyString(sig.publicKeyId) || !(sig.publicKeyId in signatureKeys)) {
        errors.push(`${at}: signature.publicKeyId must reference catalog.signatureKeys`)
      }
      if (!isNonEmptyString(sig.signatureBase64)) {
        errors.push(`${at}: signature.signatureBase64 is required for ed25519`)
      }
    }
  }

  if (!isPositiveInt(raw.maxDownloadBytes)) errors.push(`${at}: maxDownloadBytes must be a positive integer`)
  if (!isPositiveInt(raw.maxFileBytes)) errors.push(`${at}: maxFileBytes must be a positive integer`)
  if (!isPositiveInt(raw.maxTotalBytes)) errors.push(`${at}: maxTotalBytes must be a positive integer`)
  if (isPositiveInt(raw.maxFileBytes) && isPositiveInt(raw.maxTotalBytes) && raw.maxTotalBytes < raw.maxFileBytes) {
    errors.push(`${at}: maxTotalBytes must be >= maxFileBytes`)
  }
}

function validateTool(entry: unknown, index: number, signatureKeys: Record<string, unknown>, errors: string[]): void {
  const at = `tools[${index}]`
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    errors.push(`${at}: tool must be an object`)
    return
  }
  const raw = entry as Record<string, unknown>
  if (!isNonEmptyString(raw.id) || !TOOL_ID_PATTERN.test(raw.id)) {
    errors.push(`${at}: id must match ${TOOL_ID_PATTERN.source}`)
    return
  }
  const toolId = raw.id
  if (!isNonEmptyString(raw.name)) errors.push(`tools[${toolId}]: name is required`)
  if (!isNonEmptyString(raw.summary)) errors.push(`tools[${toolId}]: summary is required`)
  if (!isNonEmptyString(raw.license)) errors.push(`tools[${toolId}]: license is required`)
  if (raw.homepage !== undefined && !isNonEmptyString(raw.homepage)) {
    errors.push(`tools[${toolId}]: homepage must be a non-empty string when present`)
  }

  const system = raw.system
  if (!system || typeof system !== 'object' || Array.isArray(system)) {
    errors.push(`tools[${toolId}]: system probe is required`)
  } else {
    const probe = system as Record<string, unknown>
    const commands = probe.commands
    if (!Array.isArray(commands) || commands.length === 0 || !commands.every(isNonEmptyString)) {
      errors.push(`tools[${toolId}]: system.commands must be a non-empty string array`)
    }
    const versionArgs = probe.versionArgs
    if (!Array.isArray(versionArgs) || !versionArgs.every((arg) => typeof arg === 'string')) {
      errors.push(`tools[${toolId}]: system.versionArgs must be a string array`)
    }
    if (probe.knownPaths !== undefined && (!Array.isArray(probe.knownPaths) || !probe.knownPaths.every(isNonEmptyString))) {
      errors.push(`tools[${toolId}]: system.knownPaths must be a string array when present`)
    }
  }

  if (!Array.isArray(raw.builds)) {
    errors.push(`tools[${toolId}]: builds must be an array (use [] when no official build exists)`)
    return
  }
  const seen = new Set<string>()
  raw.builds.forEach((build, buildIndex) => {
    validateBuild(toolId, build, buildIndex, signatureKeys, errors)
    if (build && typeof build === 'object' && !Array.isArray(build)) {
      const candidate = build as Record<string, unknown>
      const key = `${String(candidate.os)}/${String(candidate.arch)}/${String(candidate.version)}`
      if (seen.has(key)) errors.push(`tools[${toolId}]: duplicate build ${key}`)
      seen.add(key)
    }
  })
}

/** 校验整份目录；返回全部错误而不是第一条，方便维护者一次改完 */
export function validateCatalog(raw: unknown): CatalogValidationResult {
  const errors: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['catalog must be an object'] }
  }
  const catalog = raw as Record<string, unknown>
  if (catalog.schemaVersion !== DOCUMENT_TOOLS_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${DOCUMENT_TOOLS_SCHEMA_VERSION}`)
  }
  if (!isNonEmptyString(catalog.catalogVersion)) errors.push('catalogVersion is required')

  const signatureKeys = (catalog.signatureKeys ?? {}) as Record<string, unknown>
  if (typeof signatureKeys !== 'object' || Array.isArray(signatureKeys)) {
    errors.push('signatureKeys must be an object when present')
  }

  const tools = catalog.tools
  if (!Array.isArray(tools) || tools.length === 0) {
    errors.push('tools must be a non-empty array')
  } else {
    const ids = new Set<string>()
    tools.forEach((entry, index) => {
      validateTool(entry, index, signatureKeys, errors)
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const id = (entry as Record<string, unknown>).id
        if (typeof id === 'string') {
          if (ids.has(id)) errors.push(`tools[${index}]: duplicate tool id ${id}`)
          ids.add(id)
        }
      }
    })
  }

  return { ok: errors.length === 0, errors }
}

/** 校验并返回目录；不合法直接抛错（主进程启动即失败比运行时下载到一半才发现字段残缺好） */
export function parseCatalog(raw: unknown): DocumentToolCatalog {
  const result = validateCatalog(raw)
  if (!result.ok) throw new Error(`Invalid document tools catalog: ${result.errors.join('; ')}`)
  return raw as DocumentToolCatalog
}

export function isSupportedPlatform(os: string, arch: string): boolean {
  return isSupportedOs(os) && isSupportedArch(arch)
}

/** 版本号比较：数字段按数值，其余按字典序（够用且不引入 semver 依赖） */
export function compareVersions(a: string, b: string): number {
  const left = a.split(/[.+-]/)
  const right = b.split(/[.+-]/)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const l = left[index] ?? '0'
    const r = right[index] ?? '0'
    const ln = Number(l)
    const rn = Number(r)
    if (Number.isFinite(ln) && Number.isFinite(rn)) {
      if (ln !== rn) return ln > rn ? 1 : -1
      continue
    }
    if (l !== r) return l > r ? 1 : -1
  }
  return 0
}

/** 取指定平台最高版本的构建；version 给定时精确匹配 */
export function findBuild(
  entry: DocumentToolCatalogEntry,
  os: string,
  arch: string,
  version?: string,
): DocumentToolBuild | null {
  const matches = entry.builds.filter((build) => build.os === os && build.arch === arch)
  if (matches.length === 0) return null
  if (version !== undefined) return matches.find((build) => build.version === version) ?? null
  return matches.reduce((best, build) => (compareVersions(build.version, best.version) > 0 ? build : best))
}

/** 该平台是否完全没有官方构建（界面据此显示「无受支持构建」） */
export function hasBuildForPlatform(entry: DocumentToolCatalogEntry, os: string, arch: string): boolean {
  return entry.builds.some((build) => build.os === os && build.arch === arch)
}
