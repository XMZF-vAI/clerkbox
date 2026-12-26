import { describe, expect, it } from 'vitest'
import {
  SYSTEM_PROMPT,
  CLERKBOX_PROMPT,
  PLAN_MODE_PROMPT,
  SPEC_MODE_PROMPT,
  GOAL_MODE_PROMPT,
  GOAL_EVALUATOR_PROMPT,
} from '../src/lib/prompts'

// 装饰性 emoji 区间（不含技能目录本身用来表示置顶状态的功能标记 ⚡）
const DECORATIVE_EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]\u{FE0F}?/gu

function stripPinnedMarker(text: string): string {
  return text.replace(/⚡/g, '')
}

describe('default system prompts', () => {
  it('正文为英文且不含装饰性 emoji', () => {
    const all = [
      SYSTEM_PROMPT,
      CLERKBOX_PROMPT,
      PLAN_MODE_PROMPT,
      SPEC_MODE_PROMPT,
      GOAL_MODE_PROMPT,
      GOAL_EVALUATOR_PROMPT,
    ]
    for (const prompt of all) {
      const cleaned = stripPinnedMarker(prompt)
      expect(cleaned.match(DECORATIVE_EMOJI)).toBeNull()
      // 不应混入中日韩字符正文（代码注释不受影响）
      expect(cleaned).not.toMatch(/[぀-ヿ一-鿿]/)
    }
  })

  it('保留关键协议标记与运行时工具约束', () => {
    expect(SYSTEM_PROMPT).toContain('## Environment')
    expect(SYSTEM_PROMPT).toContain('sh/bash/zsh')
    expect(SYSTEM_PROMPT).toContain('file_path:line_number')
    expect(SYSTEM_PROMPT).not.toContain('≤25')
    expect(SYSTEM_PROMPT).not.toContain('≤100')

    expect(CLERKBOX_PROMPT).toContain('.clerkbox')
    expect(CLERKBOX_PROMPT).toContain('/goal clear')

    expect(PLAN_MODE_PROMPT).toContain('<proposed_plan>')
    expect(SPEC_MODE_PROMPT).toContain('[SPEC_COMPLETE]')
    expect(SPEC_MODE_PROMPT).toContain('checklist.md')
    expect(GOAL_MODE_PROMPT).toContain('[GOAL_COMPLETE]')
    expect(GOAL_EVALUATOR_PROMPT).toContain('"in_progress"')
    expect(GOAL_EVALUATOR_PROMPT).toContain('"achieved"')
    expect(GOAL_EVALUATOR_PROMPT).toContain('"impossible"')
  })
})
