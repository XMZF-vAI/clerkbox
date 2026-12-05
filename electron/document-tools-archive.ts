/**
 * 归档解包（zip / tar.gz），只为「官方管理版本」服务。
 *
 * 自己实现而不是调系统 unzip / Expand-Archive 的原因：安全边界必须由我们握住——
 * 归档里的 `../`、绝对路径、符号链接、硬链接、设备节点一律拒绝，单文件与总大小上限在
 * 写入时就掐断（而不是解完再删），写完再对整棵暂存树做一次 realpath 包含性复核。
 * 顺带好处是解包不依赖宿主是否装了 unzip / tar，测试也不必真的起子进程。
 */
import * as fs from 'fs'
import * as path from 'path'
import * as zlib from 'zlib'
import { DocumentToolError } from './document-tools-errors'
import { normalizeArchivePath } from './document-tools-manifest'
import type { DocumentToolArchiveKind } from '../src/types/document-tools'

export interface UnpackLimits {
  maxFileBytes: number
  maxTotalBytes: number
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

export function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (let index = 0; index < buffer.length; index++) {
    crc = CRC_TABLE[(crc ^ buffer[index]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const ZIP64_MARKER = 0xffffffff
const UNIX_SYMLINK_MODE = 0xa000
const UNIX_SPECIAL_MODES = new Set([0x1000, 0x2000, 0x6000, 0xc000])

class ExtractBudget {
  private total = 0

  constructor(private readonly limits: UnpackLimits) {}

  claim(name: string, size: number): void {
    if (size > this.limits.maxFileBytes) {
      throw new DocumentToolError('size-limit-exceeded', `Archive entry ${name} exceeds the ${this.limits.maxFileBytes} byte per-file limit`)
    }
    if (this.total + size > this.limits.maxTotalBytes) {
      throw new DocumentToolError('size-limit-exceeded', `Archive exceeds the ${this.limits.maxTotalBytes} byte total limit`)
    }
    this.total += size
  }
}

function resolveInside(root: string, relative: string, name: string): string {
  const target = path.join(root, ...relative.split('/'))
  const normalizedRoot = path.resolve(root)
  const normalizedTarget = path.resolve(target)
  if (normalizedTarget !== normalizedRoot && !normalizedTarget.startsWith(normalizedRoot + path.sep)) {
    throw new DocumentToolError('unsafe-archive', `Archive entry ${name} escapes the staging directory`)
  }
  return target
}

function writeFileEntry(root: string, relative: string, data: Buffer, mode: number, name: string): void {
  const target = resolveInside(root, relative, name)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, data)
  if (process.platform !== 'win32') fs.chmodSync(target, mode)
}

function readZip64Extra(extra: Buffer, needs: { uncompressed: boolean; compressed: boolean; offset: boolean }): {
  uncompressedSize?: number
  compressedSize?: number
  localHeaderOffset?: number
} {
  const result: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {}
  let cursor = 0
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor)
    const dataSize = extra.readUInt16LE(cursor + 2)
    const body = extra.subarray(cursor + 4, cursor + 4 + dataSize)
    if (headerId === 0x0001) {
      let offset = 0
      if (needs.uncompressed && offset + 8 <= body.length) {
        result.uncompressedSize = Number(body.readBigUInt64LE(offset))
        offset += 8
      }
      if (needs.compressed && offset + 8 <= body.length) {
        result.compressedSize = Number(body.readBigUInt64LE(offset))
        offset += 8
      }
      if (needs.offset && offset + 8 <= body.length) {
        result.localHeaderOffset = Number(body.readBigUInt64LE(offset))
      }
      break
    }
    cursor += 4 + dataSize
  }
  return result
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 0x10000 - 22)
  for (let offset = buffer.length - 22; offset >= minimum; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  throw new DocumentToolError('unsafe-archive', 'Archive is not a readable zip (end of central directory not found)')
}

function unpackZip(buffer: Buffer, root: string, limits: UnpackLimits): void {
  const eocd = findEndOfCentralDirectory(buffer)
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  const budget = new ExtractBudget(limits)

  let cursor = centralOffset
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new DocumentToolError('unsafe-archive', 'Archive central directory is truncated or corrupt')
    }
    const flags = buffer.readUInt16LE(cursor + 8)
    const method = buffer.readUInt16LE(cursor + 10)
    const expectedCrc = buffer.readUInt32LE(cursor + 16)
    let compressedSize = buffer.readUInt32LE(cursor + 20)
    let uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const externalAttributes = buffer.readUInt32LE(cursor + 38)
    let localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    const extra = buffer.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength)

    if (flags & 0x01) throw new DocumentToolError('unsafe-archive', `Archive entry ${name} is encrypted`)
    const unixMode = (externalAttributes >>> 16) & 0xffff
    const fileType = unixMode & 0xf000
    if (fileType === UNIX_SYMLINK_MODE) throw new DocumentToolError('unsafe-archive', `Archive entry ${name} is a symlink`)
    if (UNIX_SPECIAL_MODES.has(fileType)) throw new DocumentToolError('unsafe-archive', `Archive entry ${name} is a special file`)

    if (compressedSize === ZIP64_MARKER || uncompressedSize === ZIP64_MARKER || localOffset === ZIP64_MARKER) {
      const zip64 = readZip64Extra(extra, {
        uncompressed: uncompressedSize === ZIP64_MARKER,
        compressed: compressedSize === ZIP64_MARKER,
        offset: localOffset === ZIP64_MARKER,
      })
      if (zip64.uncompressedSize !== undefined) uncompressedSize = zip64.uncompressedSize
      if (zip64.compressedSize !== undefined) compressedSize = zip64.compressedSize
      if (zip64.localHeaderOffset !== undefined) localOffset = zip64.localHeaderOffset
    }

    cursor += 46 + nameLength + extraLength + commentLength

    if (name.endsWith('/')) {
      const relative = normalizeArchivePath(name)
      if (relative === null) throw new DocumentToolError('unsafe-archive', `Archive entry ${name} has an unsafe path`)
      fs.mkdirSync(resolveInside(root, relative, name), { recursive: true })
      continue
    }

    const relative = normalizeArchivePath(name)
    if (relative === null) throw new DocumentToolError('unsafe-archive', `Archive entry ${name} has an unsafe path`)

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new DocumentToolError('unsafe-archive', `Archive entry ${name} has a corrupt local header`)
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) throw new DocumentToolError('unsafe-archive', `Archive entry ${name} is truncated`)
    const raw = buffer.subarray(dataStart, dataEnd)

    // 先按声明大小占额度：解包前就掐断超大条目，避免真的把它们写进磁盘
    budget.claim(name, uncompressedSize)

    let content: Buffer
    if (method === 0) content = Buffer.from(raw)
    else if (method === 8) {
      try {
        content = zlib.inflateRawSync(raw, { maxOutputLength: limits.maxFileBytes })
      } catch (error) {
        throw new DocumentToolError('unsafe-archive', `Archive entry ${name} could not be inflated: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      throw new DocumentToolError('unsafe-archive', `Archive entry ${name} uses unsupported compression method ${method}`)
    }

    if (content.length !== uncompressedSize) {
      throw new DocumentToolError('unsafe-archive', `Archive entry ${name} does not match its declared size`)
    }
    if (crc32(content) !== expectedCrc) {
      throw new DocumentToolError('unsafe-archive', `Archive entry ${name} failed its CRC check`)
    }

    const mode = (unixMode & 0o777) || 0o644
    writeFileEntry(root, relative, content, mode, name)
  }
}

function readTarNumber(field: Buffer): number {
  if (field.length === 0) return 0
  if ((field[0]! & 0x80) !== 0) {
    // base-256：GNU tar 用它表示超过八进制范围的尺寸
    let value = 0
    for (let index = 1; index < field.length; index++) value = value * 256 + field[index]!
    return value
  }
  const text = field.toString('ascii').replace(/\u0000/g, '').trim()
  if (text.length === 0) return 0
  const parsed = Number.parseInt(text, 8)
  return Number.isFinite(parsed) ? parsed : 0
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {}
  let cursor = 0
  while (cursor < data.length) {
    const space = data.indexOf(0x20, cursor)
    if (space < 0) break
    const length = Number.parseInt(data.subarray(cursor, space).toString('ascii'), 10)
    if (!Number.isFinite(length) || length <= 0) break
    const record = data.subarray(space + 1, cursor + length).toString('utf8').replace(/\n$/, '')
    const equals = record.indexOf('=')
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1)
    cursor += length
  }
  return records
}

function unpackTar(buffer: Buffer, root: string, limits: UnpackLimits): void {
  const budget = new ExtractBudget(limits)
  let cursor = 0
  let pendingName: string | null = null

  while (cursor + 512 <= buffer.length) {
    const header = buffer.subarray(cursor, cursor + 512)
    const name = header.subarray(0, 100).toString('utf8').replace(/\u0000.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\u0000.*$/, '')
    const size = readTarNumber(header.subarray(124, 136))
    const typeflag = String.fromCharCode(header[156] ?? 0)
    const mode = readTarNumber(header.subarray(100, 108))
    const bodyStart = cursor + 512
    const bodyEnd = bodyStart + size
    if (bodyEnd > buffer.length) throw new DocumentToolError('unsafe-archive', 'Archive is truncated')

    if (name.length === 0 && size === 0) break // 结束块

    cursor = bodyStart + Math.ceil(size / 512) * 512

    if (typeflag === 'x' || typeflag === 'g') {
      const records = parsePaxRecords(buffer.subarray(bodyStart, bodyEnd))
      if (records.path) pendingName = records.path
      continue
    }
    if (typeflag === 'L') {
      pendingName = buffer.subarray(bodyStart, bodyEnd).toString('utf8').replace(/\u0000.*$/, '')
      continue
    }
    if (typeflag === 'K') continue

    if (typeflag === '1') throw new DocumentToolError('unsafe-archive', `Archive entry ${name} is a hard link`)
    if (typeflag === '2') throw new DocumentToolError('unsafe-archive', `Archive entry ${name} is a symlink`)
    if (typeflag === '3' || typeflag === '4' || typeflag === '6') {
      throw new DocumentToolError('unsafe-archive', `Archive entry ${name} is a special file`)
    }

    const entryName = pendingName ?? (prefix ? `${prefix}/${name}` : name)
    pendingName = null

    if (typeflag === '5') {
      const relative = normalizeArchivePath(entryName)
      if (relative === null) throw new DocumentToolError('unsafe-archive', `Archive entry ${entryName} has an unsafe path`)
      fs.mkdirSync(resolveInside(root, relative, entryName), { recursive: true })
      continue
    }
    if (typeflag !== '0' && typeflag !== '\u0000') continue

    const relative = normalizeArchivePath(entryName)
    if (relative === null) throw new DocumentToolError('unsafe-archive', `Archive entry ${entryName} has an unsafe path`)

    budget.claim(entryName, size)
    writeFileEntry(root, relative, buffer.subarray(bodyStart, bodyEnd), (mode & 0o777) || 0o644, entryName)
  }
}

/** 解包到 root（必须已存在）。任何越界 / 超限都会抛 DocumentToolError，调用方负责丢弃暂存目录。 */
export function unpackArchive(kind: DocumentToolArchiveKind, buffer: Buffer, root: string, limits: UnpackLimits): void {
  if (kind === 'zip') {
    unpackZip(buffer, root, limits)
    return
  }
  let tar: Buffer
  try {
    tar = zlib.gunzipSync(buffer, { maxOutputLength: limits.maxTotalBytes + 1024 * 1024 })
  } catch (error) {
    if (error instanceof RangeError || (error instanceof Error && /maxOutputLength/i.test(error.message))) {
      throw new DocumentToolError('size-limit-exceeded', `Archive expands beyond the ${limits.maxTotalBytes} byte total limit`)
    }
    throw new DocumentToolError('unsafe-archive', `Archive is not readable gzip: ${error instanceof Error ? error.message : String(error)}`)
  }
  unpackTar(tar, root, limits)
}

/**
 * 解包后的复核：整棵暂存树里不允许出现符号链接，每个条目的 realpath 都必须落在 root 内，
 * 且实际落盘大小仍在限额之内。解包时按声明大小掐断只是第一道，这里按真实字节再确认一次。
 */
export function assertTreeInside(root: string, limits: UnpackLimits): void {
  const realRoot = fs.realpathSync(root)
  let total = 0
  const walk = (current: string): void => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) {
        throw new DocumentToolError('unsafe-archive', `Staged path ${entry.name} is a symlink`)
      }
      const real = fs.realpathSync(full)
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw new DocumentToolError('unsafe-archive', `Staged path ${entry.name} escapes the staging directory`)
      }
      if (stat.isDirectory()) {
        walk(full)
        continue
      }
      if (!stat.isFile()) throw new DocumentToolError('unsafe-archive', `Staged path ${entry.name} is not a regular file`)
      if (stat.size > limits.maxFileBytes) {
        throw new DocumentToolError('size-limit-exceeded', `Staged file ${entry.name} exceeds the ${limits.maxFileBytes} byte per-file limit`)
      }
      total += stat.size
      if (total > limits.maxTotalBytes) {
        throw new DocumentToolError('size-limit-exceeded', `Staged tree exceeds the ${limits.maxTotalBytes} byte total limit`)
      }
    }
  }
  walk(root)
}
