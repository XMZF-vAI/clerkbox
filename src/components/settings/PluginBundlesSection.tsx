import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Package, ShieldAlert, Trash2, Power, FolderOpen, Loader2 } from 'lucide-react'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import { usePluginStore } from '../../stores/plugin-store'
import { confirmPluginInstall, readPluginInstallPlan, setPluginEnabled, uninstallPlugin } from '../../lib/plugin-host'
import { summarizePluginComponents } from '../../lib/plugin-manifest'
import type { PluginComponentKind, PluginInstallPlan } from '../../types/plugin'

const KIND_LABEL_KEYS: Record<PluginComponentKind, string> = {
  skill: 'settings.plugins.kindSkill',
  mcp: 'settings.plugins.kindMcp',
  command: 'settings.plugins.kindCommand',
  agent: 'settings.plugins.kindAgent',
  hook: 'settings.plugins.kindHook',
}

export default function PluginBundlesSection() {
  const { t } = useTranslation()
  const installed = usePluginStore((state) => state.installed)
  const [plan, setPlan] = useState<PluginInstallPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const pickAndReview = async () => {
    setError(null)
    const dir = await ipc.selectFolder()
    if (!dir) return
    setBusy(true)
    try {
      setPlan(await readPluginInstallPlan(dir))
    } catch (e) {
      setError((e as Error).message)
      setPlan(null)
    } finally {
      setBusy(false)
    }
  }

  const confirm = async () => {
    if (!plan) return
    setBusy(true)
    setError(null)
    try {
      await confirmPluginInstall(plan)
      setPlan(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (id: string, enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await setPluginEnabled(id, enabled)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await uninstallPlugin(id)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const summary = plan ? summarizePluginComponents(plan.manifest) : null

  return (
    <div className="space-y-5">
      <section className="space-y-2 rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/50 p-4">
        <div className="flex items-center gap-2">
          <Package size={16} className="shrink-0 text-md-primary" aria-hidden />
          <h4 className="text-ui-sm font-semibold">{t('settings.plugins.title')}</h4>
          <button
            type="button"
            onClick={pickAndReview}
            disabled={busy || isWebUIMode}
            className="md-focus ml-auto inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs disabled:opacity-40"
          >
            {busy ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <FolderOpen size={13} aria-hidden />}
            {t('settings.plugins.review')}
          </button>
        </div>
        <p className="text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{t('settings.plugins.description')}</p>
        {isWebUIMode && (
          <p className="text-ui-xs text-dark-onSurfaceVariant">{t('settings.plugins.desktopOnly')}</p>
        )}
        {error && (
          <p role="alert" className="rounded-md3-sm border border-md-error/20 bg-md-error/10 px-3 py-2 text-ui-xs text-md-error break-words">
            {error}
          </p>
        )}
      </section>

      {plan && summary && (
        <section className="space-y-3 rounded-md3-md border border-md-primary/30 bg-md-primary/5 p-4">
          <h4 className="text-ui-sm font-semibold">
            {plan.manifest.name || plan.manifest.id} · {plan.manifest.version}
          </h4>
          <p className="text-ui-xs text-dark-onSurfaceVariant">
            {t('settings.plugins.source')}: {plan.manifest.source.type} · {plan.manifest.source.location}
          </p>

          {plan.update && (
            <div className="space-y-1 rounded-md3-sm border border-md-warning/30 bg-md-warning/10 px-3 py-2 text-ui-xs">
              <div className="font-medium">
                {t('settings.plugins.updating', { from: plan.update.fromVersion, to: plan.update.toVersion })}
              </div>
              {plan.update.diff.added.length > 0 && (
                <ul className="space-y-0.5 text-md-error">
                  {plan.update.diff.added.map((entry) => (
                    <li key={`added-${entry}`}>
                      {t('settings.plugins.permissionAdded')}: {entry}
                    </li>
                  ))}
                </ul>
              )}
              {plan.update.diff.removed.length > 0 && (
                <ul className="space-y-0.5 text-dark-onSurfaceVariant">
                  {plan.update.diff.removed.map((entry) => (
                    <li key={`removed-${entry}`}>
                      {t('settings.plugins.permissionRemoved')}: {entry}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="space-y-2">
            <div className="text-ui-xs font-medium">{t('settings.plugins.components')}</div>
            <ul className="space-y-1">
              {plan.components.map((resolved) => (
                <li key={resolved.registeredId} className="rounded-md3-sm border border-dark-onSurfaceVariant/10 px-3 py-2">
                  <div className="text-ui-xs font-medium">
                    {t(KIND_LABEL_KEYS[resolved.component.kind])} · {resolved.registeredId}
                  </div>
                  {resolved.component.description && (
                    <div className="text-ui-xs text-dark-onSurfaceVariant">{resolved.component.description}</div>
                  )}
                  {resolved.component.kind === 'hook' && (
                    <div className="mt-2 space-y-1.5 text-ui-xs">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                        <span className="text-dark-onSurfaceVariant">
                          {t('settings.hooks.events.' + resolved.component.event.replaceAll('.', '-'))}
                          {' · '}
                          {t(resolved.component.execution === 'process' ? 'settings.hooks.executionProcess' : 'settings.hooks.executionShell')}
                        </span>
                        <span className="text-dark-onSurfaceVariant">{t('settings.hooks.command')}</span>
                        <code className="min-w-0 break-all rounded bg-dark-surfaceContainer px-1.5 py-0.5 font-mono text-ui-xs">
                          {resolved.component.command}
                        </code>
                      </div>
                      {(resolved.component.toolNames?.length || resolved.component.matcher) && (
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-dark-onSurfaceVariant">
                          {resolved.component.toolNames?.length ? <>{t('settings.hooks.toolNames')} <code className="break-all">{resolved.component.toolNames.join(', ')}</code></> : null}
                          {resolved.component.matcher ? <>{t('settings.hooks.matcher')} <code className="break-all">{resolved.component.matcher}</code></> : null}
                        </div>
                      )}
                      {resolved.component.args.length > 0 && (
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                          <span className="text-dark-onSurfaceVariant">{t('settings.hooks.args')}</span>
                          {resolved.component.args.map((argument, index) => (
                            <code
                              key={`${resolved.registeredId}-argument-${index}`}
                              className="break-all rounded bg-dark-surfaceContainer px-1.5 py-0.5 font-mono text-ui-xs"
                            >
                              {argument}
                            </code>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-ui-xs font-medium">
              <ShieldAlert size={13} aria-hidden />
              {t('settings.plugins.grants')}
            </div>
            {plan.grants.length === 0 ? (
              <p className="text-ui-xs text-dark-onSurfaceVariant">{t('settings.plugins.noGrants')}</p>
            ) : (
              <ul className="space-y-0.5 text-ui-xs text-dark-onSurfaceVariant">
                {plan.grants.map((grant) => (
                  <li key={`${grant.componentKind}:${grant.componentName}:${grant.grantKey}:${grant.value}`}>
                    {grant.componentKind}:{grant.componentName} · {grant.grantKey} = {grant.value}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={confirm}
              disabled={busy}
              className="md-focus rounded-md3-sm bg-md-primary px-3 py-1.5 text-ui-xs font-medium text-md-onPrimary disabled:opacity-50"
            >
              {t('settings.plugins.confirmInstall')}
            </button>
            <button
              type="button"
              onClick={() => setPlan(null)}
              disabled={busy}
              className="md-focus rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 py-1.5 text-ui-xs disabled:opacity-50"
            >
              {t('common.cancel')}
            </button>
          </div>
        </section>
      )}

      <section className="divide-y divide-dark-onSurfaceVariant/10 rounded-md3-sm border border-dark-onSurfaceVariant/15">
        {installed.length === 0 ? (
          <p className="px-4 py-3 text-ui-xs text-dark-onSurfaceVariant">{t('settings.plugins.empty')}</p>
        ) : (
          installed.map((plugin) => (
            <div key={plugin.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-ui-sm font-medium">
                  {plugin.manifest.name || plugin.id} · {plugin.version}
                </div>
                <div className="text-ui-xs text-dark-onSurfaceVariant">
                  {plugin.components.map((component) => component.registeredId).join('、')}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void toggle(plugin.id, !plugin.enabled)}
                disabled={busy}
                className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 text-ui-xs disabled:opacity-40"
              >
                <Power size={13} aria-hidden />
                {plugin.enabled ? t('settings.plugins.disable') : t('settings.plugins.enable')}
              </button>
              <button
                type="button"
                onClick={() => void remove(plugin.id)}
                disabled={busy}
                className="md-focus inline-flex min-h-9 items-center gap-1.5 rounded-md3-sm border border-md-error/30 px-3 text-ui-xs text-md-error disabled:opacity-40"
              >
                <Trash2 size={13} aria-hidden />
                {t('common.uninstall')}
              </button>
            </div>
          ))
        )}
      </section>
    </div>
  )
}
