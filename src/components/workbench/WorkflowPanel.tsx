import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Check, CircleAlert, FileText, History, Loader2, Play, RefreshCw, Square, Workflow } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { useChatStore } from '../../stores/chat-store'
import { usePermissionStore } from '../../stores/permission-store'
import { useWorkbenchStore } from '../../stores/workbench-store'
import { useWorkflowRunsStore } from '../../stores/workflow-runs-store'
import { listWorkflowManagement, stopWorkflowRunControlled, submitWorkflowManagement } from '../../lib/workflow-control'
import { MAX_WORKFLOW_CONCURRENCY, type WorkflowPendingInput, type WorkflowRun, type WorkflowRunStatus } from '../../lib/workflow-runtime'
import { resolveWorkflowArgs, type SavedWorkflowItem, type WorkflowParameter } from '../../lib/workflow-store'
import type { WorkflowArtifact } from '../../lib/workflow-artifacts'
import { MarkdownContent } from '../chat/MarkdownContent'

type ManagementData = Awaited<ReturnType<typeof listWorkflowManagement>>
type Operation = Parameters<typeof submitWorkflowManagement>[1]

const control = 'md-focus min-h-9 min-w-0 rounded-md3-sm border px-2.5 py-1.5 text-ui-xs disabled:opacity-60 max-md:min-h-11'
const button = 'md-focus inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-md3-sm px-2.5 py-1.5 text-ui-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 max-md:min-h-11'
const primary = button + ' bg-md-primary text-md-onPrimary hover:brightness-105'
const heading = 'text-ui-xs font-semibold'

function panelColors(vibe?: boolean) {
  return {
    muted: vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant',
    divided: vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/15',
    solid: vibe ? 'border-white/15 bg-white/5 text-white' : 'border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer/50 text-dark-onSurface',
    hover: vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainerHigh',
  }
}

const statusPresentation = {
  running: { key: 'common.running', Icon: Loader2, className: 'text-md-primary' },
  completed: { key: 'common.complete', Icon: Check, className: 'text-md-success' },
  failed: { key: 'common.failed', Icon: CircleAlert, className: 'text-md-error' },
  aborted: { key: 'common.aborted', Icon: Square, className: 'opacity-75' },
} as const

