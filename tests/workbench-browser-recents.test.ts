import { describe, expect, it } from 'vitest'
import { committedBrowserPage, createBrowserRecentPages } from '../src/components/workbench/browser-recent-pages'

const page = (path: string) => `https://example.com/${path}`

describe('workbench browser recent pages', () => {
  it('uses committed main-frame navigation only', () => {
    const url = page('guide')
    expect(committedBrowserPage({ type: 'did-navigate', url })).toBe(url)
    expect(committedBrowserPage({ type: 'did-navigate-in-page', url, isMainFrame: true })).toBe(url)
    expect(committedBrowserPage({ type: 'did-navigate-in-page', url, isMainFrame: false })).toBeNull()
    expect(committedBrowserPage({ type: 'did-stop-loading', url })).toBeNull()
    expect(committedBrowserPage({ type: 'did-fail-load', url })).toBeNull()
    expect(committedBrowserPage({ type: 'did-navigate', url, httpResponseCode: 404 })).toBeNull()
  })

  it.each([
    'about:blank',
    'file:///C:/Users/test/private.html',
    'https://username:password@example.com/guide',
    page('search?q=private+search'),
    page('guide#access_token=private'),
    page('oauth/callback'),
    page('%74oken/private'),
    page('A7zEcwB3hJ9pD2mQ8vN1kF6s'),
    page('guide%3Ftoken%3Dprivate'),
  ])('does not store private or unsupported addresses: %s', (url) => {
    const store = createBrowserRecentPages()
    expect(committedBrowserPage({ type: 'did-navigate', url })).toBeNull()
    store.getState().record('first-chat', url)
    expect(store.getState().groups).toEqual([])
  })

  it('restores each chat separately and keeps removals after restart', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
    }
    const first = createBrowserRecentPages(storage).getState()
    first.record('first-chat', page('guide'))
    first.record('first-chat', page('projects'))
    first.record('second-chat', page('guide'))
    first.record('first-chat', page('guide'))

    const restored = createBrowserRecentPages(storage)
    expect(restored.getState().groups).toEqual([
      { sessionId: 'first-chat', urls: [page('guide'), page('projects')] },
      { sessionId: 'second-chat', urls: [page('guide')] },
    ])
    restored.getState().remove('first-chat', page('guide'))
    expect(createBrowserRecentPages(storage).getState().groups).toEqual([
      { sessionId: 'first-chat', urls: [page('projects')] },
      { sessionId: 'second-chat', urls: [page('guide')] },
    ])
  })

  it('bounds retention and keeps in-memory navigation when storage is unavailable', () => {
    const fail = (): never => { throw new Error('storage unavailable') }
    const store = createBrowserRecentPages({ getItem: fail, setItem: fail })
    for (let index = 0; index < 51; index++) store.getState().record(`chat-${index}`, page('guide'))
    for (let index = 0; index < 20; index++) store.getState().record('chat-50', page(`guide-${index}`))
    expect(store.getState().groups).toHaveLength(50)
    expect(store.getState().groups.at(-1)?.sessionId).toBe('chat-1')
    expect(store.getState().groups[0].urls).toHaveLength(20)
    expect(store.getState().groups[0].urls[0]).toBe(page('guide-19'))
    expect(store.getState().groups[0].urls).not.toContain(page('guide'))
  })
})
