/**
 * 工作区目标（设置 → Agent → 工作区目标）。
 *
 * 两条轴在这里被明确分开：
 * - 设备配对决定**谁操控宿主**（设置 → 远程访问）；
 * - 工作区目标决定**任务在哪里运行**（本节）。
 * 授权一个目标不会带来任何远程操控权限，反之亦然。
 *
 * 不支持的能力如实展示为「不支持」，不隐藏、不伪造、也不降级到本机。
 */
import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Loader2, Plus, RefreshCw, Server, ShieldCheck, Trash2 } from 'lucide-react'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import type { WorkspaceCapability, WorkspaceTarget, WorkspaceTargetInfo } from '../../types/workspace-target'

const CAPABILITIES: WorkspaceCapability[] = [
  'files.read', 'files.write', 'files.preview',
  'shell.exec', 'terminal',
  'git.read', 'git.write',
  'rewind.snapshot', 'worktree.managed',
]

const LINK_STATE_KEYS: Record<string, string> = {
  idle: 'workspaceTargets.linkState.idle',
  connecting: 'workspaceTargets.linkState.connecting',
  connected: 'workspaceTargets.linkState.connected',
  disconnected: 'workspaceTargets.linkState.disconnected',
  'host-identity-changed': 'workspaceTargets.linkState.hostIdentityChanged',
}

