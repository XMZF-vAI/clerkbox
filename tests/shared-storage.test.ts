import { beforeEach, expect, it, vi } from 'vitest'
import { mergeRemoteState } from '../electron/remote-state'

const host = vi.hoisted(() => ({ read: vi.fn(), patch: vi.fn() }))
vi.mock('../src/lib/ipc-client', () => ({
  ipc: { kvGet: host.read, kvPatch: host.patch },
  isWebUIMode: true,
}))
vi.mock('../src/remote/browser', () => ({
  isCloudRemoteMode: () => false,
  getRemoteStorageScope: () => '',
}))

const key = 'clerkbox-settings'
const settings = (language: string, theme: string, compact = false) => ({
  state: { language, theme, compact },
  version: 0,
})
let saved: string

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  saved = JSON.stringify(settings('en', 'light'))
  host.read.mockImplementation(async () => saved)
  host.patch.mockImplementation(async ({ name, base, value }) => ({
    value: saved = mergeRemoteState(name, saved, base, value)!,
  }))
})

it('carries a failed edit into the next save and preserves host-side edits', async () => {
  const { sharedStorage, flushSharedStorage } = await import('../src/lib/shared-storage')
  await sharedStorage!.getItem(key)
  host.patch.mockRejectedValueOnce(new Error('offline'))
  await sharedStorage!.setItem(key, settings('zh-CN', 'light'))
  saved = JSON.stringify(settings('en', 'light', true))
  await sharedStorage!.setItem(key, settings('zh-CN', 'dark'))
  await flushSharedStorage()
  expect(JSON.parse(saved)).toEqual(settings('zh-CN', 'dark', true))
})

it('retains an unsaved edit across refresh and retries it on flush', async () => {
  const { sharedStorage, flushSharedStorage, refreshSharedState } = await import('../src/lib/shared-storage')
  await sharedStorage!.getItem(key)
  host.patch.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('still offline'))
  const local = settings('zh-CN', 'light')
  await sharedStorage!.setItem(key, local)
  await refreshSharedState()
  expect(await sharedStorage!.getItem(key)).toEqual(local)
  await expect(flushSharedStorage()).rejects.toThrow('remote-state-unsaved')
  await flushSharedStorage()
  expect(JSON.parse(saved)).toEqual(local)
})

it('keeps conflicting edits until the host can be reloaded', async () => {
  const { sharedStorage, reloadSharedState, subscribeSharedState } = await import('../src/lib/shared-storage')
  await sharedStorage!.getItem(key)
  const local = settings('zh-CN', 'light')
  const other = settings('fr', 'light')
  saved = JSON.stringify(other)
  await sharedStorage!.setItem(key, local)
  host.read.mockRejectedValueOnce(new Error('offline'))
  await expect(reloadSharedState(key)).rejects.toThrow('offline')
  expect(await sharedStorage!.getItem(key)).toEqual(local)
  const rehydrate = vi.fn(async () => {
    expect(await sharedStorage!.getItem(key)).toEqual(other)
  })
  const unsubscribe = subscribeSharedState(rehydrate)
  await reloadSharedState(key)
  expect(rehydrate).toHaveBeenCalledWith(key)
  unsubscribe()
})
