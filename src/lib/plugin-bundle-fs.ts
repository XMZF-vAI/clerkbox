/**
 * 组合插件的读盘层（Node 专用：只在主进程与测试里用，渲染层通过 IPC 调用）。
 *
 * 安全口径：一切路径先 realpath，再要求落在包根的 realpath 之内。
 * 指向包外的符号链接直接拒绝整个包 —— 「装一半」比「装不上」危险得多。
 */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { PluginFile } from '../types/plugin'

export type PluginBundleReadErrorCode =
  | 'invalid-root'
  | 'missing-manifest'
  | 'path-escape'
  | 'symlink-escape'
  | 'too-large'

export class PluginBundleReadError extends Error {
  readonly code: PluginBundleReadErrorCode
  readonly target: string

  constructor(code: PluginBundleReadErrorCode, target: string, message: string) {
    super(message)
    this.name = 'PluginBundleReadError'
    this.code = code
    this.target = target
  }
}

export const PLUGIN_MANIFEST_FILENAME = 'plugin.json'

export const PLUGIN_BUNDLE_LIMITS = {
  maxFiles: 500,
  maxDepth: 8,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
} as const

export interface PluginBundlePayload {
  /** 包根的 realpath */
  root: string
  manifestRaw: string
  files: PluginFile[]
}

/** target 是否落在 root 之内（root / target 都应已是 realpath） */
export function isInsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  if (relative === '') return true
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/')
}

/**
 * 解析包内的一个相对路径并校验它留在包根内。
 * 绝对路径、`..`、以及 realpath 落到根外的符号链接都抛 path-escape / symlink-escape。
 */
export async function resolveBundlePath(root: string, relativePath: string): Promise<string> {
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
    throw new PluginBundleReadError('path-escape', relativePath, 'bundle paths must be relative to the bundle root')
  }
  if (relativePath.split(/[\\/]/).some((segment) => segment === '..')) {
    throw new PluginBundleReadError('path-escape', relativePath, 'bundle paths must not escape the bundle root')
  }
  const candidate = path.join(root, relativePath)
  let resolved: string
  try {
    resolved = await fs.realpath(candidate)
  } catch {
    throw new PluginBundleReadError('path-escape', relativePath, `bundle path "${relativePath}" does not exist`)
  }
  if (!isInsideRoot(root, resolved)) {
    throw new PluginBundleReadError('symlink-escape', relativePath, `bundle path "${relativePath}" resolves outside the bundle root`)
  }
  return resolved
}

/** 读取整个包：manifest 原文 + 包内全部文本文件（已通过 realpath 包含性校验） */
export async function readPluginBundle(dir: string): Promise<PluginBundlePayload> {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new PluginBundleReadError('invalid-root', String(dir), 'bundle directory must be a non-empty string')
  }
  let root: string
  try {
    root = await fs.realpath(dir)
  } catch {
    throw new PluginBundleReadError('invalid-root', dir, `bundle directory "${dir}" does not exist`)
  }
  const rootStat = await fs.stat(root)
  if (!rootStat.isDirectory()) {
    throw new PluginBundleReadError('invalid-root', dir, `bundle path "${dir}" is not a directory`)
  }

  const files: PluginFile[] = []
  let totalBytes = 0
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]

  while (queue.length > 0) {
    const current = queue.shift()!
    if (current.depth > PLUGIN_BUNDLE_LIMITS.maxDepth) {
      throw new PluginBundleReadError('too-large', current.dir, 'bundle directory nesting is too deep')
    }
    const entries = await fs.readdir(current.dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current.dir, entry.name)
      let resolved: string
      try {
        resolved = await fs.realpath(full)
      } catch {
        // 断链的符号链接没有可校验的目标，只能拒绝
        throw new PluginBundleReadError('symlink-escape', entry.name, `"${entry.name}" could not be resolved`)
      }
      if (!isInsideRoot(root, resolved)) {
        throw new PluginBundleReadError(
          'symlink-escape',
          toPosixRelative(root, full) || entry.name,
          `"${entry.name}" resolves outside the bundle root`
        )
      }
      const stat = await fs.stat(resolved)
      if (stat.isDirectory()) {
        queue.push({ dir: resolved, depth: current.depth + 1 })
        continue
      }
      if (!stat.isFile()) continue
      if (stat.size > PLUGIN_BUNDLE_LIMITS.maxFileBytes) {
        throw new PluginBundleReadError('too-large', entry.name, `"${entry.name}" exceeds the per-file size limit`)
      }
      totalBytes += stat.size
      if (files.length + 1 > PLUGIN_BUNDLE_LIMITS.maxFiles || totalBytes > PLUGIN_BUNDLE_LIMITS.maxTotalBytes) {
        throw new PluginBundleReadError('too-large', entry.name, 'bundle exceeds the file count or total size limit')
      }
      const buffer = await fs.readFile(resolved)
      // 只带文本：二进制内容对 manifest 组件没有意义，留着只会撑爆持久化存储
      if (buffer.includes(0)) continue
      files.push({ path: toPosixRelative(root, resolved), content: buffer.toString('utf8') })
    }
  }

  const manifestFile = files.find((file) => file.path === PLUGIN_MANIFEST_FILENAME)
  if (!manifestFile) {
    throw new PluginBundleReadError('missing-manifest', PLUGIN_MANIFEST_FILENAME, `bundle is missing ${PLUGIN_MANIFEST_FILENAME}`)
  }
  return { root, manifestRaw: manifestFile.content, files }
}
