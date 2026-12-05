/**
 * 全局快捷键钩子：消费 commands.ts 唯一事实源（默认值 + 用户改键的合并结果）。
 *
 * 细节：
 * - IME 组合输入期间（isComposing / keyCode 229）不触发，避免中文输入误命中
 * - 重复 keydown 不触发：按住不放只应执行一次
 * - 命令面板打开时只响应「关闭面板」自身（Ctrl/Cmd+K），其余按键交给面板处理
 * - scope=global 的绑定不在这里处理：由主进程 globalShortcut 触发后回调 runCommandById
 */
import { useEffect, useMemo } from 'react'
import { currentCommands, resolveCommands, shortcutMatches, type CommandDef } from '../lib/commands'
import { scopeAllows } from '../lib/shortcuts'
import { syncGlobalShortcuts, isShortcutRecording } from '../lib/shortcut-runtime'
import { ipc } from '../lib/ipc-client'
import { useSettingsStore } from '../stores/settings-store'
import { useUIStore } from '../stores/ui-store'

function runCommandById(commands: CommandDef[], commandId: string): void {
  const command = commands.find((candidate) => candidate.id === commandId)
  if (!command) return
  if (command.when && !command.when()) return
  command.run()
}

export function useGlobalShortcuts(): void {
  // 订阅改键表：改键后既要让窗口监听用新键位，也要重新向主进程注册系统级绑定
  const overrides = useSettingsStore((s) => s.shortcutOverrides)
  const commands = useMemo(() => resolveCommands(overrides), [overrides])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.repeat) return
      // 设置页正在录键：这次按键属于新绑定，不能先触发任何已有命令
      if (isShortcutRecording()) return
      const active = (document.activeElement ?? null) as HTMLElement | null

      const paletteOpen = useUIStore.getState().commandPaletteOpen
      for (const command of commands) {
        const shortcut = command.shortcut
        if (!shortcut || !shortcutMatches(event, shortcut)) continue
        if (paletteOpen && command.id !== 'palette.open') return
        if (!scopeAllows(shortcut.scope, active)) continue
        // 命中键位但被 when() 拦下：继续看后面的命令，别让一条 gating 掉的命令
        // 吞掉共享同一键位的其它命令（return 会让后者永远没机会）
        if (command.when && !command.when()) continue
        event.preventDefault()
        command.run()
        return
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [commands])

  useEffect(() => {
    const latest = () => currentCommands()
    void syncGlobalShortcuts(commands)
    const unsubscribe = ipc.onGlobalShortcut((commandId) => runCommandById(latest(), commandId))
    return () => {
      unsubscribe()
      // 卸载时把系统级绑定全部让出来，避免热更新/重挂载后主进程仍占着组合键
      void syncGlobalShortcuts([])
    }
  }, [commands])
}
