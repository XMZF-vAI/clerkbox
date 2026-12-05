import { describe, it, expect, beforeEach } from 'vitest'
import * as fs from 'fs'
import { useWorkbenchStore } from '../src/stores/workbench-store'

/**
 * 工作台「＋」菜单的可达性守卫。
 *
 * 由来：会话目录面板曾只加了 store 动作与渲染分支，却漏了 openByKind 里的分支，
 * 于是点菜单项会静默落到 else 分支去开浏览器 —— tsc 不会报错，只有真机点一次才看得见。
 * 这里锁两件事：openOutline 真的开出 outline 标签；菜单里每个 kind 在 openByKind 里都有分支。
 */

const reset = (): void => {
  useWorkbenchStore.setState({ slices: {}, boundSessionId: null })
}

beforeEach(reset)

describe('会话目录面板', () => {
  it('openOutline 打开单例 outline 标签并聚焦', () => {
    const store = useWorkbenchStore.getState()
    store.bindSession('s1')
    store.openOutline()
    expect(useWorkbenchStore.getState().tabs).toEqual([{ id: 'outline', kind: 'outline' }])
    expect(useWorkbenchStore.getState().activeTabId).toBe('outline')
    expect(useWorkbenchStore.getState().visible).toBe(true)

    // 再次打开不产生第二个标签
    store.openOutline()
    expect(useWorkbenchStore.getState().tabs).toHaveLength(1)
  })

  it('按会话隔离：另一个会话自己开一份', () => {
    const store = useWorkbenchStore.getState()
    store.bindSession('s1')
    store.openOutline()
    store.bindSession('s2')
    expect(useWorkbenchStore.getState().tabs).toEqual([])
    store.openOutline()
    expect(useWorkbenchStore.getState().tabs).toEqual([{ id: 'outline', kind: 'outline' }])
  })
})

describe('「＋」菜单每一项都有对应分支', () => {
  const source = fs.readFileSync(new URL('../src/components/workbench/WorkbenchPanel.tsx', import.meta.url), 'utf-8')

  it('菜单项与 openByKind 分支一一对应（漏一条就会静默开到浏览器）', () => {
    const entriesBlock = source.slice(source.indexOf('const MENU_ENTRIES'), source.indexOf('const KIND_ICON'))
    const kinds = [...entriesBlock.matchAll(/kind:\s*'([a-z-]+)'/g)].map((match) => match[1])
    expect(kinds.length).toBeGreaterThan(0)

    const openByKind = source.slice(source.indexOf('const openByKind'), source.indexOf('const openByKind') + 600)
    // browser 是 openByKind 的 else 兜底（它本来就没有专属动作），其余每一项都必须有显式分支
    for (const kind of kinds.filter((kind) => kind !== 'browser')) {
      expect(openByKind, `菜单项 ${kind} 在 openByKind 里没有分支`).toContain(`kind === '${kind}'`)
    }
    expect(openByKind).toContain('else openBrowser()')
  })
})
