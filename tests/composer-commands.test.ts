import { describe, expect, it } from 'vitest'
import { getComposerCommandToken, removeComposerCommandToken, searchComposerCommands } from '../src/lib/composer-commands'

describe('composer command token', () => {
  it('recognizes trigger-only tokens and non-English names', () => {
    expect(getComposerCommandToken('/', 1)).toEqual({ trigger: '/', query: '', text: '/', start: 0, end: 1 })
    expect(getComposerCommandToken('草稿 $文档', 6)).toMatchObject({ trigger: '$', query: '文档', text: '$文档' })
  })

  it('filters before the caret and removes only the entire active token', () => {
    const draft = 'keep /docx and finish $pdf'
    const token = getComposerCommandToken(draft, 'keep /do'.length)
    expect(token).toEqual({ trigger: '/', query: 'do', text: '/docx', start: 5, end: 10 })
    expect(removeComposerCommandToken(draft, token!)).toBe('keep  and finish $pdf')
  })

  it('preserves drafts when the token moved or changed under the menu', () => {
    const token = getComposerCommandToken('/docx keep', 5)!
    expect(removeComposerCommandToken('new /docx keep', token)).toBe('new /docx keep')
    expect(removeComposerCommandToken('/docx-new keep', token)).toBe('/docx-new keep')
  })

  it('leaves command arguments, paths, URLs and selections to the composer', () => {
    for (const content of ['/goal ', '/goal complete the draft', '/src/app.tsx', 'visit https://example.com', 'test$docx']) {
      expect(getComposerCommandToken(content, content.length)).toBeNull()
    }
    expect(getComposerCommandToken('/docx', 1, 5)).toBeNull()
  })
})

describe('composer command search', () => {
  const command = { id: 'plan', label: '计划', aliases: ['Plan'], description: 'Plan work before updating a document' }
  const skill = { id: 'builtin-docx', label: '文档编辑', aliases: ['docx'], description: 'Edit Word documents' }
  const related = { id: 'docx-style-check', label: 'Style check', aliases: [], description: 'Check document formatting' }
  const items = [command, related, skill]

  it('finds localized labels, slugs, aliases, and descriptions', () => {
    expect(searchComposerCommands(items, '计划')).toEqual([command])
    expect(searchComposerCommands(items, 'document word')).toEqual([skill])
    expect(searchComposerCommands(items, 'formatting')).toEqual([related])
  })

  it('ranks exact names and slugs above prefix and description matches', () => {
    expect(searchComposerCommands(items, '  $DOCX  ')).toEqual([skill, related])
    expect(searchComposerCommands(items, 'doc')).toEqual([related, skill, command])
    expect(searchComposerCommands(items, '  ')).toEqual(items)
  })
})
