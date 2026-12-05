import { describe, expect, it } from 'vitest'
import {
  findShortcutConflicts,
  formatShortcut,
  isModifierKey,
  isReservedKey,
  sanitizeShortcutOverrides,
  scopeAllows,
  shortcutMatches,
  shortcutSignature,
  toAccelerator,
  validateShortcut,
  type ShortcutBinding,
} from '../src/lib/shortcuts'
import { COMMANDS, resolveCommands } from '../src/lib/commands'

function keyEvent(init: { key: string; ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean }) {
  return {
    key: init.key,
    ctrlKey: init.ctrl ?? false,
    metaKey: init.meta ?? false,
    shiftKey: init.shift ?? false,
    altKey: init.alt ?? false,
  }
}

describe('validateShortcut', () => {
  it('退出与编辑控制键永远不可绑定', () => {
    for (const key of ['Escape', 'Tab', 'Enter', 'Backspace', 'ArrowUp', 'Home', ' ']) {
      expect(isReservedKey(key)).toBe(true)
      expect(validateShortcut({ key, mod: true })).toBe('reserved')
    }
  })

  it('字母必须带主修饰键，功能键可以单独绑定', () => {
    expect(validateShortcut({ key: 'k', mod: false })).toBe('needs-modifier')
    expect(validateShortcut({ key: 'k', mod: true })).toBeNull()
    expect(validateShortcut({ key: 'F2', mod: false })).toBeNull()
  })

  it('不可识别的键被拒绝', () => {
    expect(validateShortcut({ key: 'Unidentified', mod: true })).toBe('unsupported-key')
    expect(validateShortcut({ key: 'Dead', mod: true })).toBe('unsupported-key')
  })

  it('修饰键本身不算一次录键', () => {
    expect(isModifierKey('Control')).toBe(true)
    expect(isModifierKey('Shift')).toBe(true)
    expect(isModifierKey('k')).toBe(false)
  })
})

describe('shortcutMatches', () => {
  const binding: ShortcutBinding = { key: 'k' }

  it('按平台取主修饰键（Windows/Linux=Ctrl，mac=Cmd）', () => {
    expect(shortcutMatches(keyEvent({ key: 'k', ctrl: true }), binding, false)).toBe(true)
    expect(shortcutMatches(keyEvent({ key: 'k', meta: true }), binding, true)).toBe(true)
    expect(shortcutMatches(keyEvent({ key: 'k', ctrl: true }), binding, true)).toBe(false)
    expect(shortcutMatches(keyEvent({ key: 'k', meta: true }), binding, false)).toBe(false)
  })

  it('非主修饰键同时按下时不命中（避免跨平台解释不一致）', () => {
    expect(shortcutMatches(keyEvent({ key: 'k', ctrl: true, meta: true }), binding, false)).toBe(false)
    expect(shortcutMatches(keyEvent({ key: 'k', ctrl: true, meta: true }), binding, true)).toBe(false)
  })

  it('shift / alt 必须精确一致', () => {
    const shifted: ShortcutBinding = { key: 'l', shift: true }
    expect(shortcutMatches(keyEvent({ key: 'l', ctrl: true, shift: true }), shifted, false)).toBe(true)
    expect(shortcutMatches(keyEvent({ key: 'l', ctrl: true }), shifted, false)).toBe(false)
    expect(shortcutMatches(keyEvent({ key: 'l', ctrl: true, shift: true, alt: true }), shifted, false)).toBe(false)
  })

  it('mod: false 的绑定要求两个修饰键都没按', () => {
    const plain: ShortcutBinding = { key: 'f2', mod: false }
    expect(shortcutMatches(keyEvent({ key: 'F2' }), plain, false)).toBe(true)
    expect(shortcutMatches(keyEvent({ key: 'F2', ctrl: true }), plain, false)).toBe(false)
  })

  it('大小写不敏感（CapsLock 场景）', () => {
    expect(shortcutMatches(keyEvent({ key: 'K', ctrl: true }), binding, false)).toBe(true)
  })
})

describe('formatShortcut', () => {
  it('非 mac 用 Ctrl+ 前缀，mac 用符号', () => {
    expect(formatShortcut({ key: 'k' }, false)).toBe('Ctrl+K')
    expect(formatShortcut({ key: 'l', shift: true }, false)).toBe('Ctrl+Shift+L')
    expect(formatShortcut({ key: 'k' }, true)).toBe('⌘K')
    expect(formatShortcut({ key: 'l', shift: true }, true)).toBe('⇧⌘L')
  })

  it('不带主修饰键时不显示 Ctrl/⌘', () => {
    expect(formatShortcut({ key: 'f2', mod: false }, false)).toBe('F2')
    expect(formatShortcut({ key: 'f2', mod: false }, true)).toBe('F2')
  })
})

