import { createStore } from 'zustand/vanilla'

const STORAGE_KEY = 'clerkbox-workbench-browser-recents-v1'
const MAX_PAGES = 20
const MAX_SESSIONS = 50
const MAX_URL_LENGTH = 512
const PRIVATE_PATH = /(?:^|[\/_\-.])(?:auth|oauth2?|callback|sso|saml|magic[-_]?link|invite|reset|token|password|secret|session|verify)(?=$|[\/_\-.])/i
const OPAQUE_SEGMENT = /(?:^|\/)(?:[a-z\d_-]{24,}|[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+)(?:\/|$)/i

type BrowserRecentsStorage = Pick<Storage, 'getItem' | 'setItem'>
type RecentPageGroup = { sessionId: string; urls: string[] }

interface BrowserRecentPages {
  groups: RecentPageGroup[]
  record: (sessionId: string, url: string) => void
  remove: (sessionId: string, url: string) => void
}

export const EMPTY_RECENT_PAGES: readonly string[] = []

function recentPageUrl(raw: string): string | null {
  if (raw.length > MAX_URL_LENGTH) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password || url.search || url.hash || url.href.length > MAX_URL_LENGTH) return null
    // Skip common authentication routes, opaque path segments, and encoded delimiters.
    const path = decodeURIComponent(url.pathname)
    if (PRIVATE_PATH.test(path) || OPAQUE_SEGMENT.test(path) || /[?&#=%;\u0000-\u001f]/.test(path)) return null
    return url.href
  } catch {
    return null
  }
}

export function committedBrowserPage(event: { type: string; url?: string; isMainFrame?: boolean; httpResponseCode?: number }): string | null {
  if (event.type !== 'did-navigate' && event.type !== 'did-navigate-in-page') return null
  if (event.type === 'did-navigate-in-page' && event.isMainFrame !== true) return null
  if (event.isMainFrame === false || (event.httpResponseCode ?? 0) >= 400) return null
  return event.url ? recentPageUrl(event.url) : null
}

function readGroups(storage?: BrowserRecentsStorage): RecentPageGroup[] {
  try {
    const raw = storage?.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const groups: RecentPageGroup[] = []
    for (const item of parsed.slice(0, MAX_SESSIONS)) {
      if (!item || typeof item.sessionId !== 'string' || !item.sessionId || !Array.isArray(item.urls)) continue
      if (groups.some((group) => group.sessionId === item.sessionId)) continue
      const urls = new Set<string>()
      for (const rawUrl of item.urls.slice(0, MAX_PAGES)) {
        const url = typeof rawUrl === 'string' ? recentPageUrl(rawUrl) : null
        if (url) urls.add(url)
      }
      if (urls.size) groups.push({ sessionId: item.sessionId, urls: [...urls] })
    }
    return groups
  } catch {
    return []
  }
}

export function createBrowserRecentPages(storage?: BrowserRecentsStorage) {
  return createStore<BrowserRecentPages>()((set, get) => {
    const save = (groups: RecentPageGroup[]) => {
      set({ groups })
      try { storage?.setItem(STORAGE_KEY, JSON.stringify(groups)) } catch { /* Keep the current browser session usable. */ }
    }

    return {
      groups: readGroups(storage),
      record(sessionId, rawUrl) {
        const url = recentPageUrl(rawUrl)
        if (!sessionId || !url) return
        const { groups } = get()
        const previous = groups.find((group) => group.sessionId === sessionId)
        if (groups[0]?.sessionId === sessionId && previous?.urls[0] === url) return
        const urls = [url, ...(previous?.urls ?? []).filter((value) => value !== url)].slice(0, MAX_PAGES)
        save([{ sessionId, urls }, ...groups.filter((group) => group.sessionId !== sessionId)].slice(0, MAX_SESSIONS))
      },
      remove(sessionId, url) {
        const { groups } = get()
        const group = groups.find((entry) => entry.sessionId === sessionId)
        if (!group?.urls.includes(url)) return
        const urls = group.urls.filter((value) => value !== url)
        save(groups.flatMap((entry) => entry.sessionId !== sessionId ? [entry] : urls.length ? [{ sessionId, urls }] : []))
      },
    }
  })
}

function deviceStorage(): BrowserRecentsStorage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage } catch { return undefined }
}

export const browserRecentPages = createBrowserRecentPages(deviceStorage())
