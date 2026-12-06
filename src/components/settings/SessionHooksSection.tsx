import { useEffect, useId, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, FolderOpen, Pencil, Plus, ShieldCheck, ShieldOff, Trash2, X } from 'lucide-react'
import { useChatStore } from '../../stores/chat-store'
import { syncDesktopHooks, useSessionHooksStore } from '../../stores/session-hooks-store'
import { useWorkspaceTrustStore } from '../../stores/workspace-trust-store'
import { sessionHookRuntime } from '../../lib/session-hook-host'
import { SessionHookError } from '../../lib/session-hooks'
import { ipc } from '../../lib/ipc-client'
import { isTrustableDirectory } from '../../lib/workspace-trust'
import ConfirmDialog from '../ui/ConfirmDialog'
import {
  HOOK_MATCHER_MAX_LENGTH,
  HOOK_MAX_ARGUMENTS,
  HOOK_MAX_ARGUMENT_LENGTH,
  HOOK_MAX_COMMAND_LENGTH,
  HOOK_TIMEOUT_DEFAULT_MS,
  HOOK_TIMEOUT_MAX_MS,
  HOOK_TIMEOUT_MIN_MS,
  SESSION_HOOK_EVENTS,
  SESSION_HOOK_EVENT_VARIABLES,
  type SessionHookAuditRecord,
  type SessionHookDefinition,
  type SessionHookEvent,
  type SessionHookExecution,
  type SessionHookVariable,
} from '../../types/session-hooks'

const button = 'md-focus inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md3-sm px-2.5 text-ui-xs font-medium transition-colors disabled:opacity-40 max-md:min-h-11'
const subtle = button + ' text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface'
const outline = subtle + ' border border-dark-onSurfaceVariant/20'
const primary = button + ' bg-md-primary text-md-onPrimary hover:bg-md-primary/90'
const field = 'md-focus block w-full min-w-0 rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surface px-3 py-2 text-ui-sm text-dark-onSurface placeholder:text-dark-onSurfaceVariant/70'
const section = 'rounded-md3-md border border-dark-onSurfaceVariant/15'
const AUDIT_LIMIT = 100