function RunStatus({ status }: { status: WorkflowRunStatus }) {
  const { t } = useTranslation()
  const { Icon, className, key } = statusPresentation[status]
  return (
    <span className={'inline-flex shrink-0 items-center gap-1.5 text-ui-xs ' + className}>
      <Icon size={13} className={status === 'running' ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden />
      {t(key)}
    </span>
  )
}

function formatDate(time: number, language?: string) {
  return new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(time)
}

function readArgs(value: string, parameters?: WorkflowParameter[]) {
  return resolveWorkflowArgs(value.trim() ? JSON.parse(value) : {}, parameters)
}

function readConcurrency(value: string): number | undefined {
  if (!value.trim()) return undefined
  const count = Number(value)
  if (!Number.isInteger(count) || count < 1 || count > MAX_WORKFLOW_CONCURRENCY) throw new Error('workflow-invalid-concurrency')
  return count
}

function stringifyArgs(args: Record<string, unknown> | undefined) {
  return JSON.stringify(args ?? {}, null, 2)
}

function PanelSection({ title, divider, children }: { title: string; divider: string; children: ReactNode }) {
  return (
    <section className={'space-y-2 border-t py-4 ' + divider}>
      <h3 className={heading}>{title}</h3>
      {children}
    </section>
  )
}

function ParameterField({ parameter, value, onChange, disabled, className }: {
  parameter: WorkflowParameter
  value: string
  onChange: (value: string) => void
  disabled: boolean
  className: string
}) {
  const { t } = useTranslation()
  const shared = { value, disabled, className, required: parameter.required && parameter.default !== '' }
  return (
    <label className="grid gap-1.5 text-ui-xs">
      <span className="font-medium">{parameter.label || parameter.key}</span>
      {parameter.description && <span className="break-words opacity-70">{parameter.description}</span>}
      {parameter.type === 'boolean' ? (
        <select {...shared} onChange={(event) => onChange(event.target.value)}>
          <option value="">{t('workflow.noValue')}</option>
          <option value="true">{t('workflow.yes')}</option>
          <option value="false">{t('workflow.no')}</option>
        </select>
      ) : parameter.type === 'json' ? (
        <textarea {...shared} rows={3} spellCheck={false} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input {...shared} type={parameter.type === 'number' ? 'number' : 'text'} step="any" onChange={(event) => onChange(event.target.value)} />
      )}
    </label>
  )
}

function ConcurrencyField({ value, onChange, disabled, className }: {
  value: string
  onChange: (value: string) => void
  disabled: boolean
  className: string
}) {
  const { t } = useTranslation()
  return (
    <label className="grid min-w-0 flex-1 gap-1.5 text-ui-xs">
      <span className="font-medium">{t('workflow.concurrency')}</span>
      <input type="number" min={1} max={MAX_WORKFLOW_CONCURRENCY} step={1} value={value} disabled={disabled}
        placeholder={t('common.default')} onChange={(event) => onChange(event.target.value)} className={className} />
    </label>
  )
}

function LaunchForm({ saved, onSubmit, input, busy }: {
  saved: SavedWorkflowItem; onSubmit: (operation: Operation) => void; input: string; busy: boolean
}) {
  const { t } = useTranslation()
  const [rawArgs, setRawArgs] = useState('{}')
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries((saved.parameters ?? []).map((parameter) => [
      parameter.key,
      parameter.default === undefined ? '' : parameter.type === 'json' ? JSON.stringify(parameter.default, null, 2) : String(parameter.default),
    ])),
  )
  const [concurrency, setConcurrency] = useState('')
  const [invalid, setInvalid] = useState(false)
  const onLaunch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    try {
      const args = saved.parameters?.length
        ? resolveWorkflowArgs(Object.fromEntries(saved.parameters.flatMap((parameter) => {
            const value = fields[parameter.key]
            if (value === '') return []
            const parsed = parameter.type === 'string' ? value
              : parameter.type === 'number' ? Number(value)
                : JSON.parse(value)
            return [[parameter.key, parsed]]
          })), saved.parameters)
        : readArgs(rawArgs)
      const maxConcurrency = readConcurrency(concurrency)
      setInvalid(false)
      onSubmit({ kind: 'launch', saved: saved.key, args, maxConcurrency })
    } catch {
      setInvalid(true)
    }
  }
  return (
    <form className="space-y-3" onSubmit={onLaunch}>
      {saved.parameters?.length ? (
        saved.parameters.map((parameter) => <ParameterField key={parameter.key} parameter={parameter}
          value={fields[parameter.key]} disabled={busy} className={input}
          onChange={(value) => setFields((old) => ({ ...old, [parameter.key]: value }))} />)
      ) : (
        <label className="grid gap-1.5 text-ui-xs">
          <span className="font-medium">{t('workflow.arguments')}</span>
          <textarea className={input + ' font-mono'} rows={3} value={rawArgs} disabled={busy}
            onChange={(event) => setRawArgs(event.target.value)} spellCheck={false} />
        </label>
      )}
      <details className="text-ui-xs">
        <summary className="md-focus cursor-pointer rounded-md3-xs">{t('toolRenderer.workflowScript')}</summary>
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono">{saved.script}</pre>
      </details>
      <div className="flex items-end gap-2">
        <ConcurrencyField value={concurrency} onChange={setConcurrency} className={input} disabled={busy} />
        <button type="submit" disabled={busy} className={primary}><Play size={14} aria-hidden />{t('workflow.launch')}</button>
      </div>
      {invalid && <p role="alert" className="text-ui-xs text-md-error">{t('workflow.invalidArguments')}</p>}
    </form>
  )
}

