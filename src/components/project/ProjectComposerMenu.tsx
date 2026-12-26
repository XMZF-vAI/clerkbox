import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, FolderPlus, MessageCircle, Plus, Search } from 'lucide-react'
import type { ClerkBoxProject } from '../../types/project'
import { isWebUIMode } from '../../lib/ipc-client'
import { useProjectStore, sortProjectsForSidebar } from '../../stores/project-store'
import { useChatStore } from '../../stores/chat-store'
import { ProjectFolderIcon } from '../ui/ProjectFolderIcon'
import ProjectEditor from './ProjectEditor'

function focusComposerInput() {
  requestAnimationFrame(() => {
    document.querySelector<HTMLTextAreaElement>('.chat-input-box textarea')?.focus()
  })
}

/**
 * 输入框上方的项目胶囊选择器（对齐 ZCode ProjectComposerMenu）：
 * 胶囊 + 右侧「+」新建项目；向上展开搜索、项目勾选列表、创建项目、不在项目中工作。
 */
export default function ProjectComposerMenu({ className = '' }: { className?: string }) {
  const { t } = useTranslation()
  const projects = useProjectStore((s) => s.projects)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const currentSession = useChatStore((s) => (activeSessionId ? s.sessions.find((x) => x.id === activeSessionId) : undefined))

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const locked = (currentSession?.messages.length ?? 0) > 0
  const activeProjects = useMemo(() => sortProjectsForSidebar(projects.filter((p) => !p.deleted)), [projects])
  const currentProject = currentSession?.projectId ? activeProjects.find((p) => p.id === currentSession.projectId) : undefined

  useEffect(() => {
    void useProjectStore.getState().init().catch(() => undefined)
  }, [])

  useEffect(() => {
    setOpen(false)
    setQuery('')
  }, [activeSessionId])

  useEffect(() => {
    if (!open) return
    searchRef.current?.focus()
    const onMouseDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
        setQuery('')
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        setQuery('')
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const visibleProjects = useMemo(() => {
    const kw = query.trim().toLowerCase()
    if (!kw) return activeProjects
    return activeProjects.filter((p) => p.name.toLowerCase().includes(kw) || p.roots.some((r) => r.path.toLowerCase().includes(kw)))
  }, [activeProjects, query])

  const closeMenu = () => {
    setOpen(false)
    setQuery('')
  }

  const applyProjectToDraft = async (projectId: string) => {
    if (currentSession && !locked) {
      await useProjectStore.getState().moveSessionToProject(currentSession.id, projectId)
      focusComposerInput()
    } else {
      useProjectStore.getState().createSessionInProject(projectId)
      focusComposerInput()
    }
  }

  const selectProject = (p: ClerkBoxProject) => {
    closeMenu()
    void applyProjectToDraft(p.id)
  }

  const selectOutsideProject = () => {
    closeMenu()
    if (currentSession && !locked) {
      void useProjectStore.getState().moveSessionToProject(currentSession.id, null).then(() => focusComposerInput())
    } else {
      useChatStore.getState().createSession({ activate: true })
      focusComposerInput()
    }
  }

  const title = currentProject ? currentProject.name : t('project.workOutsideProject')

  return (
    <div ref={rootRef} className={`relative flex items-center gap-1.5 ${className}`}>
      <div className={`group/project-chip relative flex min-w-0 items-center rounded-full transition-colors ${currentProject ? (open ? 'bg-md-primary/20' : 'bg-md-primary/12 hover:bg-md-primary/18') : (open ? 'bg-dark-surfaceContainer' : 'hover:bg-dark-surfaceContainer')}`}>
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-label={t('project.selectProject')}
          aria-expanded={open}
          aria-haspopup="menu"
          title={currentProject?.roots.map((r) => r.path).join('\n') || title}
          className={`flex h-8 max-w-[15rem] min-w-0 items-center gap-1.5 rounded-full px-3 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-md-primary/40 ${currentProject ? 'font-medium text-md-primary' : 'text-dark-onSurfaceVariant'}`}
        >
          <ProjectFolderIcon rootCount={currentProject?.roots.length ?? 0} className={`size-3.5 shrink-0 ${currentProject ? 'text-md-primary' : 'text-dark-onSurfaceVariant/70'}`} aria-hidden />
          <span className="block min-w-0 truncate">{title}</span>
          <ChevronDown size={13} className={`shrink-0 transition-transform ${currentProject ? 'text-md-primary/80' : 'text-dark-onSurfaceVariant/70'} ${open ? 'rotate-180' : ''}`} aria-hidden />
        </button>
      </div>

      {!isWebUIMode && (
        <button
          type="button"
          onClick={() => setCreating(true)}
          title={t('project.createTitle')}
          aria-label={t('project.createTitle')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainer hover:text-dark-onSurface"
        >
          <Plus size={16} />
        </button>
      )}

      {open && (
        <div
          role="menu"
          aria-label={t('project.selectProject')}
          className="absolute bottom-full left-0 z-50 mb-2 flex w-72 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer text-dark-onSurface shadow-elevation-3 animate-fade-in"
        >
          <div className="shrink-0 border-b border-dark-onSurfaceVariant/10 p-1.5">
            <div className="flex h-8 items-center gap-2 rounded-md3-sm bg-dark-surfaceContainerHigh/50 px-2.5 focus-within:ring-1 focus-within:ring-md-primary/40">
              <Search size={14} className="shrink-0 text-dark-onSurfaceVariant/60" aria-hidden />
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('project.searchOrDevice')}
                className="w-full bg-transparent text-ui-sm text-dark-onSurface outline-none placeholder:text-dark-onSurfaceVariant/50"
              />
            </div>
          </div>

          <div className="flex min-h-0 flex-col p-1.5">
            <div className="max-h-60 overflow-y-auto overscroll-contain">
              {visibleProjects.map((p) => {
                const selected = currentProject?.id === p.id
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => selectProject(p)}
                    title={p.roots.map((r) => r.path).join('\n') || p.name}
                    className={`flex w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-left text-ui-sm transition-colors ${selected ? 'bg-md-primary/10 font-medium text-md-primary' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'}`}
                  >
                    <ProjectFolderIcon rootCount={p.roots.length} className={`size-4 shrink-0 ${selected ? 'text-md-primary' : 'text-dark-onSurfaceVariant/70'}`} aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    <span className="flex w-4 shrink-0 justify-end">
                      {selected && <Check size={14} className="text-md-primary" aria-hidden />}
                    </span>
                  </button>
                )
              })}
              {visibleProjects.length === 0 && (
                <div className="px-2.5 py-2 text-ui-sm text-dark-onSurfaceVariant/60">{t('project.noSearchResults')}</div>
              )}
            </div>

            <div className="mt-1 shrink-0 border-t border-dark-onSurfaceVariant/10 pt-1">
              {!isWebUIMode && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { closeMenu(); setCreating(true) }}
                  className="flex w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-left text-ui-sm font-medium text-md-primary transition-colors hover:bg-md-primary/10"
                >
                  <FolderPlus size={15} className="shrink-0 text-md-primary" aria-hidden />
                  <span className="flex-1">{t('project.createTitle')}</span>
                </button>
              )}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!currentProject}
                onClick={selectOutsideProject}
                className={`flex w-full items-center gap-2.5 rounded-md3-sm px-2.5 py-2 text-left text-ui-sm transition-colors ${!currentProject ? 'bg-md-primary/10 font-medium text-md-primary' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'}`}
              >
                <MessageCircle size={15} className={`shrink-0 ${!currentProject ? 'text-md-primary' : 'text-dark-onSurfaceVariant/70'}`} aria-hidden />
                <span className="flex-1">{t('project.workOutsideProject')}</span>
                <span className="flex w-4 shrink-0 justify-end">
                  {!currentProject && <Check size={14} className="text-md-primary" aria-hidden />}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {creating && (
        <ProjectEditor
          onClose={() => { setCreating(false); focusComposerInput() }}
          onCreated={(created) => { void applyProjectToDraft(created.id) }}
        />
      )}
    </div>
  )
}
