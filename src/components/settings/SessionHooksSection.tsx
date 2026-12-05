import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Webhook, ShieldCheck, ShieldOff, Trash2, Plus, Power } from 'lucide-react'
import { useSessionHooksStore } from '../../stores/session-hooks-store'
import { useWorkspaceTrustStore } from '../../stores/workspace-trust-store'
import { sessionHookRuntime } from '../../lib/session-hook-host'
import { isTrustableDirectory } from '../../lib/workspace-trust'
import {
  SESSION_HOOK_EVENTS,
  SESSION_HOOK_EVENT_VARIABLES,
  type SessionHookAuditRecord,
  type SessionHookEvent,
  type SessionHookVariable,
} from '../../types/session-hooks'

const DEFAULT_TIMEOUT_MS = 30_000

export default function SessionHooksSection() {
  const { t } = useTranslation()
  const hooks = useSessionHooksStore((state) => state.hooks)
  const saveHook = useSessionHooksStore((state) => state.saveHook)
  const deleteHook = useSessionHooksStore((state) => state.deleteHook)
  const grantConsent = useSessionHooksStore((state) => state.grantConsent)
  const revokeConsent = useSessionHooksStore((state) => state.revokeConsent)
  const setEnabled = useSessionHooksStore((state) => state.setEnabled)
  const trust = useWorkspaceTrustStore((state) => state.trust)
  const revokeTrust = useWorkspaceTrustStore((state) => state.revoke)
  const isTrustedDirectory = useWorkspaceTrustStore((state) => state.isTrusted)
  const hydrateRuntime = useSessionHooksStore((state) => state.hydrateRuntime)

  const [event, setEvent] = useState<SessionHookEvent>('session.start')
  const [hookId, setHookId] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [variables, setVariables] = useState<SessionHookVariable[]>([])
  const [timeoutMs, setTimeoutMs] = useState(DEFAULT_TIMEOUT_MS)
  const [workingDir, setWorkingDir] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [audit, setAudit] = useState<SessionHookAuditRecord[]>(() => sessionHookRuntime.auditLog())

  useEffect(() => sessionHookRuntime.subscribe((records) => {
    setAudit((previous) => [...previous, ...records].slice(-200))
  }), [])

  const availableVariables = SESSION_HOOK_EVENT_VARIABLES[event]
  const isTrusted = isTrustedDirectory(workingDir)

  useEffect(() => {
    // 持久化的定义只在进设置页时推回运行时；没推回 = 没有任何钩子会触发（默认停用的兜底）
    hydrateRuntime()
  }, [hydrateRuntime])

  const add = () => {
    setError(null)
    try {
      saveHook({
        id: hookId.trim(),
        event,
        command: command.trim(),
        args: args.split(' ').filter((item) => item.length > 0),
        variables,
        timeoutMs,
      })
      setHookId('')
      setCommand('')
      setArgs('')
      setVariables([])
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const toggle = (id: string, enabled: boolean) => {
    setError(null)
    const result = setEnabled(id, enabled, workingDir)
    if (!result.ok) setError(t(`settings.hooks.${result.reason === 'consent-required' ? 'consentRequired' : 'workspaceUntrusted'}`))
  }

  return (
    <div className="space-y-5">
      <section className="space-y-2 rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/50 p-4">
        <div className="flex items-center gap-2">
          <Webhook size={16} className="shrink-0 text-md-primary" aria-hidden />
          <h4 className="text-ui-sm font-semibold">{t('settings.hooks.title')}</h4>
        </div>
        <p className="text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{t('settings.hooks.description')}</p>
        {error && (
          <p role="alert" className="rounded-md3-sm border border-md-error/20 bg-md-error/10 px-3 py-2 text-ui-xs text-md-error break-words">
            {error}
          </p>
        )}
      </section>

      <section className="space-y-3 rounded-md3-md border border-dark-onSurfaceVariant/10 p-4">
        <h4 className="text-ui-sm font-semibold">{t('settings.hooks.addTitle')}</h4>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="text-ui-xs">
            {t('settings.hooks.id')}
            <input
              value={hookId}
              onChange={(e) => setHookId(e.target.value)}
              className="mt-1 w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-2 py-1 text-ui-xs"
            />
          </label>
          <label className="text-ui-xs">
            {t('settings.hooks.event')}
            <select
              value={event}
              onChange={(e) => {
                setEvent(e.target.value as SessionHookEvent)
                setVariables([])
              }}
              className="mt-1 w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-2 py-1 text-ui-xs"
            >
              {SESSION_HOOK_EVENTS.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          </label>
          <label className="text-ui-xs">
            {t('settings.hooks.command')}
            <input
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              className="mt-1 w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-2 py-1 text-ui-xs"
            />
          </label>
          <label className="text-ui-xs">
            {t('settings.hooks.args')}
            <input
              value={args}
              onChange={(e) => setArgs(e.target.value)}
              className="mt-1 w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-2 py-1 text-ui-xs"
            />
          </label>
          <label className="text-ui-xs">
            {t('settings.hooks.timeout')}
            <input
              type="number"
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(Number(e.target.value))}
              className="mt-1 w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-2 py-1 text-ui-xs"
            />
          </label>
        </div>
        <div className="space-y-1">
          <div className="text-ui-xs">{t('settings.hooks.variables')}</div>
          <div className="flex flex-wrap gap-3">
            {availableVariables.map((name) => (
              <label key={name} className="flex items-center gap-1 text-ui-xs">
                <input
                  type="checkbox"
                  checked={variables.includes(name)}
                  onChange={(e) =>
                    setVariables((previous) =>
                      e.target.checked ? [...previous, name] : previous.filter((item) => item !== name)
                    )
                  }
                />
                {name}
              </label>
            ))}
          </div>
        </div>
        <button
          type="button"
          onClick={add}
          className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm bg-md-primary px-3 text-ui-xs font-medium text-md-onPrimary"
        >
          <Plus size={13} aria-hidden />
          {t('settings.hooks.add')}
        </button>
      </section>

      <section className="space-y-2 rounded-md3-md border border-dark-onSurfaceVariant/10 p-4">
        <h4 className="text-ui-sm font-semibold">{t('settings.hooks.workspaceTitle')}</h4>
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={workingDir}
            onChange={(e) => setWorkingDir(e.target.value)}
            placeholder={t('settings.hooks.workspacePlaceholder')}
            className="min-w-0 flex-1 rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-transparent px-2 py-1 text-ui-xs"
          />
          <button
            type="button"
            disabled={!isTrustableDirectory(workingDir)}
            onClick={() => (isTrusted ? revokeTrust(workingDir) : trust(workingDir))}
            className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs disabled:opacity-40"
          >
            {isTrusted ? <ShieldOff size={13} aria-hidden /> : <ShieldCheck size={13} aria-hidden />}
            {isTrusted ? t('settings.hooks.revokeTrust') : t('settings.hooks.trustWorkspace')}
          </button>
        </div>
      </section>

      <section className="divide-y divide-dark-onSurfaceVariant/10 rounded-md3-sm border border-dark-onSurfaceVariant/15">
        {hooks.length === 0 ? (
          <p className="px-4 py-3 text-ui-xs text-dark-onSurfaceVariant">{t('settings.hooks.empty')}</p>
        ) : (
          hooks.map((hook) => (
            <div key={hook.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-ui-sm font-medium">
                  {hook.id} · {hook.event}
                </div>
                <div className="break-all text-ui-xs text-dark-onSurfaceVariant">
                  {hook.command} {hook.args.join(' ')} · {hook.timeoutMs}ms
                </div>
              </div>
              <button
                type="button"
                onClick={() => (hook.consentedAt === undefined ? grantConsent(hook.id) : revokeConsent(hook.id))}
                className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs"
              >
                {hook.consentedAt === undefined ? t('settings.hooks.grantConsent') : t('settings.hooks.revokeConsent')}
              </button>
              <button
                type="button"
                onClick={() => toggle(hook.id, !hook.enabled)}
                className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs"
              >
                <Power size={13} aria-hidden />
                {hook.enabled ? t('settings.hooks.disable') : t('settings.hooks.enable')}
              </button>
              <button
                type="button"
                onClick={() => deleteHook(hook.id)}
                className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-md-error/30 px-3 text-ui-xs text-md-error"
              >
                <Trash2 size={13} aria-hidden />
                {t('common.delete')}
              </button>
            </div>
          ))
        )}
      </section>

      <section className="space-y-2 rounded-md3-md border border-dark-onSurfaceVariant/10 p-4">
        <h4 className="text-ui-sm font-semibold">{t('settings.hooks.audit')}</h4>
        {audit.length === 0 ? (
          <p className="text-ui-xs text-dark-onSurfaceVariant">{t('settings.hooks.auditEmpty')}</p>
        ) : (
          <ul className="max-h-64 space-y-1 overflow-y-auto text-ui-xs">
            {audit.map((record, index) => (
              <li key={`${record.invocationId}-${record.status}-${index}`} className="break-all">
                {record.hookId} · {record.event} · {record.status}
                {record.error ? ` · ${record.error}` : ''}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