function PendingInputForm({ pending, input, busy, onSubmit }: {
  pending: WorkflowPendingInput; input: string; busy: boolean; onSubmit: (value: unknown) => void
}) {
  const { t } = useTranslation()
  const [value, setValue] = useState('')
  const [asJson, setAsJson] = useState(false)
  const [invalid, setInvalid] = useState(false)
  return (
    <form className="space-y-2" onSubmit={(event) => {
      event.preventDefault()
      try {
        const answer: unknown = asJson ? JSON.parse(value) : value
        setInvalid(false)
        onSubmit(answer)
      } catch { setInvalid(true) }
    }}>
      <label className="grid gap-1.5 text-ui-xs">
        <span className="break-words font-medium">{pending.label}</span>
        {pending.description && <span className="break-words opacity-70">{pending.description}</span>}
        <textarea className={input} value={value} onChange={(event) => setValue(event.target.value)} rows={2} required disabled={busy} />
      </label>
      <div className="flex items-center justify-between gap-2">
        <label className="inline-flex min-h-9 items-center gap-2 text-ui-xs">
          <input type="checkbox" className="md-focus accent-md-primary" checked={asJson}
            onChange={(event) => setAsJson(event.target.checked)} disabled={busy} />
          {t('workflow.jsonValue')}
        </label>
        <button className={primary} type="submit" disabled={busy}>{t('workflow.provideInput')}</button>
      </div>
      {invalid && <p role="alert" className="text-ui-xs text-md-error">{t('workflow.invalidJson')}</p>}
    </form>
  )
}

function AmendForm({ run, input, busy, onSubmit }: {
  run: WorkflowRun; input: string; busy: boolean; onSubmit: (operation: Operation) => void
}) {
  const { t } = useTranslation()
  const [script, setScript] = useState(run.script ?? '')
  const [args, setArgs] = useState(() => stringifyArgs(run.args))
  const [invalid, setInvalid] = useState(false)
  return (
    <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault()
      try {
        const values = readArgs(args)
        setInvalid(false)
        onSubmit({ kind: 'amend', runId: run.id, script, args: values })
      } catch { setInvalid(true) }
    }}>
      <p className="text-ui-xs leading-relaxed opacity-75">{t('workflow.amendHint')}</p>
      <label className="grid gap-1.5 text-ui-xs">
        <span className="font-medium">{t('toolRenderer.workflowScript')}</span>
        <textarea className={input + ' font-mono'} rows={8} value={script} disabled={busy}
          onChange={(event) => setScript(event.target.value)} spellCheck={false} required />
      </label>
      <label className="grid gap-1.5 text-ui-xs">
        <span className="font-medium">{t('workflow.arguments')}</span>
        <textarea className={input + ' font-mono'} rows={3} value={args} disabled={busy}
          onChange={(event) => setArgs(event.target.value)} spellCheck={false} />
      </label>
      {invalid && <p role="alert" className="text-ui-xs text-md-error">{t('workflow.invalidArguments')}</p>}
      <button type="submit" className={primary} disabled={busy || !script.trim()}>{t('workflow.applyRevision')}</button>
    </form>
  )
}

