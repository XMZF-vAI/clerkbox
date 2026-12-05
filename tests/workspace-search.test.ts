import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { searchWorkspaceFiles } from '../electron/workspace-search'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clerkbox-ws-search-'))
})

afterEach(() => {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* Windows 占用，忽略 */ }
})

function write(relative: string, content: string): string {
  const full = path.join(root, relative)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf-8')
  return full
}

describe('searchWorkspaceFiles', () => {
  it('命中返回逻辑路径、行号与摘录', async () => {
    write('src/a.ts', 'const a = 1\n// 纸箱状态在这里\nconst b = 2\n')
    const hits = await searchWorkspaceFiles({ root, query: '纸箱' })
    expect(hits).toHaveLength(1)
    expect(hits[0]!.relativePath).toBe('src/a.ts')
    expect(hits[0]!.line).toBe(2)
    expect(hits[0]!.excerpt).toContain('纸箱')
  })

  it('大小写不敏感', async () => {
    write('README.md', 'Hello PaperBox\n')
    const hits = await searchWorkspaceFiles({ root, query: 'paperbox' })
    expect(hits.map((h) => h.relativePath)).toEqual(['README.md'])
  })

  it('跳过 node_modules / .git 与二进制文件', async () => {
    write('node_modules/pkg/index.ts', '纸箱\n')
    write('.git/config', '纸箱\n')
    write('src/b.ts', '纸箱\n')
    write('assets/blob.bin', '纸箱\n')
    const hits = await searchWorkspaceFiles({ root, query: '纸箱' })
    expect(hits.map((h) => h.relativePath)).toEqual(['src/b.ts'])
  })

  it('不跟随符号链接逃出根目录', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'clerkbox-ws-outside-'))
    fs.writeFileSync(path.join(outside, 'secret.ts'), '纸箱密钥\n', 'utf-8')
    try {
      fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
    } catch {
      return // 当前平台不支持创建链接时跳过
    }
    const hits = await searchWorkspaceFiles({ root, query: '纸箱' })
    expect(hits).toEqual([])
    fs.rmSync(outside, { recursive: true, force: true })
  })

  it('空查询与不存在的根目录返回空', async () => {
    write('a.ts', '纸箱\n')
    expect(await searchWorkspaceFiles({ root, query: '  ' })).toEqual([])
    expect(await searchWorkspaceFiles({ root: path.join(root, 'nope'), query: '纸箱' })).toEqual([])
  })

  it('limit 生效', async () => {
    for (const name of ['a.ts', 'b.ts', 'c.ts']) write(name, '纸箱\n')
    const hits = await searchWorkspaceFiles({ root, query: '纸箱', limit: 2 })
    expect(hits).toHaveLength(2)
  })
})
