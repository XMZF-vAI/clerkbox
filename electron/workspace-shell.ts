/**
 * 目标无关的 shell 解析与输出解码。
 *
 * 从 command-tasks.ts 抽出：工作区后端（本地 / WSL / SSH）都要用同一套「按平台选 shell、
 * 按 argv 数组拉起」的规则，两处各写一份必然漂移。command-tasks.ts 仍然 re-export 这两个
 * 函数，既有调用方与单测不受影响。
 */
import { decode } from 'iconv-lite'

/**
 * 本机命令输出解码：UTF-8 里出现替换字符就退回 GBK（Windows 中文控制台的常见形态）。
 * 远端目标**不**走这条兜底——见 workspace-target.ts 的 decodeTargetText。
 */
export function decodeCommandOutput(buffer: Buffer): { text: string; fallbackUsed: boolean } {
  const text = buffer.toString('utf8')
  if (text.includes('\uFFFD')) return { text: decode(buffer, 'gbk'), fallbackUsed: true }
  return { text, fallbackUsed: false }
}

/** 按宿主平台把命令交给对应 shell；一律 argv 数组，绝不拼 shell 字符串。 */
export function resolveCommandShell(command: string, shellType: string): { shellPath: string; shellArgs: string[] } | null {
  if (process.platform === 'win32') {
    if (shellType === 'powershell') {
      const shellCommand = `& { [Console]::OutputEncoding=[Text.Encoding]::UTF8; chcp 65001 > $null; ${command} }`
      return { shellPath: 'powershell.exe', shellArgs: ['-NoProfile', '-Command', shellCommand] }
    }
    if (shellType === 'cmd') {
      return { shellPath: 'cmd.exe', shellArgs: ['/c', `chcp 65001 >nul 2>&1 && ${command}`] }
    }
    return null
  }

  // 老调用在 POSIX 上也可能传 cmd/powershell，继续使用 /bin/sh 处理。
  const shellPath = shellType === 'bash' ? '/bin/bash' : shellType === 'zsh' ? '/bin/zsh' : '/bin/sh'
  return { shellPath, shellArgs: ['-c', command] }
}