function WorkflowArtifacts({ artifacts, input, vibe }: {
  artifacts: WorkflowArtifact[]; input: string; vibe?: boolean
}) {
  const { t, i18n } = useTranslation()
  const colors = panelColors(vibe)
  const [selectedKey, setSelectedKey] = useState<string>()
  const [selectedVersion, setSelectedVersion] = useState<number>()
  const artifact = artifacts.find(({ key }) => key === selectedKey) ?? artifacts[0]
  const version = artifact?.versions.find((item) => item.version === selectedVersion) ?? artifact?.versions.at(-1)
  if (!artifact || !version) return null
  return (
    <PanelSection title={t('workflow.artifacts')} divider={colors.divided}>
      <div className="flex flex-wrap gap-2">
        <select aria-label={t('workflow.artifact')} className={input + ' min-w-28 flex-1'}
          value={artifact.key} onChange={(event) => { setSelectedKey(event.target.value); setSelectedVersion(undefined) }}>
          {artifacts.map((item) => <option key={item.key} value={item.key}>{item.versions.at(-1)?.title ?? item.key}</option>)}
        </select>
        <select aria-label={t('workflow.version')} className={input} value={version.version}
          onChange={(event) => setSelectedVersion(Number(event.target.value))}>
          {artifact.versions.slice().reverse().map((item) => (
            <option key={item.version} value={item.version}>{t('workflow.versionNumber', { number: item.version })}</option>
          ))}
        </select>
      </div>
      <div className={'overflow-auto rounded-md3-sm border p-3 ' + colors.solid}>
        <div className={'mb-2 flex items-start gap-2 border-b pb-2 ' + colors.divided}>
          <FileText size={14} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0 text-ui-xs">
            <div className="break-words font-medium">{version.title}</div>
            <time dateTime={new Date(version.createdAt).toISOString()} className={colors.muted}>
              {formatDate(version.createdAt, i18n.resolvedLanguage)}
            </time>
          </div>
        </div>
        {version.format === 'markdown' ? <MarkdownContent size="compact" content={version.content} vibe={vibe} /> :
          <pre className="whitespace-pre-wrap break-words font-mono text-ui-xs">{version.content}</pre>}
      </div>
    </PanelSection>
  )
}

function RunDetails({ run, input, busy, onSubmit, onStop, onOpenRun, vibe }: {
  run: WorkflowRun; input: string; busy: boolean; onSubmit: (operation: Operation) => void; onStop: () => void; vibe?: boolean
  onOpenRun: (id: string) => void
}) {
  const { t } = useTranslation()
  const colors = panelColors(vibe)
  const running = run.status === 'running' && !run.supersededBy
  const previousRun = run.amendedFrom ?? run.resumedFrom
  const revisedRun = run.supersededBy
  const [concurrency, setConcurrency] = useState<string>()
  const [instruction, setInstruction] = useState<string>()
  const [invalid, setInvalid] = useState(false)
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <RunStatus status={run.status} />
        {running && <button type="button" className={button + ' ' + colors.hover} onClick={onStop} disabled={busy}>
          <Square size={13} aria-hidden />{t('toolRenderer.workflowStop')}
        </button>}
        {!running && !run.supersededBy && run.status !== 'completed' && run.script && (
          <button type="button" className={primary} disabled={busy} onClick={() => onSubmit({ kind: 'resume', runId: run.id })}>
            <Play size={13} aria-hidden />{t('workflow.resume')}
          </button>
        )}
      </div>
      {(previousRun || revisedRun) && <div className="flex flex-wrap gap-2 pb-3">
        {previousRun && <button type="button" className={button + ' ' + colors.hover} onClick={() => onOpenRun(previousRun)}>
          <ArrowLeft size={13} aria-hidden />{t('workflow.basedOn')}
        </button>}
        {revisedRun && <button type="button" className={button + ' ' + colors.hover} onClick={() => onOpenRun(revisedRun)}>
          {t('workflow.superseded')}<ArrowRight size={13} aria-hidden />
        </button>}
      </div>}
      {running && !!run.pendingInputs?.length && (
        <PanelSection title={t('workflow.pendingInputs')} divider={colors.divided}>
          <div className="space-y-4">
            {run.pendingInputs.map((pending) => <PendingInputForm key={pending.id} pending={pending} input={input} busy={busy}
              onSubmit={(value) => onSubmit({ kind: 'fill', runId: run.id, inputId: pending.id, value })} />)}
          </div>
        </PanelSection>
      )}
      {running && (
        <PanelSection title={t('workflow.manageRun')} divider={colors.divided}>
          <form className="space-y-2" onSubmit={(event) => {
            event.preventDefault()
            try {
              const maxConcurrency = readConcurrency(concurrency ?? String(run.maxConcurrency ?? ''))
              setInvalid(false)
              onSubmit({ kind: 'configure', runId: run.id, maxConcurrency: maxConcurrency ?? null })
            } catch { setInvalid(true) }
          }}>
            <div className="flex items-end gap-2">
              <ConcurrencyField value={concurrency ?? String(run.maxConcurrency ?? '')} onChange={setConcurrency} className={input} disabled={busy} />
              <button type="submit" className={button + ' ' + colors.hover} disabled={busy}>{t('common.apply')}</button>
            </div>
            {invalid && <p role="alert" className="text-ui-xs text-md-error">{t('workflow.invalidConcurrency', { max: MAX_WORKFLOW_CONCURRENCY })}</p>}
          </form>
          <form className="space-y-2 pt-2" onSubmit={(event) => {
            event.preventDefault()
            if (!instruction?.trim()) return
            onSubmit({ kind: 'configure', runId: run.id, nextStepInstruction: instruction.trim() })
          }}>
            <label className="grid gap-1.5 text-ui-xs">
              <span className="font-medium">{t('workflow.nextStepInstruction')}</span>
              <span className={colors.muted}>{t('workflow.nextStepHint')}</span>
              <textarea className={input} rows={2} value={instruction ?? run.nextStepInstruction ?? ''} disabled={busy}
                onChange={(event) => setInstruction(event.target.value)} maxLength={4_000} />
            </label>
            <button type="submit" className={button + ' ' + colors.hover} disabled={busy || !instruction?.trim()}>
              {t('workflow.sendInstruction')}
            </button>
          </form>
          {run.script && <details className="pt-2 text-ui-xs">
            <summary className="md-focus cursor-pointer rounded-md3-xs">{t('workflow.amend')}</summary>
            <div className="pt-3"><AmendForm run={run} input={input} busy={busy} onSubmit={onSubmit} /></div>
          </details>}
        </PanelSection>
      )}
      {!!run.steps.length && <PanelSection title={t('workflow.steps')} divider={colors.divided}>
        <ol className="space-y-2">
          {run.steps.map((step) => (
            <li key={step.key} className={'rounded-md3-sm border px-2.5 py-2 ' + colors.divided}>
              <div className="flex min-w-0 items-center justify-between gap-2 text-ui-xs">
                <span title={step.name} className="truncate font-medium">{step.name}</span>
                <RunStatus status={step.status} />
              </div>
              {step.phase && <p className={'mt-0.5 break-words text-ui-xs ' + colors.muted}>{step.phase}</p>}
              {step.excerpt && <p className={'mt-1 line-clamp-3 break-words text-ui-xs ' + colors.muted}>{step.excerpt}</p>}
            </li>
          ))}
        </ol>
      </PanelSection>}
      {run.error && <p className="mb-3 whitespace-pre-wrap break-words text-ui-xs text-md-error">{run.error}</p>}
      {run.result && <PanelSection title={t('workflow.result')} divider={colors.divided}>
        <MarkdownContent size="compact" content={run.result} vibe={vibe} />
      </PanelSection>}
      {!!run.artifacts?.length && <WorkflowArtifacts artifacts={run.artifacts} input={input} vibe={vibe} />}
    </>
  )
}

