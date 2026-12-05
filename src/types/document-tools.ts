/**
 * 文档工具（docx / xlsx / pdf 技能依赖的外部二进制）的跨进程契约。
 *
 * 主进程（electron/document-tools-manager.ts）按 electron/document-tools-catalog.ts
 * 这份**数据**决定「当前平台有没有官方构建可装」，渲染层只消费这里的状态与错误码。
 */

/** 目录里允许出现的操作系统（与 process.platform 同名） */
export type DocumentToolOs = 'win32' | 'darwin' | 'linux'
/** 目录里允许出现的架构（与 process.arch 同名） */
export type DocumentToolArch = 'x64' | 'arm64'

export type DocumentToolSignatureScheme = 'none' | 'ed25519'

/** 签名声明：scheme=none 表示上游不提供可离线校验的签名，校验只靠 sha256 */
export interface DocumentToolSignature {
  scheme: DocumentToolSignatureScheme
  /** scheme=ed25519 时必填，须命中 catalog.signatureKeys */
  publicKeyId?: string
  /** 对归档字节的签名（base64） */
  signatureBase64?: string
}

export type DocumentToolArchiveKind = 'zip' | 'tar.gz'

/** 一个固定版本的官方构建：来源、许可、校验和、签名、大小上限、归档内入口路径 */
export interface DocumentToolBuild {
  version: string
  os: DocumentToolOs
  arch: DocumentToolArch
  /** 下载地址（https） */
  sourceUrl: string
  archive: DocumentToolArchiveKind
  /** 归档内的可执行入口（相对路径） */
  entry: string
  /** 归档字节的 sha256（十六进制） */
  sha256: string
  signature: DocumentToolSignature
  license: string
  /** 下载体积上限（字节） */
  maxDownloadBytes: number
  /** 解包后单文件上限（字节） */
  maxFileBytes: number
  /** 解包后总大小上限（字节） */
  maxTotalBytes: number
}

/** 系统已装工具的探测方式：PATH 命令名 + 取版本参数 + 已知安装位置 */
export interface DocumentToolSystemProbe {
  commands: string[]
  versionArgs: string[]
  knownPaths?: string[]
}

export interface DocumentToolCatalogEntry {
  id: string
  name: string
  /** 英文兜底说明；界面优先用 i18n 的 documentTools.tools.<id>.description */
  summary: string
  homepage?: string
  license: string
  system: DocumentToolSystemProbe
  /** 官方构建清单；空数组 = 本平台无官方构建（界面如实显示「无受支持构建」） */
  builds: DocumentToolBuild[]
}

export interface DocumentToolSignatureKey {
  algorithm: 'ed25519'
  publicKeyPem: string
}

export interface DocumentToolCatalog {
  schemaVersion: number
  catalogVersion: string
  signatureKeys?: Record<string, DocumentToolSignatureKey>
  tools: DocumentToolCatalogEntry[]
}

/**
 * 工具状态：
 * - managed：官方管理版本已生效（稳定绝对路径由主进程给出）
 * - system：检测到系统已装工具，未启用官方管理版本
 * - missing：本平台有官方构建，但既没装官方版本也没检测到系统工具
 * - unsupported：本平台没有官方构建，也没有检测到系统工具
 * - disabled：用户禁用（解析路径一律不给，脚本必须拒绝使用）
 */
export type DocumentToolStatus = 'managed' | 'system' | 'missing' | 'unsupported' | 'disabled'

export interface DocumentToolInfo {
  id: string
  name: string
  summary: string
  license: string
  homepage: string | null
  platform: { os: string; arch: string }
  status: DocumentToolStatus
  disabled: boolean
  /** 当前生效版本：官方管理版本优先，否则系统工具版本 */
  version: string | null
  managedVersion: string | null
  /** 官方管理版本的稳定绝对路径（禁用时为 null） */
  managedPath: string | null
  systemPath: string | null
  systemVersion: string | null
  installedVersions: string[]
  previousVersion: string | null
  /** 本平台可安装的官方构建（无则 null） */
  availableBuild: {
    version: string
    sourceUrl: string
    archive: DocumentToolArchiveKind
    entry: string
    sha256: string
    signature: DocumentToolSignature
    license: string
    maxDownloadBytes: number
    maxFileBytes: number
    maxTotalBytes: number
  } | null
  updateAvailable: boolean
  canDownload: boolean
  canRollback: boolean
}

export type DocumentToolErrorCode =
  | 'unknown-tool'
  | 'unsupported-platform'
  | 'tool-disabled'
  | 'offline'
  | 'network-error'
  | 'permission-denied'
  | 'checksum-mismatch'
  | 'signature-invalid'
  | 'size-limit-exceeded'
  | 'unsafe-archive'
  | 'not-installed'
  | 'invalid-catalog'
  | 'io-error'
  | 'desktop-only'

export type DocumentToolActionResult =
  | { ok: true; tool: DocumentToolInfo }
  | { ok: false; code: DocumentToolErrorCode; message: string; tool?: DocumentToolInfo }
