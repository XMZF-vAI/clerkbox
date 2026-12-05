/**
 * 工作区信任判定（纯函数）。会话钩子只有在「用户已同意 + 该工作目录已被信任」
 * 时才允许执行；信任清单由 store 持久化，这里只做比较。
 */
import { comparableFolderPath, isAbsolutePath } from './path-safety'

/** 可被信任的目录必须是非空绝对路径 */
export function isTrustableDirectory(dir: unknown): dir is string {
  return typeof dir === 'string' && dir.trim().length > 0 && isAbsolutePath(dir)
}

export function normalizeTrustedDirectory(dir: string): string {
  return comparableFolderPath(dir)
}

/** 精确匹配已信任目录（不做父目录继承：信任一个目录不等于信任它的所有上级） */
export function isTrustedDirectory(trusted: readonly string[], workingDir: string): boolean {
  if (!isTrustableDirectory(workingDir)) return false
  const target = normalizeTrustedDirectory(workingDir)
  return trusted.some((entry) => normalizeTrustedDirectory(entry) === target)
}

export function addTrustedDirectory(trusted: readonly string[], dir: string): string[] {
  if (!isTrustableDirectory(dir)) return [...trusted]
  if (isTrustedDirectory(trusted, dir)) return [...trusted]
  return [...trusted, dir]
}

export function removeTrustedDirectory(trusted: readonly string[], dir: string): string[] {
  const target = isTrustableDirectory(dir) ? normalizeTrustedDirectory(dir) : null
  if (!target) return [...trusted]
  return trusted.filter((entry) => normalizeTrustedDirectory(entry) !== target)
}
