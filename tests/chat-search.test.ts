import { describe, expect, it } from 'vitest'
import { buildExcerpt, findMatch, normalizeQuery } from '../src/lib/chat-search'

describe('normalizeQuery', () => {
  it('去首尾空白并折叠内部空白', () => {
    expect(normalizeQuery('  纸箱   状态  ')).toBe('纸箱 状态')
    expect(normalizeQuery('a\n\tb')).toBe('a b')
  })

  it('非字符串与空串归一为空', () => {
    expect(normalizeQuery(undefined)).toBe('')
    expect(normalizeQuery(42)).toBe('')
    expect(normalizeQuery('   ')).toBe('')
  })

  it('超长输入被截断而不是报错', () => {
    expect(normalizeQuery('x'.repeat(500)).length).toBe(120)
  })
})

describe('findMatch', () => {
  it('中文子串直接命中', () => {
    expect(findMatch('今天我们看看纸箱的状态', '纸箱')).toBe(6)
  })

  it('大小写不敏感（ASCII 折叠）', () => {
    expect(findMatch('Hello World', 'world')).toBe(6)
    expect(findMatch('hello', 'HELLO')).toBe(0)
  })

  it('不做分词：查询串必须整体出现', () => {
    expect(findMatch('纸箱 状态', '纸箱状态')).toBe(-1)
  })

  it('空查询不命中', () => {
    expect(findMatch('anything', '')).toBe(-1)
  })
})

describe('buildExcerpt', () => {
  it('命中时给出摘录与高亮起点', () => {
    const result = buildExcerpt('前缀前缀前缀纸箱后缀后缀后缀', '纸箱', 4)
    expect(result).not.toBeNull()
    expect(result!.excerpt).toContain('纸箱')
    expect(result!.excerpt.startsWith('…')).toBe(true)
    expect(result!.excerpt.endsWith('…')).toBe(true)
    expect(result!.excerpt.slice(result!.matchIndex, result!.matchIndex + 2)).toBe('纸箱')
  })

  it('命中在开头时不加前省略号', () => {
    const result = buildExcerpt('纸箱在这里', '纸箱', 10)
    expect(result!.excerpt.startsWith('纸箱')).toBe(true)
    expect(result!.matchIndex).toBe(0)
  })

  it('折叠换行，长文本不整段塞进结果', () => {
    const text = `${'a'.repeat(200)}\n纸箱\n${'b'.repeat(200)}`
    const result = buildExcerpt(text, '纸箱', 10)!
    expect(result.excerpt).not.toContain('\n')
    expect(result.excerpt.length).toBeLessThan(60)
  })

  it('未命中返回 null', () => {
    expect(buildExcerpt('没有目标', '纸箱')).toBeNull()
  })
})
