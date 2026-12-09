import { describe, expect, it } from 'vitest'
import { redactSensitiveText } from '../src/lib/text-redaction'

describe('脱敏', () => {
  it('剥离本机路径、密钥与隐藏上下文，且幂等', () => {
    const raw = [
      'open C:\\Users\\me\\secret\\notes.txt and /home/me/a.txt and \\\\srv\\docs\\x',
      'key sk-abcdefghijklmnopqrstuvwx and api_key: supersecretvalue',
      '<system-reminder>internal context</system-reminder>tail',
    ].join('\n')
    const once = redactSensitiveText(raw)
    expect(once).toBe([
      'open [local-path] and [local-path] and [local-path]',
      'key [redacted-secret] and api_key: [redacted-secret]',
      'tail',
    ].join('\n'))
    expect(redactSensitiveText(once)).toBe(once)
  })
})
