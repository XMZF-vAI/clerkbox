import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Folder, FolderKanban, FolderPlus, Monitor, Server, Settings2, X } from 'lucide-react'
import type { ClerkBoxProject } from '../../types/project'
import type { WorkspaceTargetInfo } from '../../types/workspace-target'
import { normalizeProjectRoots, normalizeSlashes, pathBasename, sameProjectPath } from '../../lib/project-model'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import { useProjectStore } from '../../stores/project-store'
import { useSettingsStore } from '../../stores/settings-store'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'

interface ProjectEditorProps {
  project?: ClerkBoxProject | null
  onClose: () => void
  /** 新建成功后回调（如：选中该项目作为当前草稿归属） */
  onCreated?: (project: ClerkBoxProject) => void
  /** 「在已有项目新建任务」按钮回调，默认直接建一个会话 */
  onOpenExistingProject?: (project: ClerkBoxProject) => void
}

const FIELD_LABEL = 'block text-ui-sm font-medium text-dark-onSurface'

/** 运行目标展示名：本机固定「此电脑」，WSL/SSH 取目标 label（兜底 distro/host） */
function targetDisplayName(info: WorkspaceTargetInfo, thisComputer: string): string {
  if (info.target.kind === 'local') return thisComputer
  if (info.target.label) return info.target.label
  return info.target.kind === 'wsl' ? info.target.distro : info.target.host
}

function LinkStatusDot({ state }: { state: WorkspaceTargetInfo['linkState'] }) {
  const color = state === 'connected'
    ? 'bg-md-primary'
    : state === 'connecting'
      ? 'bg-md-tertiary animate-pulse'
      : state === 'idle' || state === 'disconnected'
        ? 'bg-dark-onSurfaceVariant/35'
        : 'bg-md-error'
  return <span className={`size-2 shrink-0 rounded-full ${color}`} aria-hidden />
}

/**
 * ClerkBox 原生 Material You 项目弹窗：
 * 项目名称 → 运行设备（真实绑定工作区目标 WorkspaceTarget：此电脑 / WSL / SSH）→ 源文件夹。
 * 本机项目可添加多个本机目录（首个为主目录）；非本机设备使用目标环境内的单个根目录路径。
 */