export default function WorkspaceTargetsSection() {
  const { t } = useTranslation()
  const baseId = useId()
  const [targets, setTargets] = useState<WorkspaceTargetInfo[]>([])
  const [distros, setDistros] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [kind, setKind] = useState<'wsl' | 'ssh'>('wsl')
  const [distro, setDistro] = useState('')
  const [rootPath, setRootPath] = useState('')
  const [host, setHost] = useState('')
  const [user, setUser] = useState('')
  const [port, setPort] = useState('')
  const [fingerprint, setFingerprint] = useState('')

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setTargets(await ipc.workspaceListTargets())
      setDistros(await ipc.workspaceListWslDistros())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const draft = useCallback((): WorkspaceTarget => {
    if (kind === 'wsl') return { id: '', kind: 'wsl', label: '', rootPath, authorized: false, distro }
    return {
      id: '',
      kind: 'ssh',
      label: '',
      rootPath,
      authorized: false,
      host,
      user: user || undefined,
      port: port ? Number(port) : undefined,
      hostKeyFingerprint: fingerprint || undefined,
    }
  }, [kind, distro, rootPath, host, user, port, fingerprint])

  const probe = useCallback(async () => {
    setError('')
    try {
      const result = await ipc.workspaceProbeHostKey(draft())
      if (result.ok) setFingerprint(result.fingerprint)
      else setError(t('workspaceTargets.errors.probeFailed'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [draft, t])

  const authorize = useCallback(async () => {
    setError('')
    try {
      await ipc.workspaceAuthorizeTarget(draft())
      setRootPath('')
      setFingerprint('')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [draft, refresh])

  const revoke = useCallback(async (targetId: string) => {
    setError('')
    try {
      await ipc.workspaceRevokeTarget(targetId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [refresh])

  if (isWebUIMode) {
    return (
      <p className="text-ui-sm text-dark-onSurfaceVariant">{t('workspaceTargets.desktopOnly')}</p>
    )
  }

  return (
    <div className="space-y-5">
      <div className="rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/50 p-4">
        <div className="flex items-center gap-2">
          <Server size={16} className="text-md-primary" />
          <span className="text-ui-sm font-medium text-dark-onSurface">{t('workspaceTargets.title')}</span>
        </div>
        <p className="mt-2 text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{t('workspaceTargets.description')}</p>
      </div>

      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-md3-sm border border-md-error/20 bg-md-error/10 px-3 py-2 text-ui-sm text-md-error break-words">
          <AlertCircle size={14} className="mt-0.5 shrink-0" /> {error}
        </p>
      )}

      <div className="space-y-2">
        {targets.length === 0 && (
          <p className="text-ui-sm text-dark-onSurfaceVariant">{t('workspaceTargets.empty')}</p>
        )}
        {targets.map((info) => (
          <div key={info.target.id} className="rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/50 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <ShieldCheck size={14} className={info.target.authorized ? 'text-md-primary' : 'text-md-warning'} />
                  <span className="text-ui-sm font-medium text-dark-onSurface">{info.target.label}</span>
                  <span className="rounded bg-dark-surfaceContainerHighest px-1.5 py-0.5 text-ui-xs text-dark-onSurfaceVariant">
                    {t(`workspaceTargets.kinds.${info.target.kind}`)}
                  </span>
                  <span className="rounded bg-dark-surfaceContainerHighest px-1.5 py-0.5 text-ui-xs text-dark-onSurfaceVariant">
                    {t(LINK_STATE_KEYS[info.linkState] ?? 'workspaceTargets.linkState.idle')}
                  </span>
                </div>
                <p className="mt-1 break-all text-ui-xs text-dark-onSurfaceVariant">{info.target.rootPath}</p>
                {info.target.kind === 'ssh' && info.target.hostKeyFingerprint && (
                  <p className="mt-1 break-all text-ui-xs text-dark-onSurfaceVariant">{info.target.hostKeyFingerprint}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => void revoke(info.target.id)}
                className="md-focus flex items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/15 px-2 py-1 text-ui-xs text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh"
              >
                <Trash2 size={13} /> {t('workspaceTargets.revoke')}
              </button>
            </div>
            <ul className="mt-3 flex flex-wrap gap-1.5">
              {CAPABILITIES.map((capability) => {
                const supported = info.capabilities[capability] === true
                return (
                  <li
                    key={capability}
                    className={`rounded px-1.5 py-0.5 text-ui-xs ${
                      supported
                        ? 'bg-md-primary/10 text-md-primary'
                        : 'border border-md-warning/40 bg-md-warning/10 text-md-warning'
                    }`}
                  >
                    {t(`workspaceTargets.capabilities.${capability}`)}
                    {!supported && ` · ${t('workspaceTargets.unsupported')}`}
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </div>

      <div className="space-y-3 rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/50 p-4">
        <div className="flex items-center gap-2">
          <Plus size={14} className="text-md-primary" />
          <span className="text-ui-sm font-medium text-dark-onSurface">{t('workspaceTargets.addTitle')}</span>
        </div>

        <div className="flex gap-2">
          {(['wsl', 'ssh'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={kind === value}
              onClick={() => setKind(value)}
              className={`rounded-md3-sm border px-3 py-1.5 text-ui-xs transition-colors ${
                kind === value
                  ? 'border-md-primary/40 bg-md-primary/10 text-md-primary'
                  : 'border-dark-onSurfaceVariant/10 text-dark-onSurfaceVariant hover:bg-dark-surfaceContainer'
              }`}
            >
              {t(`workspaceTargets.kinds.${value}`)}
            </button>
          ))}
        </div>

        {kind === 'wsl' ? (
          <div className="space-y-1">
            <label htmlFor={`${baseId}-distro`} className="block text-ui-xs text-dark-onSurfaceVariant">
              {t('workspaceTargets.distro')}
            </label>
            <select
              id={`${baseId}-distro`}
              value={distro}
              onChange={(event) => setDistro(event.target.value)}
              className="w-full rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surface px-2 py-1.5 text-ui-sm text-dark-onSurface"
            >
              <option value="">{t('workspaceTargets.pickDistro')}</option>
              {distros.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1 md:col-span-2">
              <label htmlFor={`${baseId}-host`} className="block text-ui-xs text-dark-onSurfaceVariant">
                {t('workspaceTargets.host')}
              </label>
              <input
                id={`${baseId}-host`}
                value={host}
                onChange={(event) => setHost(event.target.value)}
                className="w-full rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surface px-2 py-1.5 text-ui-sm text-dark-onSurface"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${baseId}-port`} className="block text-ui-xs text-dark-onSurfaceVariant">
                {t('workspaceTargets.port')}
              </label>
              <input
                id={`${baseId}-port`}
                inputMode="numeric"
                value={port}
                onChange={(event) => setPort(event.target.value)}
                className="w-full rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surface px-2 py-1.5 text-ui-sm text-dark-onSurface"
              />
            </div>
            <div className="space-y-1 md:col-span-3">
              <label htmlFor={`${baseId}-user`} className="block text-ui-xs text-dark-onSurfaceVariant">
                {t('workspaceTargets.user')}
              </label>
              <input
                id={`${baseId}-user`}
                value={user}
                onChange={(event) => setUser(event.target.value)}
                className="w-full rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surface px-2 py-1.5 text-ui-sm text-dark-onSurface"
              />
            </div>
            <div className="space-y-1 md:col-span-3">
              <label htmlFor={`${baseId}-fingerprint`} className="block text-ui-xs text-dark-onSurfaceVariant">
                {t('workspaceTargets.fingerprint')}
              </label>
              <div className="flex gap-2">
                <input
                  id={`${baseId}-fingerprint`}
                  value={fingerprint}
                  onChange={(event) => setFingerprint(event.target.value)}
                  className="min-w-0 flex-1 rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surface px-2 py-1.5 text-ui-sm text-dark-onSurface"
                />
                <button
                  type="button"
                  onClick={() => void probe()}
                  className="md-focus flex items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/15 px-2 py-1.5 text-ui-xs text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh"
                >
                  <RefreshCw size={13} /> {t('workspaceTargets.probeHostKey')}
                </button>
              </div>
              <p className="text-ui-xs text-dark-onSurfaceVariant">{t('workspaceTargets.fingerprintHint')}</p>
            </div>
          </div>
        )}

        <div className="space-y-1">
          <label htmlFor={`${baseId}-root`} className="block text-ui-xs text-dark-onSurfaceVariant">
            {t('workspaceTargets.rootPath')}
          </label>
          <input
            id={`${baseId}-root`}
            value={rootPath}
            onChange={(event) => setRootPath(event.target.value)}
            placeholder="/home/dev/project"
            className="w-full rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surface px-2 py-1.5 text-ui-sm text-dark-onSurface"
          />
          <p className="text-ui-xs text-dark-onSurfaceVariant">{t('workspaceTargets.rootPathHint')}</p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void authorize()}
            className="md-focus flex items-center gap-1 rounded-md3-sm bg-md-primary px-3 py-1.5 text-ui-xs font-medium text-md-onPrimary hover:bg-md-primary/90 disabled:opacity-50"
          >
            {loading ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            {t('workspaceTargets.authorize')}
          </button>
          <button
            type="button"
            onClick={() => void refresh()}
            className="md-focus flex items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/15 px-2 py-1.5 text-ui-xs text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh"
          >
            <RefreshCw size={13} /> {t('workspaceTargets.refresh')}
          </button>
        </div>
      </div>
    </div>
  )
}