function formatCommand(command: string, args: string[]): string {
  return [command, ...args].map((arg) => /\s|["']|^$/.test(arg) ? JSON.stringify(arg) : arg).join(' ')
}

function mergeAuditRows(current: SessionHookAuditRecord[], incoming: SessionHookAuditRecord[]): SessionHookAuditRecord[] {
  const rows = new Map(current.map((record) => [record.invocationId, record]))
  for (const record of incoming) {
    if (record.status === 'started' && rows.has(record.invocationId)) continue
    rows.set(record.invocationId, record)
  }
  return [...rows.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, AUDIT_LIMIT)
}

function HookForm({ hook, selectedWorkspace, onSave, onCancel }: {
  hook?: SessionHookDefinition
  selectedWorkspace: string
  onSave: (hook: SessionHookDefinition) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const headingId = useId()
  const [id] = useState(() => hook?.id ?? 'hook-' + globalThis.crypto.randomUUID())
  const [label, setLabel] = useState(hook?.label ?? '')
  const [event, setEvent] = useState<SessionHookEvent>(hook?.event ?? 'session.start')
  const [mode, setMode] = useState<NonNullable<SessionHookDefinition['mode']>>(hook?.mode ?? 'notify')
  const [execution, setExecution] = useState<SessionHookExecution>(hook?.execution ?? 'shell')
  const [command, setCommand] = useState(hook?.command ?? '')
  const [args, setArgs] = useState<string[]>(hook?.args ?? [])
  const [toolNames, setToolNames] = useState(hook?.toolNames?.join(', ') ?? '')
  const [matcher, setMatcher] = useState(hook?.matcher ?? '')
  const [timeout, setTimeoutValue] = useState(String(hook?.timeoutMs ?? HOOK_TIMEOUT_DEFAULT_MS))
  const [variables, setVariables] = useState<SessionHookVariable[]>(hook?.variables ?? [])
  const [workspaceOnly, setWorkspaceOnly] = useState(hook ? Boolean(hook.workspaceDir) : isTrustableDirectory(selectedWorkspace))
  const [workspaceDir, setWorkspaceDir] = useState(hook?.workspaceDir ?? selectedWorkspace)
  const [error, setError] = useState<string>()
  const availableVariables = SESSION_HOOK_EVENT_VARIABLES[event]
  const supportsToolFilter = availableVariables.includes('toolName')
  const tools = supportsToolFilter ? toolNames.split(/[,\s]+/).filter(Boolean) : []

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError(undefined)
    if (workspaceOnly && !isTrustableDirectory(workspaceDir.trim())) {
      setError(t('settings.hooks.errors.invalidWorkspace'))
      return
    }
    try {
      onSave({
        id, label: label.trim() || undefined, event, mode: event === 'tool.before' ? mode : 'notify',
        execution, command: command.trim(), args, variables,
        ...(tools.length ? { toolNames: [...new Set(tools)] } : {}),
        ...(supportsToolFilter && matcher ? { matcher } : {}),
        ...(workspaceOnly ? { workspaceDir: workspaceDir.trim() } : {}),
        timeoutMs: Number(timeout),
        enabled: hook?.enabled ?? false,
        consentedAt: hook?.consentedAt,
      })
    } catch (cause) {
      setError(cause instanceof SessionHookError
        ? t('settings.hooks.errors.' + cause.code, { defaultValue: cause.message })
        : t('settings.hooks.errors.save'))
    }
  }

  async function pickWorkspace() {
    try {
      const folder = await ipc.selectFolder()
      if (folder) setWorkspaceDir(folder)
    } catch {
      setError(t('settings.hooks.errors.pick'))
    }
  }

  return (
    <form onSubmit={submit} aria-labelledby={headingId} className={section + ' space-y-4 bg-dark-surfaceContainer/40 p-4'}>
      <h3 id={headingId} className="text-ui-sm font-semibold">{t(hook ? 'settings.hooks.edit' : 'settings.hooks.addTitle')}</h3>
      {error && <p role="alert" className="break-words text-ui-xs text-md-error">{error}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1.5 text-ui-xs font-medium">
          {t('settings.hooks.label')}
          <input className={field} value={label} maxLength={120} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label className="grid gap-1.5 text-ui-xs font-medium">
          {t('settings.hooks.event')}
          <select className={field} value={event} onChange={(e) => {
            const next = e.target.value as SessionHookEvent
            setEvent(next)
            if (next !== 'tool.before') setMode('notify')
            setVariables((old) => old.filter((variable) => SESSION_HOOK_EVENT_VARIABLES[next].includes(variable)))
          }}>
            {SESSION_HOOK_EVENTS.map((item) => <option key={item} value={item}>{t('settings.hooks.events.' + item.replaceAll('.', '-'))}</option>)}
          </select>
        </label>
        <label className="grid gap-1.5 text-ui-xs font-medium">
          {t('settings.hooks.scope')}
          <select className={field} value={workspaceOnly ? 'workspace' : 'trusted'} onChange={(e) => setWorkspaceOnly(e.target.value === 'workspace')}>
            <option value="workspace">{t('settings.hooks.thisWorkspace')}</option>
            <option value="trusted">{t('settings.hooks.allTrusted')}</option>
          </select>
        </label>
        <label className="grid gap-1.5 text-ui-xs font-medium">
          {t('settings.hooks.timeout')}
          <input type="number" required min={HOOK_TIMEOUT_MIN_MS} max={HOOK_TIMEOUT_MAX_MS} step={1} className={field} value={timeout} onChange={(e) => setTimeoutValue(e.target.value)} />
        </label>
      </div>
      {event === 'tool.before' && (
        <label className="grid gap-1.5 text-ui-xs font-medium">
          {t('settings.hooks.behavior')}
          <select className={field} value={mode} onChange={(e) => setMode(e.target.value as NonNullable<SessionHookDefinition['mode']>)}>
            <option value="notify">{t('settings.hooks.notifyMode')}</option>
            <option value="gate">{t('settings.hooks.gateMode')}</option>
          </select>
          {mode === 'gate' && <span className="font-normal text-dark-onSurfaceVariant">{t('settings.hooks.gateModeHint')}</span>}
        </label>
      )}
      {workspaceOnly && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-0 flex-1 basis-52 gap-1.5 text-ui-xs font-medium">
            {t('settings.hooks.workspaceTitle')}
            <input className={field} required value={workspaceDir} placeholder={t('settings.hooks.workspacePlaceholder')} onChange={(e) => setWorkspaceDir(e.target.value)} />
          </label>
          <button type="button" onClick={() => void pickWorkspace()} className={outline}>
            <FolderOpen size={14} aria-hidden />{t('settings.hooks.chooseFolder')}
          </button>
        </div>
      )}
      {supportsToolFilter && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid content-start gap-1.5 text-ui-xs font-medium">
            {t('settings.hooks.toolNames')}
            <input className={field + ' font-mono'} value={toolNames} placeholder="read_file, write_file" onChange={(e) => setToolNames(e.target.value)} />
            <span className="font-normal text-dark-onSurfaceVariant">{t('settings.hooks.toolNamesHint')}</span>
          </label>
          <label className="grid content-start gap-1.5 text-ui-xs font-medium">
            {t('settings.hooks.matcher')}
            <input className={field + ' font-mono'} value={matcher} maxLength={HOOK_MATCHER_MAX_LENGTH} spellCheck={false} placeholder="^mcp__.*$" onChange={(e) => setMatcher(e.target.value)} />
            <span className="font-normal text-dark-onSurfaceVariant">{t('settings.hooks.matcherHint')}</span>
          </label>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <label className="grid gap-1.5 text-ui-xs font-medium">
          {t('settings.hooks.execution')}
          <select className={field} value={execution} onChange={(e) => setExecution(e.target.value as SessionHookExecution)}>
            <option value="shell">{t('settings.hooks.executionShell')}</option>
            <option value="process">{t('settings.hooks.executionProcess')}</option>
          </select>
        </label>
        <label className="grid gap-1.5 text-ui-xs font-medium">
          {t(execution === 'process' ? 'settings.hooks.executable' : 'settings.hooks.command')}
          <input className={field + ' font-mono'} spellCheck={false} required maxLength={HOOK_MAX_COMMAND_LENGTH} value={command} onChange={(e) => setCommand(e.target.value)} />
        </label>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-ui-xs font-medium">{t('settings.hooks.args')}</legend>
        {args.map((arg, index) => (
          <div key={index} className="flex items-center gap-2">
            <input
              aria-label={t('settings.hooks.argumentAt', { index: index + 1 })}
              value={arg}
              spellCheck={false}
              maxLength={HOOK_MAX_ARGUMENT_LENGTH}
              onChange={(e) => setArgs((old) => old.map((item, itemIndex) => itemIndex === index ? e.target.value : item))}
              className={field + ' font-mono'}
            />
            <button type="button" className={subtle + ' shrink-0'} aria-label={t('settings.hooks.removeArgument', { index: index + 1 })}
              onClick={() => setArgs((old) => old.filter((_, itemIndex) => itemIndex !== index))}>
              <X size={14} aria-hidden />
            </button>
          </div>
        ))}
        <button type="button" className={outline} disabled={args.length >= HOOK_MAX_ARGUMENTS} onClick={() => setArgs((old) => [...old, ''])}>
          <Plus size={14} aria-hidden />{t('settings.hooks.addArgument')}
        </button>
      </fieldset>
      {command.trim() && (
        <div className="space-y-1 rounded-md3-sm bg-dark-surfaceContainer px-3 py-2">
          <p className="text-ui-xs font-medium text-dark-onSurfaceVariant">{t('settings.hooks.commandPreview')}</p>
          <code className="block break-all text-ui-xs">{formatCommand(command.trim(), args)}</code>
        </div>
      )}
      <fieldset>
        <legend className="mb-1.5 text-ui-xs font-medium">{t('settings.hooks.variables')}</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {availableVariables.map((variable) => (
            <label key={variable} className="flex min-h-7 items-center gap-1.5 font-mono text-ui-xs">
              <input type="checkbox" checked={variables.includes(variable)} onChange={(e) => {
                setVariables((old) => e.target.checked ? [...old, variable] : old.filter((item) => item !== variable))
              }} />
              {`${variable}`}
            </label>
          ))}
        </div>
        <p className="mt-1 text-ui-xs text-dark-onSurfaceVariant">{t('settings.hooks.variablesHint')}</p>
      </fieldset>
      <div className="flex justify-end gap-2">
        <button type="button" className={subtle} onClick={onCancel}>{t('common.cancel')}</button>
        <button type="submit" className={primary}>{t('common.save')}</button>
      </div>
    </form>
  )
}

function HookAudit() {
  const { t, i18n } = useTranslation()
  const [audit, setAudit] = useState<SessionHookAuditRecord[]>(() => mergeAuditRows([], sessionHookRuntime.auditLog()))
  const [loadError, setLoadError] = useState(false)

  useEffect(() => {
    let live = true
    const append = (records: SessionHookAuditRecord[]) => {
      if (live) setAudit((previous) => mergeAuditRows(previous, records))
    }
    const stopLocal = sessionHookRuntime.subscribe(append)
    const stopHost = ipc.onDesktopSessionHookAudit((record) => append([record]))
    void ipc.listDesktopSessionHookAudit().then(append).catch(() => {
      if (live) setLoadError(true)
    })
    return () => {
      live = false
      stopLocal()
      stopHost()
    }
  }, [])

  return (
    <details className={section + ' group'}>
      <summary className="md-focus flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-md3-md px-4 text-ui-sm font-semibold">
        {t('settings.hooks.audit')}
        <ChevronDown size={16} className="text-dark-onSurfaceVariant transition-transform group-open:rotate-180" aria-hidden />
      </summary>
      <div className="border-t border-dark-onSurfaceVariant/10">
        {loadError && <p role="status" className="px-4 py-2 text-ui-xs text-dark-onSurfaceVariant">{t('settings.hooks.auditUnavailable')}</p>}
        {audit.length === 0 ? (
          <p className="px-4 py-3 text-ui-xs text-dark-onSurfaceVariant">{t('settings.hooks.auditEmpty')}</p>
        ) : (
          <ol className="max-h-80 divide-y divide-dark-onSurfaceVariant/10 overflow-auto">
            {audit.map((record) => (
              <li key={record.invocationId} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-ui-xs">
                <div className="min-w-0 flex-1">
                  <p className="break-words font-medium">{record.hookId} · {t('settings.hooks.events.' + record.event.replaceAll('.', '-'))}</p>
                  {record.workingDir && <p className="mt-0.5 break-all text-dark-onSurfaceVariant">{record.workingDir}</p>}
                  {record.error && <p className="mt-0.5 break-words text-dark-onSurfaceVariant">{t('settings.hooks.errors.' + record.error, { defaultValue: record.error })}</p>}
                </div>
                <div className="text-right">
                  <p className={record.status === 'finished' && record.exitCode === 0
                    ? 'text-md-success'
                    : record.status === 'error' || record.status === 'timeout' || record.status === 'blocked'
                      ? 'text-md-error'
                      : 'text-dark-onSurfaceVariant'}>
                    {t(record.status === 'finished' && record.exitCode !== undefined && record.exitCode !== 0
                      ? 'settings.hooks.auditStatus.error' : 'settings.hooks.auditStatus.' + record.status)}
                    {record.exitCode !== undefined && ` · ${t('settings.hooks.exitCode', { code: record.exitCode })}`}
                  </p>
                  <time className="tabular-nums text-dark-onSurfaceVariant" dateTime={new Date(record.startedAt).toISOString()}>
                    {new Date(record.startedAt).toLocaleString(i18n.resolvedLanguage)}
                  </time>
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </details>
  )
}

export default function SessionHooksSection() {
  const { t } = useTranslation()
  const hooks = useSessionHooksStore((state) => state.hooks)
  const desktopSyncFailed = useSessionHooksStore((state) => state.desktopSyncFailed)
  const saveHook = useSessionHooksStore((state) => state.saveHook)
  const deleteHook = useSessionHooksStore((state) => state.deleteHook)
  const grantConsent = useSessionHooksStore((state) => state.grantConsent)
  const revokeConsent = useSessionHooksStore((state) => state.revokeConsent)
  const setEnabled = useSessionHooksStore((state) => state.setEnabled)
  const trustedDirectories = useWorkspaceTrustStore((state) => state.trustedDirectories)
  const trust = useWorkspaceTrustStore((state) => state.trust)
  const revokeTrust = useWorkspaceTrustStore((state) => state.revoke)
  const isTrustedDirectory = useWorkspaceTrustStore((state) => state.isTrusted)
  const activeWorkingDir = useChatStore((state) => state.sessions.find((session) => session.id === state.activeSessionId)?.workingDir ?? '')

  const [editor, setEditor] = useState<{ id?: string }>()
  const [workingDirInput, setWorkingDirInput] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [confirmation, setConfirmation] = useState<{ action: 'consent' | 'delete'; hook: SessionHookDefinition }>()
  const workingDir = (workingDirInput ?? activeWorkingDir).trim()
  const trusted = isTrustedDirectory(workingDir)
  const selectedHook = hooks.find((item) => item.id === editor?.id)
  const hooksByEvent = SESSION_HOOK_EVENTS.map((event) => ({ event, hooks: hooks.filter((hook) => hook.event === event) })).filter((group) => group.hooks.length)

  async function pickWorkspace() {
    try {
      const directory = await ipc.selectFolder()
      if (directory) setWorkingDirInput(directory)
    } catch {
      setNotice(t('settings.hooks.errors.pick'))
    }
  }

  function toggle(hook: SessionHookDefinition) {
    setNotice(undefined)
    const result = setEnabled(hook.id, !hook.enabled, hook.workspaceDir ?? workingDir)
    if (!result.ok) setNotice(t('settings.hooks.errors.' + result.reason))
  }

  return (
    <div className="space-y-4">
      <section aria-label={t('settings.hooks.trustTitle')} className={section + ' space-y-3 p-4'}>
        <div className="flex items-center gap-2">
          {trusted ? <ShieldCheck size={17} className="text-md-success" aria-hidden /> : <ShieldOff size={17} className="text-dark-onSurfaceVariant" aria-hidden />}
          <h3 className="text-ui-sm font-semibold">{t('settings.hooks.trustTitle')}</h3>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-0 flex-1 basis-52 gap-1.5 text-ui-xs font-medium">
            {t('settings.hooks.workspaceTitle')}
            <input className={field} value={workingDirInput ?? activeWorkingDir} placeholder={t('settings.hooks.workspacePlaceholder')}
              onChange={(e) => setWorkingDirInput(e.target.value)} />
          </label>
          <button type="button" onClick={() => void pickWorkspace()} className={outline}>
            <FolderOpen size={14} aria-hidden />{t('settings.hooks.chooseFolder')}
          </button>
          <button type="button" className={outline} disabled={!isTrustableDirectory(workingDir)}
            onClick={() => { setNotice(undefined); trusted ? revokeTrust(workingDir) : trust(workingDir) }}>
            {t(trusted ? 'settings.hooks.revokeTrust' : 'settings.hooks.trustWorkspace')}
          </button>
        </div>
        {trustedDirectories.length > 0 && (
          <details className="text-ui-xs text-dark-onSurfaceVariant">
            <summary className="md-focus w-fit cursor-pointer rounded-sm">{t('settings.hooks.trustedDirectories', { count: trustedDirectories.length })}</summary>
            <ul className="mt-2 space-y-1">
              {trustedDirectories.map((directory) => (
                <li key={directory} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 break-all">{directory}</span>
                  <button type="button" className={subtle + ' shrink-0'} onClick={() => revokeTrust(directory)}>
                    {t('settings.hooks.revokeTrust')}
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      {notice && <p role="alert" className="break-words text-ui-xs text-md-error">{notice}</p>}
      {desktopSyncFailed && (
        <div className={section + ' flex flex-wrap items-center gap-2 px-4 py-2'}>
          <p role="alert" className="min-w-0 flex-1 break-words text-ui-xs text-md-error">{t('settings.hooks.errors.desktopSync')}</p>
          <button type="button" className={outline} onClick={() => void syncDesktopHooks().catch(() => {})}>{t('common.retry')}</button>
        </div>
      )}

      {!editor && (
        <div className="flex justify-end">
          <button type="button" onClick={() => setEditor({})} className={primary}>
            <Plus size={15} aria-hidden />{t('settings.hooks.addTitle')}
          </button>
        </div>
      )}
      {editor && <HookForm key={editor.id ?? 'new'} hook={selectedHook} selectedWorkspace={workingDir}
        onSave={(hook) => { saveHook(hook); setEditor(undefined); setNotice(undefined) }} onCancel={() => setEditor(undefined)} />}
      <div className="space-y-2">
        {hooksByEvent.length === 0 && <p className="px-1 text-ui-xs text-dark-onSurfaceVariant">{t('settings.hooks.empty')}</p>}
        {hooksByEvent.map((group) => (
          <section className={section} key={group.event}>
            <h3 className="border-b border-dark-onSurfaceVariant/10 px-4 py-2.5 text-ui-xs font-semibold text-dark-onSurfaceVariant">
              {t('settings.hooks.events.' + group.event.replaceAll('.', '-'))}
            </h3>
            <ul className="divide-y divide-dark-onSurfaceVariant/10">
              {group.hooks.map((hook) => {
                const consented = hook.consentedAt !== undefined
                const commandPreview = formatCommand(hook.command, hook.args)
                return (
                  <li key={hook.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                    <div className="min-w-0 flex-1 basis-56 space-y-1">
                      <p className="break-words text-ui-sm font-medium">{hook.label || hook.id}</p>
                      {hook.event === 'tool.before' && hook.mode === 'gate' && (
                        <span className="inline-flex rounded-full bg-md-warning/10 px-2 py-0.5 text-ui-xs text-md-warning">{t('settings.hooks.gateMode')}</span>
                      )}
                      {hook.pluginId && <p className="break-words text-ui-xs text-dark-onSurfaceVariant">{t('settings.hooks.pluginSource', { plugin: hook.pluginId })}</p>}
                      <code className="block break-all text-ui-xs text-dark-onSurfaceVariant" title={commandPreview}>{commandPreview}</code>
                      <p className="break-all text-ui-xs text-dark-onSurfaceVariant">
                        {hook.workspaceDir || t('settings.hooks.allTrusted')}
                        {' · '}{t(hook.execution === 'process' ? 'settings.hooks.executionProcess' : 'settings.hooks.executionShell')}
                        {hook.toolNames?.length ? ` · ${hook.toolNames.join(', ')}` : ''}
                        {hook.matcher && hook.matcher !== '*' && <> · <code>{hook.matcher}</code></>}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <button type="button" className={subtle} onClick={() => {
                        setNotice(undefined)
                        if (consented) revokeConsent(hook.id)
                        else setConfirmation({ action: 'consent', hook })
                      }}>{t(consented ? 'settings.hooks.revokeConsent' : 'settings.hooks.grantConsent')}</button>
                      <button type="button" role="switch" aria-checked={hook.enabled}
                        aria-label={t('settings.hooks.toggle', { name: hook.label || hook.id })}
                        disabled={!consented && !hook.enabled}
                        className={button + (hook.enabled ? ' bg-md-primary/10 text-md-primary' : ' bg-dark-surfaceContainer text-dark-onSurfaceVariant')}
                        onClick={() => toggle(hook)}
                      >{t(hook.enabled ? 'settings.hooks.enabled' : 'settings.hooks.disabled')}</button>
                      {!hook.pluginId && <>
                        <button type="button" className={subtle} aria-label={t('settings.hooks.edit')} title={t('settings.hooks.edit')} onClick={() => setEditor({ id: hook.id })}>
                          <Pencil size={15} aria-hidden />
                        </button>
                        <button type="button" className={subtle + ' hover:text-md-error'} aria-label={t('common.delete')} title={t('common.delete')}
                          onClick={() => setConfirmation({ action: 'delete', hook })}>
                          <Trash2 size={15} aria-hidden />
                        </button>
                      </>}
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
      </div>
      <HookAudit />
      {confirmation && (
        <ConfirmDialog
          title={t(confirmation.action === 'consent'
            ? confirmation.hook.event === 'tool.before' && confirmation.hook.mode === 'gate'
              ? 'settings.hooks.gateConsentTitle'
              : 'settings.hooks.consentTitle'
            : 'settings.hooks.deleteTitle')}
          message={t(confirmation.action === 'consent'
            ? SESSION_HOOK_EVENT_VARIABLES[confirmation.hook.event].includes('toolName')
              ? 'settings.hooks.toolConsentMessage'
              : 'settings.hooks.consentMessage'
            : 'settings.hooks.deleteMessage', {
            name: confirmation.hook.label || confirmation.hook.id,
            command: formatCommand(confirmation.hook.command, confirmation.hook.args),
            event: t('settings.hooks.events.' + confirmation.hook.event.replaceAll('.', '-')),
            workspace: confirmation.hook.workspaceDir || t('settings.hooks.allTrusted'),
            execution: t(confirmation.hook.execution === 'process' ? 'settings.hooks.executionProcess' : 'settings.hooks.executionShell'),
            variables: confirmation.hook.variables.join(', ') || t('settings.hooks.noVariables'),
            mode: t(confirmation.hook.event === 'tool.before' && confirmation.hook.mode === 'gate'
              ? 'settings.hooks.gateConsentSummary'
              : 'settings.hooks.notifyConsentSummary'),
            tools: confirmation.hook.toolNames?.join(', ') || t('settings.hooks.allTools'),
            matcher: confirmation.hook.matcher ?? '*',
          })}
          variant={confirmation.action === 'delete' ? 'danger' : 'default'}
          confirmText={t(confirmation.action === 'consent' ? 'settings.hooks.grantConsent' : 'common.delete')}
          onCancel={() => setConfirmation(undefined)}
          onConfirm={() => {
            setNotice(undefined)
            if (confirmation.action === 'consent') {
              if (!grantConsent(confirmation.hook)) setNotice(t('settings.hooks.errors.definitionChanged'))
            } else {
              deleteHook(confirmation.hook.id)
              if (editor?.id === confirmation.hook.id) setEditor(undefined)
            }
            setConfirmation(undefined)
          }}
        />
      )}
    </div>
  )
}
