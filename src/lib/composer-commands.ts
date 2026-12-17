export type ComposerCommandTrigger = '/' | '$'

export interface ComposerCommandToken {
  trigger: ComposerCommandTrigger
  query: string
  text: string
  start: number
  end: number
}

export function getComposerCommandToken(content: string, start: number, end = start): ComposerCommandToken | null {
  if (start !== end) return null
  const prefix = /(?:^|\s)([/$])([\p{L}\p{M}\p{N}_-]*)$/u.exec(content.slice(0, start))
  if (!prefix) return null

  const suffix = /^\S*/.exec(content.slice(start))?.[0] ?? ''
  if (!/^[\p{L}\p{M}\p{N}_-]*$/u.test(suffix)) return null

  const [, trigger, query] = prefix
  return {
    trigger: trigger as ComposerCommandTrigger,
    query,
    text: `${trigger}${query}${suffix}`,
    start: start - query.length - 1,
    end: start + suffix.length,
  }
}

export function removeComposerCommandToken(content: string, token: ComposerCommandToken): string {
  const current = getComposerCommandToken(content, token.end)
  if (!current || current.start !== token.start || current.text !== token.text) return content
  return content.slice(0, token.start) + content.slice(token.end)
}

interface ComposerCommandSearchItem {
  id: string
  label: string
  description: string
  aliases: string[]
}

export function searchComposerCommands<T extends ComposerCommandSearchItem>(items: T[], search: string): T[] {
  const query = search.trim().replace(/^[/$]/, '').trim().toLowerCase()
  if (!query) return items

  const terms = query.split(/\s+/)
  return items.flatMap((item) => {
    const names = [item.id, item.label, ...item.aliases].map((value) => value.toLowerCase())
    const description = item.description.toLowerCase()
    if (names.includes(query)) return [{ item, rank: 0 }]
    if (names.some((value) => value.startsWith(query))) return [{ item, rank: 1 }]
    if (names.some((value) => value.includes(query))) return [{ item, rank: 2 }]
    if (description.includes(query)) return [{ item, rank: 3 }]
    if (terms.every((term) => description.includes(term) || names.some((value) => value.includes(term)))) {
      return [{ item, rank: 4 }]
    }
    return []
  }).sort((a, b) => a.rank - b.rank).map(({ item }) => item)
}
