import { useEffect, useRef, useState } from 'react'
import { ChevronDown, FolderOpen, X } from 'lucide-react'
import { Button, Input, Modal, Spinner } from 'glisse'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import type { FileEntry } from '../../types/ipc'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import { useVibeDialog } from '../../hooks/use-vibe-dialog'

interface HostFolderPickerProps {
  open: boolean
  onClose: () => void
  onSelect: (path: string) => void
  initialPath?: string
  variant?: 'dark' | 'vibe'
}

const appendPath = (parent: string, name: string): string => {
  const separator = parent.includes('\\') ? '\\' : '/'
  return parent.endsWith(separator) ? `${parent}${name}` : `${parent}${separator}${name}`
}

const parentPath = (value: string): string | null => {
  const trimmed = value.replace(/[\\/]+$/, '') || value
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  if (index < 0) return null
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`
  if (index === 0) return trimmed.slice(0, 1)
  if (index === 2 && /^[A-Za-z]:/.test(trimmed)) return `${trimmed.slice(0, 3)}`
  return trimmed.slice(0, index) || null
}

/** Vibe settings and the chat composer share a native dialog, but own their folder requests. */
export function VibeFolderDialog({
  currentPath, address, setAddress, entries, loading, loadFailed, loadFolder, onClose, onSelect,
}: {
  currentPath: string
  address: string
  setAddress: (value: string) => void
  entries: FileEntry[]
  loading: boolean
  loadFailed?: boolean
  loadFolder: (path: string) => void
  onClose: () => void
  onSelect: () => void
}) {
  const { t } = useTranslation()
  const parent = parentPath(currentPath)
  const dialog = useVibeDialog(true)
  return (
    <Modal ref={dialog} data-theme="dark" open onOpenChange={(next) => { if (!next) onClose() }}>
      <Modal.Header>
        <Modal.Title>{t('chat.folderBrowseHost')}</Modal.Title>
        <Modal.Close aria-label={t('common.close')} />
      </Modal.Header>
      <Modal.Body>
        <form className="flex items-center gap-2" onSubmit={(event) => {
          event.preventDefault()
          if (address.trim() && !loading) loadFolder(address.trim())
        }}>
          <Button
            icon={<ChevronDown className="rotate-90" />}
            onClick={() => { if (parent) loadFolder(parent) }}
            disabled={!parent || parent === currentPath || loading}
            title={t('chat.folderParent')}
            aria-label={t('chat.folderParent')}
          />
          <Input
            value={address}
            onValueChange={setAddress}
            className="min-w-0 flex-1"
            aria-label={t('chat.folderPathLabel')}
            placeholder={t('chat.folderPathHint')}
            autoComplete="off"
            spellCheck={false}
          />
          <Button type="submit" disabled={!address.trim() || loading}>{t('chat.folderGo')}</Button>
        </form>
        <p className="mt-3 truncate text-ui-xs text-white/75" title={currentPath}>{currentPath || t('chat.folderNone')}</p>
        <div className="mt-2" aria-busy={loading}>
          {loading ? (
            <div role="status" className="flex items-center justify-center gap-2 py-6 text-ui-xs">
              <Spinner size="sm" aria-hidden />{t('chat.folderLoading')}
            </div>
          ) : loadFailed ? (
            <p role="alert" className="py-6 text-center text-ui-sm">{t('chat.folderSelectionFailed')}</p>
          ) : entries.length === 0 ? (
            <p className="py-6 text-center text-ui-sm text-white/75">{t('chat.folderNoSubfolders')}</p>
          ) : entries.map((entry) => (
            <button
              key={entry.name}
              type="button"
              onClick={() => loadFolder(appendPath(currentPath, entry.name))}
              className="md-focus flex min-h-11 w-full items-center gap-2 rounded-md3-sm px-3 text-left text-ui-sm hover:bg-white/10"
            >
              <FolderOpen size={16} aria-hidden className="shrink-0" />
              <span className="truncate">{entry.name}</span>
            </button>
          ))}
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Modal.Close>{t('common.cancel')}</Modal.Close>
        <Button variant="filled" onClick={onSelect} disabled={!currentPath || loading || loadFailed}>{t('chat.folderUseThis')}</Button>
      </Modal.Footer>
    </Modal>
  )
}

export default function HostFolderPicker({
  open,
  onClose,
  onSelect,
  initialPath,
  variant = 'dark',
}: HostFolderPickerProps) {
  const { t } = useTranslation()
  const [currentPath, setCurrentPath] = useState('')
  const [address, setAddress] = useState('')
  const [entries, setEntries] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const requestId = useRef(0)
  const dialogRef = useModalAccessibility(onClose, undefined, { active: open && variant !== 'vibe' })

  useEffect(() => {
    if (!open) return
    const generation = ++requestId.current
    let cancelled = false
    const loadInitial = async () => {
      setLoading(true)
      setLoadFailed(false)
      setCurrentPath('')
      setEntries([])
      const home = await ipc.getHomeDir().catch(() => '')
      const candidates = [initialPath, home].filter((path): path is string => Boolean(path))
      for (const candidate of candidates) {
        try {
          const nextEntries = await ipc.listDir(candidate)
          if (cancelled || generation !== requestId.current) return
          setCurrentPath(candidate)
          setAddress(candidate)
          setEntries(nextEntries.filter((entry) => entry.isDirectory).sort((a, b) => a.name.localeCompare(b.name)))
          setLoading(false)
          return
        } catch {
          // Fall back to the host home directory if a stale recent path is gone.
        }
      }
      if (!cancelled) {
        setLoading(false)
        setLoadFailed(true)
      }
    }

    void loadInitial()
    return () => {
      cancelled = true
      requestId.current++
    }
  }, [open, initialPath])

  if (!open) return null

  const loadFolder = async (path: string) => {
    if (!path.trim()) return
    const generation = ++requestId.current
    setLoading(true)
    setLoadFailed(false)
    try {
      const nextEntries = await ipc.listDir(path)
      if (generation !== requestId.current) return
      setCurrentPath(path)
      setAddress(path)
      setEntries(nextEntries.filter((entry) => entry.isDirectory).sort((a, b) => a.name.localeCompare(b.name)))
    } catch {
      if (generation === requestId.current) setLoadFailed(true)
    } finally {
      if (generation === requestId.current) setLoading(false)
    }
  }

  const navigateParent = () => {
    const parent = parentPath(currentPath)
    if (parent && parent !== currentPath) void loadFolder(parent)
  }

  const choose = () => { if (currentPath) { onSelect(currentPath); onClose() } }
  if (variant === 'vibe') return (
    <VibeFolderDialog
      currentPath={currentPath}
      address={address}
      setAddress={setAddress}
      entries={entries}
      loading={loading}
      loadFailed={loadFailed}
      loadFolder={loadFolder}
      onClose={onClose}
      onSelect={choose}
    />
  )

  const panelClass = 'bg-dark-surfaceContainer border-dark-onSurfaceVariant/15 text-dark-onSurface'
  const hoverClass = 'hover:bg-dark-surfaceContainerHigh'
  return (
    <>
      <div className="fixed inset-0 z-[80] bg-black/55 animate-fade-in" onClick={onClose} aria-hidden />
      <div
        ref={dialogRef}
        className={`fixed z-[81] inset-x-4 top-1/2 -translate-y-1/2 max-w-lg max-h-[calc(100dvh-2rem)] mx-auto rounded-md3-md border shadow-elevation-3 overflow-y-auto animate-fade-in ${panelClass}`}
        role="dialog"
        aria-modal="true"
        aria-label={t('chat.folderBrowseHost')}
        tabIndex={-1}
      >
        <div className="flex items-center gap-2 px-3 py-2 border-b border-dark-onSurfaceVariant/10">
          <button
            type="button"
            onClick={navigateParent}
            disabled={!parentPath(currentPath) || loading}
            className={`p-2.5 max-md:p-3 rounded-md3-sm ${hoverClass} disabled:opacity-30`}
            title={t('chat.folderParent')}
            aria-label={t('chat.folderParent')}
          >
            <ChevronDown size={15} className="rotate-90" />
          </button>
          <span className="text-xs truncate flex-1" title={currentPath}>{currentPath || t('chat.folderNone')}</span>
          <button
            type="button"
            onClick={onClose}
            className={`p-2.5 max-md:p-3 rounded-md3-sm ${hoverClass}`}
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X size={15} />
          </button>
        </div>
        <form className="flex items-center gap-2 border-b border-dark-onSurfaceVariant/10 p-3" onSubmit={(event) => { event.preventDefault(); void loadFolder(address.trim()) }}>
          <input
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            aria-label={t('chat.folderPathLabel')}
            placeholder={t('chat.folderPathHint')}
            spellCheck={false}
            autoComplete="off"
            className="md-focus min-h-11 min-w-0 flex-1 rounded-md3-sm border px-3 text-ui-xs border-dark-onSurfaceVariant/20 bg-dark-surface text-dark-onSurface"
          />
          <button type="submit" disabled={!address.trim() || loading} className={`md-focus min-h-11 rounded-md3-sm px-3 text-ui-xs ${hoverClass} disabled:opacity-40`}>{t('chat.folderGo')}</button>
        </form>
        <div className="max-h-72 overflow-y-auto p-1">
          {loading ? (
            <div className="px-3 py-8 text-center text-xs opacity-60">{t('chat.folderLoading')}</div>
          ) : loadFailed ? (
            <div className="px-3 py-8 text-center text-xs text-md-error">{t('chat.folderSelectionFailed')}</div>
          ) : entries.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs opacity-60">{t('chat.folderNoSubfolders')}</div>
          ) : (
            entries.map((entry) => {
              const childPath = appendPath(currentPath, entry.name)
              return (
                <button
                  key={childPath}
                  type="button"
                  onClick={() => void loadFolder(childPath)}
                  className={`w-full flex items-center gap-2 px-3 py-2.5 max-md:py-3 rounded-md3-sm text-left text-xs max-md:text-sm ${hoverClass}`}
                >
                  <FolderOpen size={14} className="text-md-info flex-shrink-0" />
                  <span className="truncate">{entry.name}</span>
                </button>
              )
            })
          )}
        </div>
        <div className="flex items-center justify-end gap-2 px-3 py-2 border-t border-dark-onSurfaceVariant/10">
          <button type="button" onClick={onClose} className={`px-3 py-1.5 text-xs rounded-md3-sm ${hoverClass}`}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={choose}
            disabled={!currentPath || loading || loadFailed}
            className="px-3 py-1.5 text-xs rounded-md3-sm bg-md-primary text-md-onPrimary hover:bg-md-primary/90 disabled:opacity-40"
          >
            {t('chat.folderUseThis')}
          </button>
        </div>
      </div>
    </>
  )
}
