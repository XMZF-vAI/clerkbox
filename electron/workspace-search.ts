/**
 * 工作区文件内容搜索（命令面板的文件结果）。
 *
 * 边界与口径：
 * - 只在调用方给定的根目录内遍历，绝不跟随符号链接逃出根（realpath 校验）
 * - 有界：条目数、单文件体积、结果数、扫描时长都有上限，搜不到就返回已找到的部分
 * - 只读文本文件；二进制与大文件直接跳过，不做「猜编码」这类危险动作
 * - 命中口径与对话搜索一致（src/lib/chat-search.ts）：大小写折叠 + 子串匹配
 */
import * as fs from 'fs'
import * as path from 'path'
import { buildExcerpt, normalizeQuery } from '../src/lib/chat-search'

export interface WorkspaceFileHit {
  /** 绝对路径（预览用） */
  path: string
  /** 相对根目录的逻辑路径（展示用） */
  relativePath: string
  /** 命中所在行号（1 起） */
  line: number
  excerpt: string
  matchIndex: number
}

export interface WorkspaceSearchOptions {
  root: string
  query: string
  limit?: number
}

const MAX_ENTRIES = 6000
const MAX_FILE_BYTES = 512 * 1024
const MAX_RESULTS = 200
const MAX_DURATION_MS = 4000

const SKIPPED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage',
  '.next', '.turbo', '.cache', 'release', 'release-out', 'dist-electron', 'dist-webui',
])

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.jsonc', '.md', '.mdx', '.txt',
  '.css', '.scss', '.less', '.html', '.htm', '.vue', '.svelte', '.py', '.rb', '.go', '.rs',
  '.java', '.kt', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php', '.sh', '.bash',
  '.zsh', '.ps1', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.env', '.sql', '.graphql',
  '.proto', '.xml', '.csv', '.log', '.lock', '.gitignore', '.editorconfig',
])

function isTextFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  if (ext) return TEXT_EXTENSIONS.has(ext)
  return path.basename(filePath).startsWith('.')
}

/** 命中行号（1 起）与该行文本 */
function firstMatchLine(content: string, query: string): { line: number; text: string } | null {
  const lowerContent = content.toLowerCase()
  const index = lowerContent.indexOf(query.toLowerCase())
  if (index < 0) return null
  const before = content.slice(0, index)
  const line = before.split('\n').length
  const lineStart = before.lastIndexOf('\n') + 1
  const lineEnd = content.indexOf('\n', index)
  return { line, text: content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd) }
}

export async function searchWorkspaceFiles(options: WorkspaceSearchOptions): Promise<WorkspaceFileHit[]> {
  const query = normalizeQuery(options.query)
  if (!query) return []
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 40) || 40, 1), MAX_RESULTS)

  let root: string
  try {
    root = await fs.promises.realpath(options.root)
  } catch {
    return []
  }
  const stat = await fs.promises.stat(root).catch(() => null)
  if (!stat?.isDirectory()) return []

  const hits: WorkspaceFileHit[] = []
  const startedAt = Date.now()
  let entries = 0
  const queue: string[] = [root]

  while (queue.length > 0 && hits.length < limit && entries < MAX_ENTRIES && Date.now() - startedAt < MAX_DURATION_MS) {
    const dir = queue.shift()!
    let children: fs.Dirent[]
    try {
      children = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (hits.length >= limit || entries >= MAX_ENTRIES || Date.now() - startedAt >= MAX_DURATION_MS) break
      entries += 1
      const full = path.join(dir, child.name)
      if (child.isSymbolicLink()) continue
      if (child.isDirectory()) {
        if (!SKIPPED_DIRS.has(child.name)) queue.push(full)
        continue
      }
      if (!child.isFile() || !isTextFile(full)) continue
      let content: string
      try {
        const fileStat = await fs.promises.stat(full)
        if (fileStat.size > MAX_FILE_BYTES) continue
        content = await fs.promises.readFile(full, 'utf-8')
      } catch {
        continue
      }
      if (content.includes('\u0000')) continue
      const match = firstMatchLine(content, query)
      if (!match) continue
      const excerpt = buildExcerpt(match.text, query)
      if (!excerpt) continue
      // 再次确认真实路径仍在根内（目录可能被并发替换成链接）
      const resolved = await fs.promises.realpath(full).catch(() => null)
      if (!resolved || !resolved.startsWith(root)) continue
      hits.push({
        path: resolved,
        relativePath: path.relative(root, resolved).split(path.sep).join('/'),
        line: match.line,
        excerpt: excerpt.excerpt,
        matchIndex: excerpt.matchIndex,
      })
    }
  }
  return hits
}
