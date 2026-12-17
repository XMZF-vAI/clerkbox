import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import SkillIcon from '../src/components/chat/SkillIcon'

it('uses a line icon for both installed built-in skills and their legacy message snapshots', () => {
  for (const icon of ['', '📄']) {
    const markup = renderToStaticMarkup(createElement(SkillIcon, { skillId: 'global-clerkbox-docx', icon, size: 11 }))
    expect(markup).toContain('<svg')
    expect(markup).not.toContain('📄')
  }
})

it.each([
  ['global-clerkbox-code', undefined],
  ['global-clerkbox-word-docx', ''],
  ['global-claude-officecli', '⚡'],
  ['custom-imported-skill', '⚡️'],
  ['global-clerkbox-docx', '⚡︎'],
] as const)('uses a line icon for %s with a missing or legacy default icon', (skillId, icon) => {
  const markup = renderToStaticMarkup(createElement(SkillIcon, { skillId, icon, size: 16 }))
  expect(markup).toContain('<svg')
  expect(markup).not.toContain('⚡')
})

it('preserves a project skill icon even if its slug and icon match a built-in skill', () => {
  const markup = renderToStaticMarkup(createElement(SkillIcon, { skillId: 'project-clerkbox-docx', icon: '📄', size: 11 }))
  expect(markup).toContain('📄')
  expect(markup).not.toContain('<svg')
})
