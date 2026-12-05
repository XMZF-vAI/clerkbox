/**
 * 快捷键的纯逻辑层：绑定归一化、命中判定、展示文案、冲突检测、作用域与 Electron 加速键转换。
 *
 * 不碰 store、不碰事件源（命中判定只吃一个普通事件对象），因此渲染层、主进程与 node 单测
 * 共用同一份判定 —— 命令面板显示的键位与钩子实际认的键位不会漂移成两套。
 */

/** 作用域：窗口内 / 输入框 / 编辑器 / 系统全局（由主进程 globalShortcut 注册） */
export type ShortcutScope = 'window' | 'input' | 'editor' | 'global'

export interface ShortcutBinding {
  /** KeyboardEvent.key 的小写形式（如 'k'、','、'f2'） */
  key: string
  /** 主修饰键：Windows/Linux = Ctrl，macOS = Cmd。默认 true */
  mod?: boolean
  shift?: boolean
  alt?: boolean
  /** 默认 window */
  scope?: ShortcutScope
}

/** 覆盖值：绑定对象 = 改键；null = 用户主动清除（不再触发）；undefined = 用默认 */
export type ShortcutOverride = ShortcutBinding | null

export type ShortcutProblem = 'reserved' | 'needs-modifier' | 'unsupported-key'

/** 事件最小面：命中判定只需要这几个字段，测试里可以直接造对象 */
export interface ShortcutEventLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
}

/** 焦点最小面：作用域判定只需要标签名与 contentEditable */
export interface FocusLike {
  tagName?: string
  isContentEditable?: boolean
}

const FUNCTION_KEY = /^f([1-9]|1[0-2])$/

/**
 * 永远不参与绑定的键：退出/取消/焦点与编辑控制必须保留原有优先级。
 * 录键时遇到它们直接拒绝，而不是绑上去之后跟对话框抢 Escape。
 */
const RESERVED_KEYS = new Set([
  'escape', 'tab', 'enter', 'backspace', 'delete', 'insert', 'capslock', 'contextmenu',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
  'home', 'end', 'pageup', 'pagedown', 'space',
])

/** 只按下修饰键本身：录键时继续等真正的键 */
const MODIFIER_KEYS = new Set(['control', 'shift', 'alt', 'meta', 'os', 'altgraph', 'fn', 'hyper', 'super'])

export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(normalizeShortcutKey(key))
}

export function normalizeShortcutKey(key: string): string {
  return key === ' ' ? 'space' : key.toLowerCase()
}

/** 可绑定的键：单字符（字母/数字/标点）或 F1–F12 */
export function isSupportedShortcutKey(key: string): boolean {
  const normalized = normalizeShortcutKey(key)
  if (!normalized || normalized === 'unidentified' || normalized === 'dead' || normalized === 'process') return false
  return FUNCTION_KEY.test(normalized) || normalized.length === 1
}

/** 归一化签名：冲突检测与去重的唯一依据（与平台无关） */
export function shortcutSignature(binding: ShortcutBinding): string {
  const key = normalizeShortcutKey(binding.key)
  return `${binding.mod === false ? '' : 'mod+'}${binding.alt ? 'alt+' : ''}${binding.shift ? 'shift+' : ''}${key}`
}

export function isReservedKey(key: string): boolean {
  return RESERVED_KEYS.has(normalizeShortcutKey(key))
}

/** 录键结果校验：null = 可用 */
export function validateShortcut(binding: ShortcutBinding): ShortcutProblem | null {
  const key = normalizeShortcutKey(binding.key)
  if (isReservedKey(key)) return 'reserved'
  if (!isSupportedShortcutKey(key)) return 'unsupported-key'
  // 不带主修饰键时只放行功能键：否则绑到字母/数字上会直接抢走打字
  if (binding.mod === false && !FUNCTION_KEY.test(key)) return 'needs-modifier'
  return null
}

/**
 * 事件是否命中绑定。
 *
 * 非主修饰键（mac 上的 Ctrl、Windows 上的 Win）一律不命中：同一组合在两个平台会被解释成
 * 不同的命令，宁可整体不触发，也不要在某个平台意外触发。
 */
