/**
 * 快捷键设置：按命令 ID 录制/清除/恢复默认，并显式区分作用域。
 *
 * 录键期间整条全局钩子让路（setShortcutRecording），否则按下的组合键会先触发它绑定的命令；
 * Esc 保持「退出控制」语义 —— 录键时按它就是取消录制，而不是绑到 Escape 上。
 */
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Keyboard, RotateCcw } from 'lucide-react'
import { COMMANDS, formatShortcut, isMacPlatform, resetShortcutOverrides, resolveCommands, saveShortcutOverride } from '../../lib/commands'
import {
  findShortcutConflicts,
  isModifierKey,
  normalizeShortcutKey,
  validateShortcut,
  type ShortcutBinding,
  type ShortcutProblem,
  type ShortcutScope,
} from '../../lib/shortcuts'
import {
  getGlobalShortcutFailures,
  setShortcutRecording,
  subscribeGlobalShortcutFailures,
} from '../../lib/shortcut-runtime'
import { isWebUIMode } from '../../lib/ipc-client'
import { useSettingsStore } from '../../stores/settings-store'

const SCOPES: ShortcutScope[] = ['window', 'input', 'editor', 'global']

const PROBLEM_KEY: Record<ShortcutProblem, string> = {
  reserved: 'settings.shortcuts.reserved',
  'needs-modifier': 'settings.shortcuts.needsModifier',
  'unsupported-key': 'settings.shortcuts.unsupportedKey',
}

