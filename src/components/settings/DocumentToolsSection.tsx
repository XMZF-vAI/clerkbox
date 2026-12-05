/**
 * 文档工具列表（设置 → 对话与工具 → 文档工具）。
 *
 * 三种来源必须在视觉上一眼可分：
 *  - 官方管理版本：校验过来源与校验和的固定版本，附许可与下载地址；
 *  - 系统已装工具：PATH / 已知位置探测到的版本，来源是用户自己的安装；
 *  - 无受支持构建：本平台没有可验证的官方构建，下载按钮不出现（如实说明，不给假地址）。
 * 禁用开关是真的断路：主进程解析路径会拒绝给被禁用的工具，技能脚本随之拒绝使用。
 */
import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Download, Loader2, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react'
import { ipc, isWebUIMode } from '../../lib/ipc-client'
import type { DocumentToolActionResult, DocumentToolErrorCode, DocumentToolInfo, DocumentToolStatus } from '../../types/document-tools'

const ERROR_KEYS: Record<DocumentToolErrorCode, string> = {
  'unknown-tool': 'documentTools.errors.unknownTool',
  'unsupported-platform': 'documentTools.errors.unsupportedPlatform',
  'tool-disabled': 'documentTools.errors.toolDisabled',
  offline: 'documentTools.errors.offline',
  'network-error': 'documentTools.errors.networkError',
  'permission-denied': 'documentTools.errors.permissionDenied',
  'checksum-mismatch': 'documentTools.errors.checksumMismatch',
  'signature-invalid': 'documentTools.errors.signatureInvalid',
  'size-limit-exceeded': 'documentTools.errors.sizeLimitExceeded',
  'unsafe-archive': 'documentTools.errors.unsafeArchive',
  'not-installed': 'documentTools.errors.notInstalled',
  'invalid-catalog': 'documentTools.errors.invalidCatalog',
  'io-error': 'documentTools.errors.ioError',
  'desktop-only': 'documentTools.errors.desktopOnly',
}

const STATUS_STYLE: Record<DocumentToolStatus, { badge: string; icon: typeof ShieldCheck | null }> = {
  managed: { badge: 'border-md-primary/40 bg-md-primary/10 text-md-primary', icon: ShieldCheck },
  system: { badge: 'border-dark-onSurfaceVariant/25 bg-dark-surfaceContainerHighest text-dark-onSurfaceVariant', icon: Check },
  missing: { badge: 'border-dark-onSurfaceVariant/25 bg-dark-surfaceContainerHighest text-dark-onSurfaceVariant', icon: null },
  unsupported: { badge: 'border-md-warning/40 bg-md-warning/10 text-md-warning', icon: AlertCircle },
  disabled: { badge: 'border-md-error/40 bg-md-error/10 text-md-error', icon: null },
}

function Toggle({ label, description, checked, disabled, onChange }: {
  label: string
  description: string
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
}) {
  const descriptionId = useId()
  return (
    <label className={`flex min-h-12 items-center justify-between gap-4 px-4 py-3 ${disabled ? 'opacity-60' : 'cursor-pointer hover:bg-dark-surfaceContainer/60'}`}>
      <span className="min-w-0">
        <span className="block text-ui-sm font-medium text-dark-onSurface">{label}</span>
        <span id={descriptionId} className="mt-1 block text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{description}</span>
      </span>
      <span className="relative shrink-0">
        <input
          type="checkbox"
          role="switch"
          aria-label={label}
          aria-describedby={descriptionId}
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          className="peer sr-only"
        />
        <span aria-hidden className={`block h-6 w-11 rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-md-primary peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-dark-surface ${checked ? 'border-md-primary bg-md-primary' : 'border-dark-onSurfaceVariant/30 bg-dark-surfaceContainerHighest'}`} />
        <span aria-hidden className={`absolute left-1 top-1 h-4 w-4 rounded-full transition-transform motion-reduce:transition-none ${checked ? 'translate-x-5 bg-md-onPrimary' : 'bg-dark-onSurfaceVariant'}`} />
      </span>
    </label>
  )
}

