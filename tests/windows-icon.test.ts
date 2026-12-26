import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('Windows 任务栏图标包含常用尺寸，目录与每一层 PNG 的实际宽高一致', () => {
  const ico = readFileSync(new URL('../build/icon.ico', import.meta.url))
  expect(ico.readUInt16LE(2)).toBe(1)
  const sizes = []
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const entry = 6 + i * 16
    const size = ico[entry] || 256
    const offset = ico.readUInt32LE(entry + 12)
    expect(ico[entry + 1] || 256).toBe(size)
    expect(offset + ico.readUInt32LE(entry + 8)).toBeLessThanOrEqual(ico.length)
    expect(ico.toString('ascii', offset + 1, offset + 4)).toBe('PNG')
    expect(ico.readUInt32BE(offset + 16)).toBe(size)
    expect(ico.readUInt32BE(offset + 20)).toBe(size)
    sizes.push(size)
  }
  expect(sizes).toEqual(expect.arrayContaining([16, 24, 32, 48, 256]))
})