export default function ShortcutsSection() {
  const { t } = useTranslation()
  const overrides = useSettingsStore((s) => s.shortcutOverrides)
  const commands = useMemo(() => resolveCommands(overrides), [overrides])
  const conflicts = useMemo(() => findShortcutConflicts(commands), [commands])
  const failures = useSyncExternalStore(subscribeGlobalShortcutFailures, getGlobalShortcutFailures, getGlobalShortcutFailures)
  const [recordingId, setRecordingId] = useState<string | null>(null)
  const [error, setError] = useState<{ id: string; problem: ShortcutProblem } | null>(null)
  const selectId = useId()
  const desktop = !isWebUIMode
  const hasOverride = Object.keys(overrides ?? {}).length > 0

  // 录键期间全局钩子整体让路；组件卸载时也要复位，避免钩子被永久静音
  useEffect(() => {
    setShortcutRecording(recordingId !== null)
    return () => setShortcutRecording(false)
  }, [recordingId])

  useEffect(() => {
    if (!recordingId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopImmediatePropagation()
      const key = normalizeShortcutKey(event.key)
      // 退出控制优先：Esc 取消录制，绝不绑成 Escape
      if (key === 'escape') {
        setRecordingId(null)
        setError(null)
        return
      }
      if (isModifierKey(key)) return
      const current = commands.find((command) => command.id === recordingId)?.shortcut
      const binding: ShortcutBinding = {
        key,
        mod: isMacPlatform() ? event.metaKey : event.ctrlKey,
        shift: event.shiftKey,
        alt: event.altKey,
        scope: current?.scope ?? 'window',
      }
      const problem = validateShortcut(binding)
      if (problem) {
        setError({ id: recordingId, problem })
        return
      }
      setError(null)
      saveShortcutOverride(recordingId, binding)
      setRecordingId(null)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [commands, recordingId])

  const titleOf = (id: string) => {
    const command = COMMANDS.find((candidate) => candidate.id === id)
    return command ? t(command.titleKey) : id
  }

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Keyboard size={16} className="shrink-0 text-md-primary" aria-hidden />
          <h4 className="text-ui-sm font-semibold">{t('settings.shortcuts.title')}</h4>
          <button
            type="button"
            onClick={() => { resetShortcutOverrides(); setRecordingId(null); setError(null) }}
            disabled={!hasOverride}
            className="md-focus ml-auto inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs disabled:opacity-40"
          >
            <RotateCcw size={13} aria-hidden />
            {t('settings.shortcuts.restoreAll')}
          </button>
        </div>
        <p className="text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{t('settings.shortcuts.description')}</p>
        {!desktop && (
          <p className="text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{t('settings.shortcuts.globalUnavailable')}</p>
        )}
        {failures.length > 0 && (
          <ul className="space-y-1 rounded-md3-sm border border-md-error/30 px-3 py-2 text-ui-xs text-md-error">
            {failures.map((failure) => (
              <li key={`${failure.id}:${failure.accelerator}`}>
                {t('settings.shortcuts.registerFailed', { accelerator: failure.accelerator, reason: failure.reason })}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="divide-y divide-dark-onSurfaceVariant/10 rounded-md3-sm border border-dark-onSurfaceVariant/15">
        {commands.map((command) => {
          const shortcut = command.shortcut
          const recording = recordingId === command.id
          const overridden = !!overrides && command.id in overrides
          const conflicting = conflicts.get(command.id)
          const rowError = error?.id === command.id ? error.problem : null
          return (
            <div key={command.id} className="flex flex-col gap-2 px-4 py-3">
              <div className="flex flex-wrap items-center gap-3">
                <span className="min-w-0 flex-1">
                  <span className="block text-ui-sm font-medium">{t(command.titleKey)}</span>
                  {conflicting && (
                    <span className="mt-0.5 block text-ui-xs text-md-error">
                      {t('settings.shortcuts.conflict', { commands: conflicting.map(titleOf).join('、') })}
                    </span>
                  )}
                </span>
                <select
                  id={`${selectId}-${command.id}`}
                  aria-label={`${t('settings.shortcuts.scopeLabel')} · ${t(command.titleKey)}`}
                  value={shortcut?.scope ?? 'window'}
                  disabled={!shortcut}
                  onChange={(event) => {
                    if (!shortcut) return
                    saveShortcutOverride(command.id, { ...shortcut, scope: event.target.value as ShortcutScope })
                  }}
                  className="md-focus min-h-9 rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-2 text-ui-xs disabled:opacity-40"
                >
                  {SCOPES.map((scope) => (
                    <option key={scope} value={scope} disabled={scope === 'global' && !desktop}>
                      {t(`settings.shortcuts.scope.${scope}`)}
                    </option>
                  ))}
                </select>
                <kbd className="min-w-16 shrink-0 rounded-md3-xs border border-dark-onSurfaceVariant/20 px-2 py-1 text-center text-ui-xs">
                  {shortcut ? formatShortcut(shortcut) : t('settings.shortcuts.unbound')}
                </kbd>
                <button
                  type="button"
                  onClick={() => { setError(null); setRecordingId(recording ? null : command.id) }}
                  aria-pressed={recording}
                  className={`md-focus min-h-9 rounded-md3-sm border px-3 text-ui-xs ${recording ? 'border-md-primary text-md-primary' : 'border-dark-onSurfaceVariant/20'}`}
                >
                  {recording ? t('settings.shortcuts.recording') : t('settings.shortcuts.record')}
                </button>
                <button
                  type="button"
                  onClick={() => { saveShortcutOverride(command.id, null); setError(null) }}
                  disabled={!shortcut}
                  className="md-focus min-h-9 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs disabled:opacity-40"
                >
                  {t('settings.shortcuts.clear')}
                </button>
                <button
                  type="button"
                  onClick={() => { saveShortcutOverride(command.id, undefined); setError(null) }}
                  disabled={!overridden}
                  className="md-focus min-h-9 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs disabled:opacity-40"
                >
                  {t('settings.shortcuts.restore')}
                </button>
              </div>
              {rowError && (
                <p role="alert" className="text-ui-xs text-md-error">{t(PROBLEM_KEY[rowError])}</p>
              )}
            </div>
          )
        })}
      </section>
    </div>
  )
}