export default function ProjectEditor({ project, onClose, onCreated, onOpenExistingProject }: ProjectEditorProps) {
  const { t } = useTranslation()
  const isEdit = !!project
  const [name, setName] = useState(project?.name ?? '')
  const [targetId, setTargetId] = useState<string | null>(project?.targetId ?? null)
  const [targets, setTargets] = useState<WorkspaceTargetInfo[]>([])
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [roots, setRoots] = useState<string[]>(() =>
    project ? normalizeProjectRoots(project.roots.map((r) => r.path), project.roots.find((r) => r.isPrimary)?.path).map((r) => r.path) : []
  )
  const [trustOpen, setTrustOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [duplicateProject, setDuplicateProject] = useState<ClerkBoxProject | null>(null)
  const [deletedMatch, setDeletedMatch] = useState<ClerkBoxProject | null>(null)
  const titleId = useId()
  const panelRef = useModalAccessibility(onClose, undefined)
  const inputRef = useRef<HTMLInputElement>(null)
  const deviceBoxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isWebUIMode) return
    void ipc.workspaceListTargets().then((list) => setTargets(Array.isArray(list) ? list : [])).catch(() => setTargets([]))
  }, [])

  useEffect(() => {
    if (!deviceOpen) return
    const onDown = (e: MouseEvent) => {
      if (deviceBoxRef.current && !deviceBoxRef.current.contains(e.target as Node)) setDeviceOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        setDeviceOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [deviceOpen])

  const isLocalTarget = !targetId
  const selectedTarget = targetId ? targets.find((item) => item.target.id === targetId) : undefined

  const switchTarget = (nextId: string | null) => {
    setDeviceOpen(false)
    if (nextId === targetId) return
    setTargetId(nextId)
    setError(null)
    if (!nextId) {
      setRoots([])
      return
    }
    const info = targets.find((item) => item.target.id === nextId)
    const defaultRoot = info?.target.rootPath ? normalizeSlashes(info.target.rootPath) : ''
    setRoots(defaultRoot ? [defaultRoot] : [])
  }

  const addRoot = async () => {
    const dir = await ipc.selectFolder()
    if (!dir) return
    setError(null)
    setDuplicateProject(null)
    setDeletedMatch(null)
    setRoots((prev) => prev.some((r) => sameProjectPath(r, dir)) ? prev : [...prev, dir])
  }

  const removeRoot = (target: string) => {
    setRoots((prev) => prev.filter((r) => !sameProjectPath(r, target)))
  }

  const makePrimary = (target: string) => {
    setRoots((prev) => [target, ...prev.filter((r) => !sameProjectPath(r, target))])
  }

  const doSave = async () => {
    if (saving) return
    if (!isLocalTarget && roots.some((r) => !r.trim())) {
      setError(t('project.remoteRootRequired'))
      return
    }
    setSaving(true)
    setError(null)
    setDuplicateProject(null)
    setDeletedMatch(null)
    try {
      const result = await useProjectStore.getState().saveProject({
        ...(project ? { id: project.id } : {}),
        name: name.trim(),
        roots: isLocalTarget ? roots : roots.map((r) => r.trim()).filter(Boolean),
        primaryRoot: roots[0] ?? null,
        targetId,
      })
      if (result.ok) {
        setTrustOpen(false)
        if (!isEdit) onCreated?.(result.project)
        onClose()
        return
      }
      setTrustOpen(false)
      setError(result.error)
      if (result.code === 'DUPLICATE_ROOTS') setDuplicateProject(result.existingProject ?? null)
      if (result.code === 'MATCHES_DELETED') setDeletedMatch(result.deletedProject ?? null)
    } catch (e) {
      setTrustOpen(false)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handlePrimaryClick = () => {
    if (!isLocalTarget && !roots[0]?.trim()) {
      setError(t('project.remoteRootRequired'))
      return
    }
    if (!isEdit && roots.length > 0 && !trustOpen) {
      setError(null)
      setTrustOpen(true)
      return
    }
    void doSave()
  }

  const restoreDeletedMatch = async () => {
    if (!deletedMatch || saving) return
    setSaving(true)
    try {
      const res = await useProjectStore.getState().restoreProject(deletedMatch.id)
      if (res.ok) onClose()
      else setError(res.error || 'restore failed')
    } finally {
      setSaving(false)
    }
  }

  const openExisting = (target: ClerkBoxProject) => {
    if (onOpenExistingProject) onOpenExistingProject(target)
    else useProjectStore.getState().createSessionInProject(target.id)
    onClose()
  }

  const openTargetSettings = () => {
    setDeviceOpen(false)
    onClose()
    useSettingsStore.getState().updateSettings({ showSettings: true, pendingSettingsTab: 'agent' })
  }

  const linkStateLabel = (state: WorkspaceTargetInfo['linkState']) =>
    t(`workspaceTargets.linkState.${state === 'host-identity-changed' ? 'hostIdentityChanged' : state}`)

  const deviceChoices = useMemo(() => {
    return [
      { id: null as string | null, label: t('project.thisComputer'), sub: '', state: null as WorkspaceTargetInfo['linkState'] | null, local: true },
      ...targets.map((info) => ({
        id: info.target.id as string | null,
        label: targetDisplayName(info, t('project.thisComputer')),
        sub: info.target.kind === 'wsl' ? `WSL · ${info.target.distro}` : info.target.kind === 'ssh' ? `${info.target.user ? `${info.target.user}@` : ''}${info.target.host}` : info.target.rootPath,
        state: info.linkState,
        local: false,
      })),
    ]
  }, [targets, t])

  const currentChoice = deviceChoices.find((c) => c.id === (targetId ?? null)) ?? deviceChoices[0]!

  const content = (
    <>
      <div
        className="fixed inset-x-0 bottom-0 top-11 max-md:top-14 z-[85] flex items-center justify-center bg-black/60 animate-fade-in"
        onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}
      >
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="flex max-h-[calc(100dvh-6rem)] w-[480px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-md3-xl border border-dark-onSurfaceVariant/10 bg-dark-surfaceDim text-dark-onSurface shadow-elevation-3 animate-pop-in outline-none"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {/* 头部沿用 ClerkBox Dialog 规范：主色图标块 + 标题 + 底部分隔线 */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-dark-onSurfaceVariant/10 px-6 py-4 max-md:px-4">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md3-md bg-md-primary/10 text-md-primary" aria-hidden>
                <FolderKanban size={18} />
              </span>
              <h2 id={titleId} className="truncate text-ui-base font-semibold">{isEdit ? t('project.editTitle') : t('project.createTitle')}</h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              className="md-focus flex h-9 w-9 shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainerHigh max-md:h-11 max-md:w-11"
            >
              <X size={16} />
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-6 py-5 max-md:px-4">
            <div>
              <label htmlFor={`${titleId}-name`} className={`${FIELD_LABEL} mb-2`}>{t('project.nameLabel')}</label>
              <input
                ref={inputRef}
                id={`${titleId}-name`}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('project.namePlaceholder')}
                maxLength={80}
                className="md-focus min-h-10 w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer/30 px-3 text-ui-sm outline-none transition-colors focus:border-md-primary"
              />
            </div>

            {/* 运行设备：真实下拉，绑定 ClerkBox WorkspaceTarget（此电脑 / WSL / SSH） */}
            <div ref={deviceBoxRef} className="relative">
              <span className={`${FIELD_LABEL} mb-2`}>{t('project.deviceLabel')}</span>
              <button
                type="button"
                onClick={() => setDeviceOpen((v) => !v)}
                aria-expanded={deviceOpen}
                aria-haspopup="listbox"
                disabled={isWebUIMode}
                className={`md-focus flex min-h-11 w-full items-center gap-3 rounded-md3-sm border px-3 py-2 text-left transition-colors ${
                  deviceOpen ? 'border-md-primary bg-dark-surfaceContainer' : 'border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer/30 hover:bg-dark-surfaceContainer/60'
                }`}
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-sm bg-md-primary/10 text-md-primary" aria-hidden>
                  {currentChoice.local ? <Monitor size={16} /> : <Server size={16} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-sm font-medium text-dark-onSurface">{currentChoice.label}</span>
                  {currentChoice.sub && <span className="block truncate text-ui-xs text-dark-onSurfaceVariant/70">{currentChoice.sub}</span>}
                </span>
                {currentChoice.state ? (
                  <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-dark-onSurfaceVariant" title={linkStateLabel(currentChoice.state)}>
                    <LinkStatusDot state={currentChoice.state} />
                    <span>{linkStateLabel(currentChoice.state)}</span>
                  </span>
                ) : null}
                <ChevronDown size={16} className={`shrink-0 text-dark-onSurfaceVariant transition-transform ${deviceOpen ? 'rotate-180' : ''}`} aria-hidden />
              </button>

              {deviceOpen && (
                <div
                  role="listbox"
                  aria-label={t('project.deviceLabel')}
                  className="absolute inset-x-0 top-full z-30 mt-1.5 overflow-hidden rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer py-1 shadow-elevation-3 animate-fade-in"
                >
                  <div className="max-h-52 overflow-y-auto overscroll-contain">
                    {deviceChoices.map((choice) => {
                      const active = choice.id === (targetId ?? null)
                      return (
                        <button
                          key={choice.id ?? 'local'}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => switchTarget(choice.id)}
                          className={`flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors ${
                            active ? 'bg-md-primary/10 text-md-primary' : 'text-dark-onSurface hover:bg-dark-surfaceContainerHigh'
                          }`}
                        >
                          <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-sm ${active ? 'bg-md-primary/15 text-md-primary' : 'bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant'}`}>
                            {choice.local ? <Monitor size={15} /> : <Server size={15} />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className={`block truncate text-ui-sm ${active ? 'font-medium' : ''}`}>{choice.label}</span>
                            {choice.sub && <span className="block truncate text-ui-xs text-dark-onSurfaceVariant/70">{choice.sub}</span>}
                          </span>
                          {choice.state && (
                            <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-dark-onSurfaceVariant">
                              <LinkStatusDot state={choice.state} />
                              <span>{linkStateLabel(choice.state)}</span>
                            </span>
                          )}
                          {active && <Check size={16} className="shrink-0 text-md-primary" aria-hidden />}
                        </button>
                      )
                    })}
                  </div>
                  {!isWebUIMode && (
                    <div className="mt-1 border-t border-dark-onSurfaceVariant/10 pt-1">
                      <button
                        type="button"
                        onClick={openTargetSettings}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-ui-xs font-medium text-md-primary transition-colors hover:bg-md-primary/10"
                      >
                        <Settings2 size={14} className="shrink-0" aria-hidden />
                        <span>{t('project.manageTargets')}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
              {selectedTarget && selectedTarget.linkState !== 'connected' && (
                <p className="mt-1.5 text-ui-xs text-dark-onSurfaceVariant/75">
                  {t('project.targetNotConnectedHint', { state: linkStateLabel(selectedTarget.linkState) })}
                </p>
              )}
            </div>

            {/* 源文件夹 */}
            <fieldset className="min-w-0">
              <legend className={`${FIELD_LABEL} mb-2`}>{t('project.rootsLabel')}</legend>
              {isLocalTarget ? (
                <div className={roots.length ? 'min-w-0 divide-y divide-dark-onSurfaceVariant/10 overflow-hidden rounded-md3-md border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainer/20' : undefined}>
                  {roots.map((r, index) => (
                    <div key={r} className="flex min-h-12 min-w-0 items-center gap-2.5 px-3 py-2">
                      <Folder size={16} className="shrink-0 text-md-primary" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-ui-sm text-dark-onSurface" title={r}>{pathBasename(r)}</span>
                      {index === 0 ? (
                        <span className="inline-flex h-6 shrink-0 items-center rounded-md3-sm bg-md-primary/12 px-2 text-ui-xs font-medium text-md-primary">{t('project.primaryBadge')}</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => makePrimary(r)}
                          className="md-focus shrink-0 rounded-md3-sm px-2 py-1 text-ui-xs font-medium text-md-primary transition-colors hover:bg-md-primary/10"
                        >
                          {t('project.setPrimary')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeRoot(r)}
                        aria-label={`${t('project.removeRoot')}: ${r}`}
                        title={t('project.removeRoot')}
                        className="md-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface max-md:h-10 max-md:w-10"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() => void addRoot()}
                    aria-label={t(roots.length ? 'project.addRoot' : 'project.browseFolders')}
                    className={roots.length
                      ? 'flex min-h-11 w-full items-center gap-2 px-3 py-2.5 text-left text-ui-sm font-medium text-md-primary transition-colors hover:bg-md-primary/10'
                      : 'group flex min-h-32 w-full flex-col items-center justify-center gap-1.5 rounded-md3-md border border-dashed border-md-primary/35 bg-md-primary/[0.04] px-4 py-5 text-center transition-colors hover:border-md-primary/60 hover:bg-md-primary/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-md-primary/30'}
                  >
                    {roots.length ? (
                      <>
                        <FolderPlus size={16} className="shrink-0" aria-hidden />
                        <span>{t('project.addRoot')}</span>
                      </>
                    ) : (
                      <>
                        <span className="mb-1 flex size-10 items-center justify-center rounded-full bg-md-primary/12 text-md-primary transition-transform group-hover:scale-105">
                          <FolderPlus size={18} aria-hidden />
                        </span>
                        <span className="text-ui-sm font-medium text-dark-onSurface">{t('project.browseFolders')}</span>
                        <span className="text-ui-xs text-dark-onSurfaceVariant/75">{t('project.browseHint')}</span>
                      </>
                    )}
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex min-h-11 items-center gap-2 rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer/30 px-3 focus-within:border-md-primary">
                    <Folder size={16} className="shrink-0 text-md-primary" aria-hidden />
                    <input
                      type="text"
                      value={roots[0] ?? ''}
                      onChange={(e) => setRoots(e.target.value.trim() ? [e.target.value] : [])}
                      placeholder={selectedTarget?.target.rootPath || '/path/to/project'}
                      className="min-h-10 w-full bg-transparent text-ui-sm text-dark-onSurface outline-none placeholder:text-dark-onSurfaceVariant/40"
                    />
                  </div>
                  <p className="text-ui-xs leading-relaxed text-dark-onSurfaceVariant/75">{t('project.remoteRootsHint')}</p>
                </div>
              )}
            </fieldset>

            {duplicateProject && (
              <div className="rounded-md3-md border border-md-primary/30 bg-md-primary/10 p-3">
                <p className="text-ui-sm font-medium text-dark-onSurface">{t('project.duplicateRootsTitle')}</p>
                {error && <p className="mt-1 text-ui-xs text-dark-onSurfaceVariant">{error}</p>}
                <button
                  type="button"
                  onClick={() => openExisting(duplicateProject)}
                  className="md-focus mt-3 min-h-9 rounded-md3-sm bg-md-primary px-3 text-ui-xs font-medium text-md-onPrimary hover:bg-md-primary/90"
                >
                  {t('project.useExistingProject')}
                </button>
              </div>
            )}
            {deletedMatch && (
              <div className="rounded-md3-md border border-md-primary/30 bg-md-primary/10 p-3">
                <p className="text-ui-sm font-medium text-dark-onSurface">{t('project.matchDeletedTitle')}</p>
                {error && <p className="mt-1 text-ui-xs text-dark-onSurfaceVariant">{error}</p>}
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void restoreDeletedMatch()}
                  className="md-focus mt-3 min-h-9 rounded-md3-sm bg-md-primary px-3 text-ui-xs font-medium text-md-onPrimary hover:bg-md-primary/90 disabled:opacity-50"
                >
                  {t('project.restoreExistingProject')}
                </button>
              </div>
            )}
            {!duplicateProject && !deletedMatch && error && (
              <p role="alert" className="rounded-md3-sm bg-md-error/10 px-3 py-2 text-ui-xs text-md-error">{error}</p>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/40 px-6 py-4 max-md:px-4">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="md-focus min-h-10 rounded-md3-sm px-4 py-2 text-ui-sm text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainerHigh max-md:min-h-11"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handlePrimaryClick}
              className="md-focus min-h-10 rounded-md3-sm bg-md-primary px-4 py-2 text-ui-sm font-medium text-md-onPrimary transition-colors hover:bg-md-primary/90 disabled:opacity-50 max-md:min-h-11"
            >
              {isEdit ? t('common.save') : t('project.createTitle')}
            </button>
          </div>
        </div>
      </div>

      {trustOpen && (
        <TrustFolderDialog
          roots={roots}
          isEdit={isEdit}
          busy={saving}
          onCancel={() => setTrustOpen(false)}
          onConfirm={() => void doSave()}
        />
      )}
    </>
  )
  return typeof document === 'undefined' ? null : createPortal(content, document.body)
}

/** 信任确认叠在表单之上的独立弹窗（Esc 只关闭确认框，表单内容保留） */
function TrustFolderDialog({ roots, isEdit, busy, onCancel, onConfirm }: {
  roots: string[]
  isEdit: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation()
  const titleId = useId()
  const panelRef = useModalAccessibility(onCancel, undefined)
  return (
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/50 animate-fade-in"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel() }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-[440px] max-w-[calc(100vw-2rem)] rounded-md3-xl border border-dark-onSurfaceVariant/10 bg-dark-surfaceDim p-6 text-dark-onSurface shadow-elevation-3 outline-none"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md3-md bg-md-primary/10 text-md-primary" aria-hidden>
            <FolderPlus size={18} />
          </span>
          <h3 id={titleId} className="text-ui-base font-semibold">{t('project.trustTitle')}</h3>
        </div>
        <p className="mt-3 text-ui-sm leading-relaxed text-dark-onSurfaceVariant">{t('project.trustMessage')}</p>
        <ul className="mt-3 max-h-48 space-y-1.5 overflow-y-auto rounded-md3-md border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainer/40 p-3">
          {roots.map((r, index) => (
            <li key={r} className="flex items-center gap-2 break-all text-ui-xs text-dark-onSurface">
              <Folder size={13} className="shrink-0 text-md-primary" aria-hidden />
              <span className="min-w-0 flex-1">{r}</span>
              {index === 0 && <span className="shrink-0 font-medium text-md-primary">{t('project.primaryBadge')}</span>}
            </li>
          ))}
        </ul>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="md-focus min-h-10 rounded-md3-sm px-4 py-2 text-ui-sm text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainerHigh"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="md-focus min-h-10 rounded-md3-sm bg-md-primary px-4 py-2 text-ui-sm font-medium text-md-onPrimary transition-colors hover:bg-md-primary/90 disabled:opacity-50"
          >
            {isEdit ? t('project.trustConfirmSave') : t('project.trustConfirmCreate')}
          </button>
        </div>
      </div>
    </div>
  )
}
