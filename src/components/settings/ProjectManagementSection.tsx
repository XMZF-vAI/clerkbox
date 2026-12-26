import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ChevronDown, FolderKanban, Pin, Plus, RotateCcw, Search, SquarePen, Trash2, Undo2 } from 'lucide-react'
import type { ClerkBoxProject } from '../../types/project'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import { useProjectStore, sortProjectsForSidebar } from '../../stores/project-store'
import { useChatStore } from '../../stores/chat-store'
import { useSettingsStore } from '../../stores/settings-store'
import { useUIStore } from '../../stores/ui-store'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import ProjectEditor from '../project/ProjectEditor'

export default function ProjectManagementSection() {
  const { t } = useTranslation()
  const projects = useProjectStore((s) => s.projects)
  const lastError = useProjectStore((s) => s.lastError)
  const sessions = useChatStore((s) => s.sessions)

  const [query, setQuery] = useState('')
  const [editorTarget, setEditorTarget] = useState<{ open: boolean; project: ClerkBoxProject | null }>({ open: false, project: null })
  const [removeTarget, setRemoveTarget] = useState<ClerkBoxProject | null>(null)
  const [removing, setRemoving] = useState(false)
  const [undoProject, setUndoProject] = useState<{ id: string; name: string } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showRemoved, setShowRemoved] = useState(false)
  const [purgeTarget, setPurgeTarget] = useState<ClerkBoxProject | null>(null)

  useEffect(() => {
    void useProjectStore.getState().init()
    void useProjectStore.getState().refresh()
  }, [])

  const counts = useMemo(() => {
    const map = new Map<string, number>()
    for (const s of sessions) {
      if (!s.projectId || s.kind === 'side') continue
      map.set(s.projectId, (map.get(s.projectId) ?? 0) + 1)
    }
    return map
  }, [sessions])

  const { active, removed } = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const matches = (p: ClerkBoxProject) =>
      !keyword || `${p.name} ${p.roots.map((r) => r.path).join(' ')}`.toLowerCase().includes(keyword)
    const sorted = sortProjectsForSidebar(projects)
    return {
      active: sorted.filter((p) => !p.deleted && matches(p)),
      removed: sorted.filter((p) => p.deleted && matches(p)),
    }
  }, [projects, query])

  const handleNewTaskInProject = (projectId: string) => {
    useProjectStore.getState().createSessionInProject(projectId)
    useSettingsStore.getState().updateSettings({ showSettings: false })
    useUIStore.getState().closeAuxiliaryPages()
  }

  const togglePin = async (project: ClerkBoxProject) => {
    await useProjectStore.getState().saveProject({
      id: project.id,
      name: project.name,
      roots: project.roots.map((r) => r.path),
      primaryRoot: project.roots.find((r) => r.isPrimary)?.path ?? project.roots[0]?.path ?? null,
      pinned: !project.pinned,
    })
  }

  const confirmRemove = async () => {
    if (!removeTarget || removing) return
    setRemoving(true)
    setError(null)
    try {
      const res = await useProjectStore.getState().deleteProject(removeTarget.id)
      if (res.ok) {
        setUndoProject({ id: removeTarget.id, name: removeTarget.name })
        setNotice(t('project.removedNotice', { name: removeTarget.name }))
      } else {
        setError(res.error || 'remove failed')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRemoving(false)
      setRemoveTarget(null)
    }
  }

  const handleUndo = async () => {
    if (!undoProject) return
    await useProjectStore.getState().restoreProject(undoProject.id)
    setUndoProject(null)
    setNotice(null)
  }

  const handleRestore = async (project: ClerkBoxProject) => {
    const res = await useProjectStore.getState().restoreProject(project.id)
    if (!res.ok) setError(res.error || 'restore failed')
  }

  const renderProjectCard = (project: ClerkBoxProject, isRemoved: boolean) => {
    const primary = project.roots.find((r) => r.isPrimary)?.path ?? project.roots[0]?.path
    return (
      <div key={project.id} className="rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/40 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <FolderKanban size={16} className="shrink-0 text-md-primary" aria-hidden />
            <span className="truncate text-ui-sm font-medium text-dark-onSurface">{project.name}</span>
            {project.pinned && !isRemoved && (
              <span className="shrink-0 rounded bg-md-primary/15 px-1.5 py-0.5 text-ui-xs text-md-primary">{t('project.pinProject')}</span>
            )}
            {project.roots.length === 0 && (
              <span className="shrink-0 rounded bg-dark-onSurfaceVariant/10 px-1.5 py-0.5 text-ui-xs text-dark-onSurfaceVariant">{t('project.localBadge')}</span>
            )}
          </div>
          <span className="shrink-0 text-ui-xs tabular-nums text-dark-onSurfaceVariant/70">
            {t('project.taskCount', { count: counts.get(project.id) ?? 0 })}
          </span>
        </div>
        <p className="mt-2 break-all text-ui-xs text-dark-onSurfaceVariant/80" title={primary || t('project.localProject')}>
          {primary || t('project.localProject')}
        </p>
        {project.roots.length > 1 && (
          <p className="mt-1 text-ui-xs text-dark-onSurfaceVariant/60">
            {project.roots.slice(1).map((r) => r.path).join(' · ')}
          </p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {isRemoved ? (
            <>
              {!isWebUIMode && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleRestore(project)}
                    className="md-focus flex min-h-8 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/15 px-2.5 text-ui-xs text-dark-onSurface hover:bg-dark-surfaceContainerHigh max-md:min-h-10"
                  >
                    <RotateCcw size={13} aria-hidden />
                    {t('project.restore')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPurgeTarget(project)}
                    className="md-focus flex min-h-8 items-center gap-1.5 rounded-md3-sm px-2.5 text-ui-xs text-md-error hover:bg-md-error/10 max-md:min-h-10"
                  >
                    <Trash2 size={13} aria-hidden />
                    {t('project.purgeData')}
                  </button>
                </>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => handleNewTaskInProject(project.id)}
                className="md-focus flex min-h-8 items-center gap-1 rounded-md3-sm bg-md-primary px-2.5 text-ui-xs font-medium text-md-onPrimary hover:bg-md-primary/90 max-md:min-h-10"
              >
                <Plus size={13} aria-hidden />
                {t('project.newTaskInProject')}
              </button>
              {!isWebUIMode && (
                <>
                  <button
                    type="button"
                    onClick={() => setEditorTarget({ open: true, project })}
                    className="md-focus flex min-h-8 items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/15 px-2.5 text-ui-xs text-dark-onSurface hover:bg-dark-surfaceContainerHigh max-md:min-h-10"
                  >
                    <SquarePen size={13} aria-hidden />
                    {t('project.editProject')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void togglePin(project)}
                    className="md-focus flex min-h-8 items-center gap-1 rounded-md3-sm px-2.5 text-ui-xs text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface max-md:min-h-10"
                  >
                    <Pin size={13} aria-hidden />
                    {project.pinned ? t('project.unpinProject') : t('project.pinProject')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRemoveTarget(project)}
                    className="md-focus ml-auto flex min-h-8 items-center gap-1 rounded-md3-sm px-2.5 text-ui-xs text-md-error hover:bg-md-error/10 max-md:min-h-10"
                  >
                    <Trash2 size={13} aria-hidden />
                    {t('project.removeProject')}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-5" data-settings-search-target="project-management">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-0 flex-1 sm:max-w-xs">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-dark-onSurfaceVariant/60" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('project.searchPlaceholder')}
            aria-label={t('project.searchPlaceholder')}
            className="md-focus min-h-10 w-full rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-transparent pl-9 pr-3 text-ui-sm outline-none focus:border-md-primary"
          />
        </div>
        {!isWebUIMode && <button
          type="button"
          onClick={() => setEditorTarget({ open: true, project: null })}
          className="md-focus flex min-h-10 items-center gap-1.5 rounded-md3-sm bg-md-primary px-4 text-ui-sm font-medium text-md-onPrimary hover:bg-md-primary/90"
        >
          <Plus size={15} aria-hidden />
          {t('project.newProject')}
        </button>}
      </div>

      {(notice || lastError || error) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md3-sm border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/50 px-3 py-2 text-ui-xs text-dark-onSurfaceVariant">
          <span className="min-w-0 flex-1 break-words">{notice || error || lastError}</span>
          {undoProject && (
            <button
              type="button"
              onClick={() => void handleUndo()}
              className="md-focus flex shrink-0 items-center gap-1 rounded-md3-sm px-2 py-1 font-medium text-md-primary hover:bg-md-primary/10"
            >
              <Undo2 size={12} aria-hidden />
              {t('project.undo')}
            </button>
          )}
        </div>
      )}

      <div className="space-y-3">
        {active.length === 0 ? (
          <p className="rounded-md3-md border border-dashed border-dark-onSurfaceVariant/15 px-4 py-8 text-center text-ui-sm text-dark-onSurfaceVariant">
            {query.trim() ? t('project.noSearchResults') : t('project.emptyProjects')}
          </p>
        ) : active.map((p) => renderProjectCard(p, false))}
      </div>

      {removed.length > 0 && (
        <div className="border-t border-dark-onSurfaceVariant/10 pt-4" data-settings-search-target="project-trash">
          <button
            type="button"
            onClick={() => setShowRemoved((v) => !v)}
            aria-expanded={showRemoved}
            className="md-focus flex w-full items-center gap-2 rounded-md3-sm px-2 py-2 text-left text-ui-sm font-medium text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer"
          >
            <ChevronDown size={14} className={`transition-transform ${showRemoved ? '' : '-rotate-90'}`} aria-hidden />
            <span className="flex-1">{t('project.removedSection', { count: removed.length })}</span>
          </button>
          {showRemoved && (
            <div className="mt-3 space-y-3">
              <p className="text-ui-xs text-dark-onSurfaceVariant/70">{t('project.removedEmptyHint')}</p>
              {removed.map((p) => renderProjectCard(p, true))}
            </div>
          )}
        </div>
      )}

      {editorTarget.open && (
        <ProjectEditor
          project={editorTarget.project}
          onClose={() => setEditorTarget({ open: false, project: null })}
        />
      )}

      {removeTarget && (
        <RemoveConfirmDialog
          name={removeTarget.name}
          busy={removing}
          onCancel={() => setRemoveTarget(null)}
          onConfirm={() => void confirmRemove()}
        />
      )}

      {purgeTarget && (
        <PurgeDataDialog
          project={purgeTarget}
          sessionCount={counts.get(purgeTarget.id) ?? 0}
          onClose={() => setPurgeTarget(null)}
          onDone={(sessionsCount, memoryDirs) => {
            setPurgeTarget(null)
            setNotice(t('project.purgeSuccess', { sessions: sessionsCount, memories: memoryDirs }))
            void useChatStore.getState().loadFromDb()
            void useProjectStore.getState().refresh()
          }}
        />
      )}
    </div>
  )
}

function RemoveConfirmDialog({ name, busy, onCancel, onConfirm }: { name: string; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation()
  const ref = useModalAccessibility(onCancel)
  const titleId = useId()
  return createPortal(
    <div className="fixed inset-x-0 bottom-0 top-11 max-md:top-14 z-[90] flex items-center justify-center bg-black/60" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel() }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="w-[440px] max-w-[calc(100vw-2rem)] rounded-md3-xl border border-dark-onSurfaceVariant/10 bg-dark-surfaceDim p-6 text-dark-onSurface shadow-elevation-3 outline-none">
        <h3 id={titleId} className="text-ui-base font-semibold">{t('project.removeConfirmTitle', { name })}</h3>
        <p className="mt-3 text-ui-sm leading-relaxed text-dark-onSurfaceVariant">{t('project.removeConfirmMessage')}</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="md-focus min-h-10 rounded-md3-sm px-4 text-ui-sm text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh">{t('common.cancel')}</button>
          <button type="button" disabled={busy} onClick={onConfirm} className="md-focus min-h-10 rounded-md3-sm bg-md-primary px-4 text-ui-sm font-medium text-md-onPrimary hover:bg-md-primary/90 disabled:opacity-50">{t('project.removeProject')}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function PurgeDataDialog({ project, sessionCount, onClose, onDone }: {
  project: ClerkBoxProject
  sessionCount: number
  onClose: () => void
  onDone: (sessions: number, memoryDirs: number) => void
}) {
  const { t } = useTranslation()
  const ref = useModalAccessibility(onClose)
  const titleId = useId()
  const [deleteSessions, setDeleteSessions] = useState(false)
  const [deleteMemory, setDeleteMemory] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canSubmit = confirmText === '删除' && (deleteSessions || deleteMemory) && !busy

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const res = await ipc.projectPurgeData({ projectId: project.id, confirmText, deleteSessions, deleteMemory })
      if (res.ok) onDone(res.deletedSessions ?? 0, res.removedMemoryDirs ?? 0)
      else setError(res.error || 'purge failed')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <div className="fixed inset-x-0 bottom-0 top-11 max-md:top-14 z-[90] flex items-center justify-center bg-black/60" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="w-[480px] max-w-[calc(100vw-2rem)] rounded-md3-xl border border-dark-onSurfaceVariant/10 bg-dark-surfaceDim text-dark-onSurface shadow-elevation-3 outline-none">
        <div className="border-b border-dark-onSurfaceVariant/10 px-6 py-4">
          <h3 id={titleId} className="text-ui-base font-semibold">{t('project.purgeTitle', { name: project.name })}</h3>
        </div>
        <div className="space-y-4 px-6 py-5">
          <p className="rounded-md3-sm bg-md-error/10 px-3 py-2.5 text-ui-xs leading-relaxed text-md-error">{t('project.purgeWarning')}</p>
          <label className="flex items-start gap-2.5 text-ui-sm text-dark-onSurface">
            <input type="checkbox" checked={deleteSessions} onChange={(e) => setDeleteSessions(e.target.checked)} className="mt-1" />
            <span>{t('project.purgeSessions', { count: sessionCount })}</span>
          </label>
          <label className="flex items-start gap-2.5 text-ui-sm text-dark-onSurface">
            <input type="checkbox" checked={deleteMemory} onChange={(e) => setDeleteMemory(e.target.checked)} className="mt-1" />
            <span>{t('project.purgeMemory')}</span>
          </label>
          <div>
            <label className="mb-1.5 block text-ui-xs text-dark-onSurfaceVariant">{t('project.purgeConfirmHint')}</label>
            <input
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="删除"
              className="md-focus min-h-10 w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-3 text-ui-sm outline-none focus:border-md-error"
            />
          </div>
          {error && <p role="alert" className="text-ui-xs text-md-error">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/40 px-6 py-4">
          <button type="button" onClick={onClose} className="md-focus min-h-10 rounded-md3-sm px-4 text-ui-sm text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh">{t('common.cancel')}</button>
          <button type="button" disabled={!canSubmit} onClick={() => void submit()} className="md-focus min-h-10 rounded-md3-sm bg-md-error px-4 text-ui-sm font-medium text-md-onError hover:bg-md-error/90 disabled:opacity-40">{t('common.delete')}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