export default function WorkflowPanel({ sessionId, initialRunId, active, vibe }: {
  sessionId: string; initialRunId?: string; active: boolean; vibe?: boolean
}) {
  const { t, i18n } = useTranslation()
  const colors = panelColors(vibe)
  const input = control + ' ' + colors.solid
  const [section, setSection] = useState<'runs' | 'saved'>(initialRunId ? 'runs' : 'saved')
  const [selectedRun, setSelectedRun] = useState(initialRunId)
  const [selectedSaved, setSelectedSaved] = useState<string>()
  const [data, setData] = useState<ManagementData>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [actionError, setActionError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const awaitingApproval = usePermissionStore((state) =>
    Boolean(state.localBySession[sessionId]?.some((item) => item.reason === 'workflow-script') ||
      state.bySession[sessionId]?.some((item) => item.reason === 'workflow-script')),
  )
  const [refresh, setRefresh] = useState(0)
  const workingDir = useChatStore((state) => {
    const session = state.sessions.find((item) => item.id === sessionId)
    return session?.workingDir || session?.defaultWorkDir
  })
  const progress = useWorkflowRunsStore(useShallow((state) => Object.values(state.byToolCall).filter((snapshot) => snapshot.sessionId === sessionId)))
  const latestLoad = useRef<(() => void) | undefined>(undefined)
  const busyAction = useRef(false)

  useEffect(() => {
    if (!active) return
    let done = false
    let pending = false
    let reloadPending = false
    const load = async () => {
      if (pending) { reloadPending = true; return }
      pending = true
      try {
        const next = await listWorkflowManagement(sessionId)
        if (!done) { setData(next); setLoadError(false) }
      } catch {
        if (!done) setLoadError(true)
      } finally {
        pending = false
        if (!done) {
          setLoading(false)
          if (reloadPending) { reloadPending = false; scheduleLoad() }
        }
      }
    }
    let timer: number | undefined
    const scheduleLoad = () => {
      if (timer !== undefined) return
      timer = window.setTimeout(() => {
        timer = undefined
        void load()
      }, 350)
    }
    latestLoad.current = scheduleLoad
    void load()
    return () => {
      done = true
      latestLoad.current = undefined
      window.clearTimeout(timer)
    }
  }, [active, refresh, sessionId, workingDir])

  useEffect(() => {
    if (progress.length) latestLoad.current?.()
  }, [progress])

  const saved = data?.saved.find((item) => item.key === selectedSaved)
  const run = data?.runs.find((item) => item.id === selectedRun)
  const detail = section === 'saved' ? saved : run
  const canGoBack = Boolean(detail || (section === 'runs' && selectedRun))

  async function perform(action: () => Promise<{ ok: boolean; error?: string; runId?: string }>) {
    if (busyAction.current) return
    busyAction.current = true
    setBusy(true)
    setActionError(undefined)
    try {
      const result = await action()
      if (!result.ok) {
        setActionError(result.error ?? '')
      } else if (result.runId) {
        setSection('runs')
        setSelectedRun(result.runId)
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '')
    } finally {
      busyAction.current = false
      setBusy(false)
      setRefresh((value) => value + 1)
    }
  }

  const submit = (operation: Operation) => void perform(() => submitWorkflowManagement(sessionId, operation))
  const stop = (runId: string) => void perform(async () => {
    const ok = await stopWorkflowRunControlled(runId, sessionId)
    return ok ? { ok } : { ok, error: 'workflow-not-running' }
  })

  return (
    <div className={'flex h-full min-h-0 flex-col ' + (vibe ? 'text-white' : 'text-dark-onSurface')}>
      <header className={'flex shrink-0 items-center gap-2 border-b px-3 py-2 ' + colors.divided}>
        {canGoBack && <button type="button" className={button + ' px-2 ' + colors.hover}
          aria-label={t('common.back')} onClick={() => {
            if (section === 'saved') setSelectedSaved(undefined)
            else setSelectedRun(undefined)
            setActionError(undefined)
          }}>
          <ArrowLeft size={16} aria-hidden />
        </button>}
        <h2 title={detail?.name} className="min-w-0 flex-1 truncate text-ui-sm font-semibold">{detail?.name ?? t('workbench.tabWorkflow')}</h2>
        <button type="button" className={button + ' px-2 ' + colors.hover} aria-label={t('workflow.refresh')} title={t('workflow.refresh')}
          onClick={() => setRefresh((value) => value + 1)}>
          <RefreshCw size={15} aria-hidden />
        </button>
      </header>
      {!canGoBack && <nav aria-label={t('workbench.tabWorkflow')} className={'flex shrink-0 gap-1 border-b px-3 py-2 ' + colors.divided}>
        <button type="button" aria-pressed={section === 'saved'} className={button + ' ' + (section === 'saved' ? colors.solid : colors.hover)}
          onClick={() => setSection('saved')}>
          <Workflow size={15} aria-hidden />{t('workflow.saved')}
        </button>
        <button type="button" aria-pressed={section === 'runs'} className={button + ' ' + (section === 'runs' ? colors.solid : colors.hover)}
          onClick={() => { setSection('runs'); setSelectedRun(undefined) }}>
          <History size={15} aria-hidden />{t('workflow.history')}
        </button>
      </nav>}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
        {loadError && <p role="alert" className="mb-2 text-ui-xs text-md-error">{t('workflow.loadError')}</p>}
        {actionError !== undefined && <p role="alert" className="mb-2 break-words text-ui-xs text-md-error">
          {t('workflow.actionError')}{actionError && <span className="block whitespace-pre-wrap">
            {t('workflow.errors.' + actionError, { defaultValue: actionError })}
          </span>}
        </p>}
        {busy && <div className="mb-2 space-y-1">
          <p role="status" className={'flex items-center gap-2 text-ui-xs ' + colors.muted}>
            <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden />
            {t(awaitingApproval ? 'workflow.approvalInConversation' : 'workflow.submitting')}
          </p>
          {awaitingApproval && (
            <button type="button" className={button + ' ' + (vibe ? 'min-[1101px]:hidden ' : 'md:hidden ') + colors.hover}
              onClick={() => useWorkbenchStore.getState().setVisible(false)}>
              <ArrowLeft size={13} aria-hidden />{t('workflow.goToConversation')}
            </button>
          )}
        </div>}
        {(loading || (selectedRun && !run && busy)) && <p role="status" className={'text-ui-xs ' + colors.muted}>{t('common.loading')}</p>}
        {!loading && section === 'saved' && (saved ? (
          <>
            {saved.description && <p className={'mb-3 whitespace-pre-wrap break-words text-ui-xs leading-relaxed ' + colors.muted}>{saved.description}</p>}
            <LaunchForm key={saved.key} saved={saved} input={input} busy={busy} onSubmit={submit} />
          </>
        ) : (
          <ul className="space-y-1">
            {data?.saved.map((item) => <li key={item.key}>
              <button type="button" onClick={() => { setSelectedSaved(item.key); setActionError(undefined) }}
                className={'md-focus flex min-h-11 w-full items-center gap-2 rounded-md3-sm px-2 py-2 text-left ' + colors.hover}>
                <Workflow size={15} className="shrink-0 text-md-primary" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-xs font-medium">{item.name}</span>
                  {item.description && <span className={'mt-0.5 block truncate text-ui-xs ' + colors.muted}>{item.description}</span>}
                </span>
                <ArrowRight size={14} className={'shrink-0 ' + colors.muted} aria-hidden />
              </button>
            </li>)}
          </ul>
        ))}
        {!loading && !loadError && section === 'saved' && !saved && !data?.saved.length &&
          <p className={'text-ui-xs leading-relaxed ' + colors.muted}>{t('workflow.emptySaved')}</p>}
        {!loading && section === 'runs' && (run ? (
          <RunDetails key={run.id} run={run} input={input} busy={busy} onSubmit={submit} onStop={() => stop(run.id)}
            onOpenRun={(id) => { setSelectedRun(id); setActionError(undefined) }} vibe={vibe} />
        ) : selectedRun ? (
          !busy && <p className={'text-ui-xs ' + colors.muted}>{t('workflow.runUnavailable')}</p>
        ) : (
          <ul className="space-y-1">
            {data?.runs.map((item) => <li key={item.id}>
              <button type="button" onClick={() => { setSelectedRun(item.id); setActionError(undefined) }}
                className={'md-focus flex min-h-11 w-full items-center gap-2 rounded-md3-sm px-2 py-2 text-left ' + colors.hover}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-xs font-medium">{item.name}</span>
                  <time dateTime={new Date(item.startedAt).toISOString()} className={'mt-0.5 block truncate text-ui-xs ' + colors.muted}>
                    {formatDate(item.startedAt, i18n.resolvedLanguage)}
                  </time>
                </span>
                <RunStatus status={item.status} />
                <ArrowRight size={14} className={'shrink-0 ' + colors.muted} aria-hidden />
              </button>
            </li>)}
          </ul>
        ))}
        {!loading && !loadError && section === 'runs' && !selectedRun && !data?.runs.length &&
          <p className={'text-ui-xs leading-relaxed ' + colors.muted}>{t('workflow.emptyRuns')}</p>}
      </div>
    </div>
  )
}
