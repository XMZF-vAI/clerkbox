/** 可重试的 HTTP 状态码（瞬时故障，退避重试） */
const RETRYABLE_CODES = [408, 429, 500, 502, 503, 504]

/** 上下文溢出类错误（重试无用，必须压缩后重放） */
const CONTEXT_OVERFLOW_PATTERN =
  /context length|prompt is too long|too many tokens|maximum context|context_length_exceeded|request too large|exceed[s]? the (maximum )?context|context window/i

/** 配额/计费类错误（重试无用，直接失败提示用户） */
const NON_RETRYABLE_QUOTA_PATTERN =
  /insufficient_quota|quota[_ -]exceeded|out of budget|billing|insufficient balance|payment required|credit.*(exhaust|expired)/i

/** 判断错误是否属于「上下文溢出」——触发强制压缩恢复链而非重试。 */
export function isContextOverflowError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false
  const msg = err instanceof Error ? err.message : String(err)
  return CONTEXT_OVERFLOW_PATTERN.test(msg)
}

/** 判断错误是否属于「瞬时、值得重试」的类型（429/502/超时/网络中断等）。
 *  溢出与配额/计费类错误明确不可重试——前者要压缩，后者要用户处理。 */
export function isRetryableError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false
  const msg = err instanceof Error ? err.message : String(err)
  if (CONTEXT_OVERFLOW_PATTERN.test(msg)) return false
  if (NON_RETRYABLE_QUOTA_PATTERN.test(msg)) return false
  const status = /^(?:API Error|HTTP)\s+(\d{3})\b/i.exec(msg)
  if (status) return RETRYABLE_CODES.includes(Number(status[1]))
  // 网络 / 超时 / 连接类
  if (/timeout|abort|network|fetch failed|ECONNRESET|socket hang up|ENOTFOUND/i.test(msg)) return true
  // HTTP 状态码（API Error 429 / HTTP 502 等）
  const m = msg.match(/API Error\s+(\d+)/i) || msg.match(/HTTP\s+(\d+)/i)
  if (m && RETRYABLE_CODES.includes(Number(m[1]))) return true
  return false
}

/** 从错误消息提取服务端指定的重试延迟（毫秒）。
 *  错误文本格式由传输层统一生成："API Error 429 (retry after 8000ms): ..." */
export function extractRetryAfterMs(err: unknown): number | null {
  const msg = err instanceof Error ? err.message : String(err)
  const m = msg.match(/retry after (\d+)ms/i)
  if (!m) return null
  const v = Number(m[1])
  // 上限 60s：服务端要求等更久说明不是瞬时抖动，交给用户决定
  return Number.isFinite(v) && v > 0 ? Math.min(v, 60_000) : null
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 带指数退避的重试：最多 retries 次，间隔按 baseDelayMs 倍增（低增）。
 * 默认间隔 1s → 2s → 4s → 8s → 16s，乘 (1 - random*0.25) 随机抖动防惊群。
 * 服务端通过 Retry-After 头明确指定延迟时（getRetryAfterMs）优先遵循，不加抖动。
 * shouldRetry 返回 false 时立即抛出不再重试。
 * onRetry 在每次「将要重试」时调用（已确定可重试、等待退避前），可用来更新 UI 提示。
 */
export async function runWithRetry<T>(
  fn: () => Promise<T>,
  opts: {
    retries?: number
    signal?: AbortSignal
    baseDelayMs?: number
    shouldRetry?: (err: unknown) => boolean
    getRetryAfterMs?: (err: unknown) => number | null
    onRetry?: (attempt: number, delayMs: number, err: unknown) => void
  } = {}
): Promise<T> {
  const { retries = 5, baseDelayMs = 1000, shouldRetry = () => true, getRetryAfterMs, onRetry, signal } = opts
  let attempt = 0
  for (;;) {
    signal?.throwIfAborted()
    try {
      return await fn()
    } catch (err) {
      attempt++
      if (attempt > retries || !shouldRetry(err)) throw err
      const serverDelay = getRetryAfterMs?.(err) ?? null
      const delay = serverDelay ?? baseDelayMs * 2 ** (attempt - 1) * (1 - Math.random() * 0.25)
      onRetry?.(attempt, delay, err)
      await sleep(delay, signal)
    }
  }
}
