/**
 * 分享访问令牌：生成、摘要、恒定时间比对。
 *
 * 只用 node:crypto，因此**只允许主进程与测试引用本模块**；渲染层需要的是
 * `src/lib/share-projection.ts`（纯字符串逻辑）与 `src/types/share.ts`（纯类型）。
 *
 * 令牌从不落盘：库里只存 sha256 摘要，原始令牌只在创建时回给所有者一次。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** 256 bit 随机令牌，hex 编码后固定 64 字符 */
export function createShareToken(): string {
  return randomBytes(32).toString('hex')
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 令牌的落盘形态：摘要，不是令牌本身 */
export function digestShareToken(token: string): string {
  return sha256Hex(token)
}

/**
 * 摘要比对：恒定时间。
 *
 * 摘要本身不是秘密，但它是对「持令牌者身份」的唯一判据；用 !== 会在首个不同字节处
 * 提前返回，理论上可被时序侧信道逐字节爆破。长度不等先短路（timingSafeEqual 要求等长，
 * 而长度固定为 64 位 hex，不是秘密）。
 */
export function shareTokenDigestMatches(candidateToken: string, expectedDigest: string): boolean {
  if (typeof candidateToken !== 'string' || !candidateToken) return false
  if (typeof expectedDigest !== 'string' || expectedDigest.length !== 64) return false
  const candidate = Buffer.from(digestShareToken(candidateToken), 'utf8')
  const expected = Buffer.from(expectedDigest, 'utf8')
  if (candidate.length !== expected.length) return false
  try {
    return timingSafeEqual(candidate, expected)
  } catch {
    return false
  }
}