export default function DocumentToolsSection() {
  const { t } = useTranslation()
  const desktop = !isWebUIMode
  const [tools, setTools] = useState<DocumentToolInfo[]>([])
  const [loading, setLoading] = useState(desktop)
  const [busyTool, setBusyTool] = useState<string | null>(null)
  const [failures, setFailures] = useState<Record<string, DocumentToolErrorCode>>({})

  const reload = useCallback(async () => {
    if (!desktop) return
    setLoading(true)
    try {
      setTools(await ipc.documentToolsList())
    } finally {
      setLoading(false)
    }
  }, [desktop])

  useEffect(() => { void reload() }, [reload])

  const apply = useCallback((toolId: string, result: DocumentToolActionResult) => {
    if (result.ok) {
      setFailures((current) => {
        const next = { ...current }
        delete next[toolId]
        return next
      })
      setTools((current) => current.map((tool) => (tool.id === result.tool.id ? result.tool : tool)))
      return
    }
    setFailures((current) => ({ ...current, [toolId]: result.code }))
    if (result.tool) setTools((current) => current.map((tool) => (tool.id === result.tool!.id ? result.tool! : tool)))
  }, [])

  const run = useCallback(async (toolId: string, action: () => Promise<DocumentToolActionResult>) => {
    setBusyTool(toolId)
    try {
      apply(toolId, await action())
    } finally {
      setBusyTool(null)
    }
  }, [apply])

  if (!desktop) {
    return <p className="text-ui-sm text-dark-onSurfaceVariant">{t('documentTools.desktopOnly')}</p>
  }

  return (
    <section className="space-y-3" data-settings-search-target="document-tools">
      <div className="flex items-start justify-between gap-3">
        <p className="text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{t('documentTools.description')}</p>
        <button
          type="button"
          onClick={() => void reload()}
          disabled={loading}
          className="md-focus flex shrink-0 items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/15 px-2.5 py-1.5 text-ui-xs text-dark-onSurfaceVariant transition-colors hover:bg-dark-surfaceContainer disabled:opacity-50"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden />
          {t('documentTools.refresh')}
        </button>
      </div>

      {tools.length === 0 && !loading && (
        <p className="text-ui-sm text-dark-onSurfaceVariant">{t('documentTools.empty')}</p>
      )}

      <div className="space-y-3">
        {tools.map((tool) => {
          const style = STATUS_STYLE[tool.status]
          const StatusIcon = style.icon
          const failure = failures[tool.id]
          const busy = busyTool === tool.id
          const description = t(`documentTools.tools.${tool.id}.description`, { defaultValue: tool.summary })
          return (
            <article key={tool.id} className="rounded-md3-sm border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainer/40">
              <div className="flex flex-wrap items-start justify-between gap-2 px-4 pt-3">
                <div className="min-w-0">
                  <h5 className="text-ui-sm font-semibold text-dark-onSurface">{tool.name}</h5>
                  <p className="mt-0.5 text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{description}</p>
                </div>
                <span className={`flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-ui-xs ${style.badge}`}>
                  {StatusIcon && <StatusIcon size={12} aria-hidden />}
                  {t(`documentTools.statuses.${tool.status}`)}
                </span>
              </div>

              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-4 py-3 text-ui-xs">
                <dt className="text-dark-onSurfaceVariant">{t('documentTools.platform')}</dt>
                <dd className="text-dark-onSurface">{tool.platform.os} / {tool.platform.arch}</dd>
                <dt className="text-dark-onSurfaceVariant">{t('documentTools.version')}</dt>
                <dd className="text-dark-onSurface">{tool.version ?? t('documentTools.unknownVersion')}</dd>
                <dt className="text-dark-onSurfaceVariant">{t('documentTools.source')}</dt>
                <dd className="min-w-0 break-all text-dark-onSurface">
                  {tool.managedPath
                    ? <span>{t('documentTools.managedPath')}: {tool.managedPath}</span>
                    : tool.systemPath
                      ? <span>{t('documentTools.systemPath')}: {tool.systemPath}</span>
                      : <span>{t('documentTools.noSource')}</span>}
                </dd>
                {tool.availableBuild && (
                  <>
                    <dt className="text-dark-onSurfaceVariant">{t('documentTools.license')}</dt>
                    <dd className="min-w-0 break-all text-dark-onSurface">
                      {tool.availableBuild.license} · {tool.availableBuild.sourceUrl}
                    </dd>
                  </>
                )}
              </dl>

              {tool.status === 'unsupported' && (
                <p className="px-4 pb-3 text-ui-xs leading-relaxed text-md-warning">{t('documentTools.noBuildHint')}</p>
              )}

              {failure && (
                <p role="alert" className="flex items-start gap-1.5 px-4 pb-3 text-ui-xs leading-relaxed text-md-error">
                  <AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden />
                  {t(ERROR_KEYS[failure])}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2 border-t border-dark-onSurfaceVariant/10 px-4 py-2.5">
                {tool.availableBuild && (
                  <button
                    type="button"
                    disabled={!tool.canDownload || busy}
                    onClick={() => void run(tool.id, () => ipc.documentToolsDownload(tool.id))}
                    className="md-focus flex items-center gap-1.5 rounded-md3-sm bg-md-primary px-3 py-1.5 text-ui-xs font-medium text-md-onPrimary transition-colors hover:bg-md-primary/90 disabled:opacity-50"
                  >
                    {busy ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Download size={13} aria-hidden />}
                    {tool.updateAvailable ? t('documentTools.update') : t('documentTools.download')}
                  </button>
                )}
                {tool.previousVersion && (
                  <button
                    type="button"
                    disabled={!tool.canRollback || busy}
                    onClick={() => void run(tool.id, () => ipc.documentToolsRollback(tool.id))}
                    className="md-focus flex items-center gap-1.5 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-3 py-1.5 text-ui-xs text-dark-onSurface transition-colors hover:bg-dark-surfaceContainer disabled:opacity-50"
                  >
                    <RotateCcw size={13} aria-hidden />
                    {t('documentTools.rollback', { version: tool.previousVersion })}
                  </button>
                )}
                {!tool.availableBuild && (
                  <span className="text-ui-xs text-dark-onSurfaceVariant">{t('documentTools.noBuild')}</span>
                )}
              </div>

              <div className="border-t border-dark-onSurfaceVariant/10">
                <Toggle
                  label={t('documentTools.disable')}
                  description={t('documentTools.disableHint')}
                  checked={tool.disabled}
                  disabled={busy}
                  onChange={(next) => void run(tool.id, () => ipc.documentToolsSetDisabled(tool.id, next))}
                />
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