export function shortcutMatches(event: ShortcutEventLike, binding: ShortcutBinding, isMac: boolean): boolean {
  const primary = isMac ? event.metaKey : event.ctrlKey
  const other = isMac ? event.ctrlKey : event.metaKey
  if (other) return false
  if (primary !== (binding.mod !== false)) return false
  if (!!binding.shift !== event.shiftKey) return false
  if (!!binding.alt !== event.altKey) return false
  return normalizeShortcutKey(event.key) === normalizeShortcutKey(binding.key)
}

function keyLabel(key: string): string {
  const normalized = normalizeShortcutKey(key)
  if (normalized === 'space') return 'Space'
  return normalized.toUpperCase()
}

/** 展示文案（mac 用符号，其余用 Ctrl+ 前缀） */
export function formatShortcut(binding: ShortcutBinding, isMac: boolean): string {
  const label = keyLabel(binding.key)
  const hasMod = binding.mod !== false
  if (isMac) {
    return `${binding.alt ? '⌥' : ''}${binding.shift ? '⇧' : ''}${hasMod ? '⌘' : ''}${label}`
  }
  const parts: string[] = []
  if (hasMod) parts.push('Ctrl')
  if (binding.alt) parts.push('Alt')
  if (binding.shift) parts.push('Shift')
  parts.push(label)
  return parts.join('+')
}

/**
 * 作用域是否允许在当前焦点下触发。
 * global 返回 false：系统级绑定由主进程注册并回调，窗口监听器必须让路，否则同一次按键触发两次。
 */
export function scopeAllows(scope: ShortcutScope | undefined, active: FocusLike | null): boolean {
  switch (scope) {
    case 'global':
      return false
    case 'input':
      return !!active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
    case 'editor':
      return !!active && (active.tagName === 'TEXTAREA' || active.isContentEditable === true)
    default:
      return true
  }
}

/** 同一组合键绑到多个命令：返回 id → 与之冲突的其它 id（无冲突的 id 不出现） */
export function findShortcutConflicts(entries: Array<{ id: string; shortcut?: ShortcutBinding }>): Map<string, string[]> {
  const bySignature = new Map<string, string[]>()
  for (const entry of entries) {
    if (!entry.shortcut) continue
    const signature = shortcutSignature(entry.shortcut)
    const bucket = bySignature.get(signature)
    if (bucket) bucket.push(entry.id)
    else bySignature.set(signature, [entry.id])
  }
  const conflicts = new Map<string, string[]>()
  for (const ids of bySignature.values()) {
    if (ids.length < 2) continue
    for (const id of ids) conflicts.set(id, ids.filter((other) => other !== id))
  }
  return conflicts
}

/** Electron 加速键；不可绑定的键返回 null（调用方据此跳过注册） */
export function toAccelerator(binding: ShortcutBinding): string | null {
  const key = normalizeShortcutKey(binding.key)
  if (validateShortcut(binding)) return null
  const parts: string[] = []
  if (binding.mod !== false) parts.push('CommandOrControl')
  if (binding.alt) parts.push('Alt')
  if (binding.shift) parts.push('Shift')
  parts.push(keyLabel(key))
  return parts.join('+')
}

/**
 * 清洗持久化里的改键表：形状不对、键不可绑定的一律丢弃（回落到默认），
 * 避免旧配置或被手改过的 localStorage 让一个永远不触发的绑定占着位置。
 */
export function sanitizeShortcutOverrides(raw: unknown): Record<string, ShortcutOverride> {
  const out: Record<string, ShortcutOverride> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof id !== 'string' || !id || id.length > 64) continue
    if (value === null) {
      out[id] = null
      continue
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const candidate = value as Partial<ShortcutBinding>
    if (typeof candidate.key !== 'string' || !candidate.key) continue
    const scope: ShortcutScope =
      candidate.scope === 'input' || candidate.scope === 'editor' || candidate.scope === 'global'
        ? candidate.scope
        : 'window'
    const binding: ShortcutBinding = {
      key: normalizeShortcutKey(candidate.key),
      mod: candidate.mod !== false,
      shift: candidate.shift === true,
      alt: candidate.alt === true,
      scope,
    }
    if (validateShortcut(binding)) continue
    out[id] = binding
  }
  return out
}