describe('scopeAllows', () => {
  it('window 无条件允许', () => {
    expect(scopeAllows('window', null)).toBe(true)
    expect(scopeAllows(undefined, { tagName: 'DIV' })).toBe(true)
  })

  it('input 只在输入框/文本域聚焦时允许', () => {
    expect(scopeAllows('input', { tagName: 'INPUT' })).toBe(true)
    expect(scopeAllows('input', { tagName: 'TEXTAREA' })).toBe(true)
    expect(scopeAllows('input', { tagName: 'DIV' })).toBe(false)
    expect(scopeAllows('input', null)).toBe(false)
  })

  it('editor 只在文本域或 contentEditable 聚焦时允许', () => {
    expect(scopeAllows('editor', { tagName: 'TEXTAREA' })).toBe(true)
    expect(scopeAllows('editor', { tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(scopeAllows('editor', { tagName: 'INPUT' })).toBe(false)
  })

  it('global 永远不由窗口监听器触发（主进程注册）', () => {
    expect(scopeAllows('global', { tagName: 'TEXTAREA' })).toBe(false)
  })
})

describe('findShortcutConflicts', () => {
  it('同一组合键（忽略作用域）视为冲突', () => {
    const conflicts = findShortcutConflicts([
      { id: 'a', shortcut: { key: 'k' } },
      { id: 'b', shortcut: { key: 'k', scope: 'input' } },
      { id: 'c', shortcut: { key: 'j' } },
      { id: 'd' },
    ])
    expect(conflicts.get('a')).toEqual(['b'])
    expect(conflicts.get('b')).toEqual(['a'])
    expect(conflicts.has('c')).toBe(false)
    expect(conflicts.has('d')).toBe(false)
  })

  it('签名把修饰键与键名归一化', () => {
    expect(shortcutSignature({ key: 'K', shift: true })).toBe('mod+shift+k')
    expect(shortcutSignature({ key: 'F2', mod: false })).toBe('f2')
    expect(shortcutSignature({ key: ' ', mod: false })).toBe('space')
  })
})

describe('toAccelerator', () => {
  it('可绑定的组合转成 Electron 加速键', () => {
    expect(toAccelerator({ key: 'k' })).toBe('CommandOrControl+K')
    expect(toAccelerator({ key: 'l', shift: true })).toBe('CommandOrControl+Shift+L')
    expect(toAccelerator({ key: 'v', alt: true })).toBe('CommandOrControl+Alt+V')
    expect(toAccelerator({ key: 'f2', mod: false })).toBe('F2')
  })

  it('不可绑定的键返回 null（调用方跳过注册）', () => {
    expect(toAccelerator({ key: 'Escape' })).toBeNull()
    expect(toAccelerator({ key: 'k', mod: false })).toBeNull()
  })
})

describe('sanitizeShortcutOverrides', () => {
  it('丢弃形状不对与不可绑定的条目，保留 null（用户清除）', () => {
    const table = sanitizeShortcutOverrides({
      'palette.open': { key: 'P', shift: true },
      'session.new': null,
      'sidebar.toggle': { key: 'Escape' },
      'theme.toggle': { key: 'k', mod: false },
      'bogus': 'nope',
      '': { key: 'k' },
    })
    expect(table['palette.open']).toEqual({ key: 'p', mod: true, shift: true, alt: false, scope: 'window' })
    expect(table['session.new']).toBeNull()
    expect(table['sidebar.toggle']).toBeUndefined()
    expect(table['theme.toggle']).toBeUndefined()
    expect(table['bogus']).toBeUndefined()
    expect(table['']).toBeUndefined()
  })

  it('非对象输入返回空表', () => {
    expect(sanitizeShortcutOverrides(null)).toEqual({})
    expect(sanitizeShortcutOverrides([])).toEqual({})
    expect(sanitizeShortcutOverrides('x')).toEqual({})
  })

  it('未知作用域回落 window', () => {
    const table = sanitizeShortcutOverrides({ 'palette.open': { key: 'k', scope: 'nope' as never } })
    expect(table['palette.open']).toMatchObject({ scope: 'window' })
  })
})

describe('resolveCommands', () => {
  it('无改键时返回默认命令表（同一份引用，行为不变）', () => {
    expect(resolveCommands(undefined)).toBe(COMMANDS)
    expect(resolveCommands({})).toBe(COMMANDS)
  })

  it('改键按命令 ID 覆盖默认值，null 表示清除键位', () => {
    const resolved = resolveCommands({ 'palette.open': { key: 'p', alt: true, scope: 'global' } })
    expect(resolved.find((c) => c.id === 'palette.open')?.shortcut).toMatchObject({ key: 'p', alt: true, scope: 'global' })
    expect(resolved.find((c) => c.id === 'session.new')?.shortcut).toEqual({ key: 'n' })
    const cleared = resolveCommands({ 'session.new': null })
    expect(cleared.find((c) => c.id === 'session.new')?.shortcut).toBeUndefined()
    // 命令本身仍在表里（面板仍可点）
    expect(cleared.find((c) => c.id === 'session.new')).toBeDefined()
  })

  it('未知命令 ID 与不可绑定的改键被忽略', () => {
    const resolved = resolveCommands({ 'nope.command': { key: 'k' }, 'palette.open': { key: 'Escape' } })
    expect(resolved.find((c) => c.id === 'palette.open')?.shortcut).toEqual({ key: 'k' })
    expect(resolved.some((c) => c.id === 'nope.command')).toBe(false)
  })

  it('默认命令表本身没有冲突', () => {
    expect(findShortcutConflicts(COMMANDS).size).toBe(0)
  })
})
