/**
 * 分享确认界面：勾选 → 设置 → **预览将要发布的内容** → 生成链接。
 *
 * 右侧预览不是摘要：它直接渲染 `projectShareSelection` 的输出（脱敏后的真实消息正文与
 * 附件清单），而主进程发布前对同一份投影再跑一次同样的脱敏与限额——所以「确认界面看到的
 * 就是会发布出去的」这条在两侧用的是同一份实现。
 */
import { useCallback, useMemo, useState } from 'react'
import { AlertTriangle, Check, Copy, Link2, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chat-store'
import { toShareableMessages } from '../../lib/chat-row'
import { DEFAULT_SHARE_LIMITS, projectShareSelection } from '../../lib/share-projection'
import type { ShareCreateResult, ShareIssue, ShareIssueCode, ShareMode } from '../../types/share'
import { useShareDraft, useShareSelection } from './share-selection-store'
import { shareApi, ShareFailureError, type ShareFailure } from './share-ipc'
import ShareProjectionPreview from './ShareProjectionPreview'
import { formatShareBytes } from './ShareAttachmentCard'

const ISSUE_KEY: Record<ShareIssueCode, string> = {
  empty_selection: 'share.issues.emptySelection',
  message_count_limit: 'share.issues.messageCount',
  content_size_limit: 'share.issues.contentSize',
  file_count_limit: 'share.issues.fileCount',
  file_size_limit: 'share.issues.fileSize',
  ttl_out_of_range: 'share.issues.ttl',
  invalid_snapshot: 'share.issues.invalid',
  unknown_attachment: 'share.issues.unknownAttachment',
}

const FAILURE_KEY: Record<string, string> = {
  'share-invalid-selection': 'share.errors.invalidSelection',
  'share-ttl-out-of-range': 'share.errors.ttl',
  'share-attachment-missing': 'share.errors.attachmentMissing',
  'share-attachment-too-large': 'share.errors.attachmentTooLarge',
  'share-local-only': 'share.errors.localOnly',
  'share-unavailable': 'share.errors.unavailable',
}

const TTL_OPTIONS: readonly number[] = [
  60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  7 * 24 * 60 * 60 * 1000,
  30 * 24 * 60 * 60 * 1000,
]

function excerpt(content: string): string {
  const flat = content.replace(/\s+/g, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
}

function CopyField({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    } catch (error) {
      console.error('Failed to copy share link:', error)
    }
  }, [value])
  return (
    <div className="space-y-1">
      <span className="block text-ui-xs text-dark-onSurfaceVariant">{label}</span>
      <div className="flex items-center gap-2">
        <input
          readOnly
          value={value}
          aria-label={label}
          onFocus={(event) => event.currentTarget.select()}
          className="min-w-0 flex-1 rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer px-2 py-1 text-ui-xs"
        />
        <button
          type="button"
          onClick={() => void copy()}
          className="md-focus inline-flex min-h-8 items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-1 text-ui-xs hover:bg-dark-surfaceContainerHigh"
        >
          {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
          {copied ? t('share.compose.copied') : t('common.copy')}
        </button>
      </div>
    </div>
  )
}

export default function ShareComposePanel({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const draft = useShareDraft(sessionId)
  const patchDraft = useShareSelection((state) => state.patchDraft)
  const toggleMessage = useShareSelection((state) => state.toggleMessage)
  const toggleAttachment = useShareSelection((state) => state.toggleAttachment)
  const removeExtraFile = useShareSelection((state) => state.removeExtraFile)
  const clearSelection = useShareSelection((state) => state.clearSelection)

  const session = useChatStore((state) => state.sessions.find((item) => item.id === sessionId))
  const messages = session?.messages
  const source = useMemo(() => toShareableMessages(messages ?? []), [messages])
  const candidates = useMemo(
    () => source.filter((message) => message.hidden !== true && message.role !== 'system' && (draft.includeToolData || message.role !== 'tool')),
    [source, draft.includeToolData],
  )

  const projection = useMemo(
    () =>
      projectShareSelection({
        title: draft.title || session?.title || '',
        mode: draft.mode,
        messages: source,
        selectedMessageIds: draft.selectedMessageIds,
        selectedAttachmentIds: draft.selectedAttachmentIds,
        extraFiles: draft.extraFiles,
        includeToolData: draft.includeToolData,
        now: Date.now(),
      }),
    [draft, source, session?.title],
  )

  const [publishing, setPublishing] = useState(false)
  const [result, setResult] = useState<ShareCreateResult | null>(null)
  const [failure, setFailure] = useState<ShareFailure | null>(null)

  const issues: ShareIssue[] = projection.ok ? [] : projection.issues

  const publish = useCallback(async () => {
    if (!projection.ok || publishing) return
    setPublishing(true)
    setFailure(null)
    try {
      // 送去发布的正是预览用的那一份投影：确认界面与发布内容不可能出现两份。
      setResult(await shareApi.create({ projection: projection.projection, ttlMs: draft.ttlMs, mode: draft.mode }))
    } catch (error) {
      setResult(null)
      setFailure(error instanceof ShareFailureError ? error.failure : { code: 'share-unknown', issues: [] })
    } finally {
      setPublishing(false)
    }
  }, [projection, publishing, draft.ttlMs, draft.mode])

  const allSelected = candidates.length > 0 && candidates.every((message) => draft.selectedMessageIds.includes(message.id))

  return (
    <div className="grid min-h-0 gap-4 lg:grid-cols-2">
      {/* 左：选择与设置 */}
      <section className="flex min-h-0 flex-col gap-3">
        <div className="space-y-2 rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
          <label className="block text-ui-xs text-dark-onSurfaceVariant" htmlFor="share-title">{t('share.compose.titleLabel')}</label>
          <input
            id="share-title"
            value={draft.title}
            placeholder={session?.title ?? ''}
            onChange={(event) => patchDraft(sessionId, { title: event.target.value })}
            className="w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer px-2 py-1.5 text-ui-sm"
          />

          <fieldset className="space-y-1">
            <legend className="text-ui-xs text-dark-onSurfaceVariant">{t('share.compose.modeLabel')}</legend>
            {(['view', 'import'] as const).map((mode: ShareMode) => (
              <label key={mode} className="flex items-start gap-2 text-ui-sm">
                <input
                  type="radio"
                  name="share-mode"
                  checked={draft.mode === mode}
                  onChange={() => patchDraft(sessionId, { mode })}
                  className="mt-1"
                />
                <span>
                  <span className="font-medium">{t(mode === 'view' ? 'share.compose.modeView' : 'share.compose.modeImport')}</span>
                  <span className="block text-ui-xs text-dark-onSurfaceVariant">
                    {t(mode === 'view' ? 'share.compose.modeViewHint' : 'share.compose.modeImportHint')}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>

          <label className="block text-ui-xs text-dark-onSurfaceVariant" htmlFor="share-ttl">{t('share.compose.ttlLabel')}</label>
          <select
            id="share-ttl"
            value={draft.ttlMs}
            onChange={(event) => patchDraft(sessionId, { ttlMs: Number(event.target.value) })}
            className="w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surfaceContainer px-2 py-1.5 text-ui-sm"
          >
            {TTL_OPTIONS.map((ttl) => (
              <option key={ttl} value={ttl}>{t(`share.compose.ttl${ttl === TTL_OPTIONS[0] ? 'Hour' : ttl === TTL_OPTIONS[1] ? 'Day' : ttl === TTL_OPTIONS[2] ? 'Week' : 'Month'}`)}</option>
            ))}
          </select>

          <label className="flex items-start gap-2 text-ui-sm">
            <input
              type="checkbox"
              checked={draft.includeToolData}
              onChange={(event) => patchDraft(sessionId, { includeToolData: event.target.checked })}
              className="mt-1"
            />
            <span>
              <span className="font-medium">{t('share.compose.toolData')}</span>
              <span className="block text-ui-xs text-dark-onSurfaceVariant">{t('share.compose.toolDataHint')}</span>
            </span>
          </label>
        </div>

        <div className="flex min-h-0 flex-col rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
          <div className="mb-2 flex items-center gap-2">
            <h3 className="text-ui-sm font-medium">{t('share.compose.selection')}</h3>
            <span className="text-ui-xs text-dark-onSurfaceVariant">
              {t('share.compose.selectedCount', { messages: draft.selectedMessageIds.length, files: draft.selectedAttachmentIds.length + draft.extraFiles.length })}
            </span>
            <button
              type="button"
              onClick={() =>
                patchDraft(sessionId, {
                  selectedMessageIds: allSelected ? [] : candidates.map((message) => message.id),
                })
              }
              className="md-focus ml-auto rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-1 text-ui-xs hover:bg-dark-surfaceContainerHigh"
            >
              {t(allSelected ? 'share.compose.clear' : 'share.compose.selectAll')}
            </button>
          </div>

          {candidates.length === 0 ? (
            <p className="text-ui-sm text-dark-onSurfaceVariant">{t('share.compose.noMessages')}</p>
          ) : (
            <ul className="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
              {candidates.map((message) => (
                <li key={message.id} className="rounded-md3-sm border border-dark-onSurfaceVariant/10 p-2">
                  <label className="flex items-start gap-2 text-ui-sm">
                    <input
                      type="checkbox"
                      checked={draft.selectedMessageIds.includes(message.id)}
                      onChange={() => toggleMessage(sessionId, message.id)}
                      className="mt-1"
                    />
                    <span className="min-w-0">
                      <span className="text-ui-xs text-dark-onSurfaceVariant">{t(`share.roles.${message.role}`)}</span>
                      <span className="block break-words">{excerpt(message.content)}</span>
                    </span>
                  </label>
                  {(message.attachments ?? []).length > 0 && (
                    <ul className="mt-1.5 space-y-1 pl-6">
                      {(message.attachments ?? []).map((attachment) => (
                        <li key={attachment.id}>
                          <label className="flex items-center gap-2 text-ui-xs">
                            <input
                              type="checkbox"
                              checked={draft.selectedAttachmentIds.includes(attachment.id)}
                              onChange={() => toggleAttachment(sessionId, attachment.id)}
                            />
                            <span className="truncate">{attachment.name}</span>
                            {typeof attachment.size === 'number' && <span className="opacity-65">{formatShareBytes(attachment.size)}</span>}
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}

          {draft.extraFiles.length > 0 && (
            <div className="mt-3 space-y-1">
              <h4 className="text-ui-xs text-dark-onSurfaceVariant">{t('share.compose.files')}</h4>
              <ul className="space-y-1">
                {draft.extraFiles.map((file) => (
                  <li key={file.path} className="flex items-center gap-2 text-ui-xs">
                    <span className="min-w-0 flex-1 truncate">{file.name || file.path}</span>
                    {typeof file.size === 'number' && <span className="opacity-65">{formatShareBytes(file.size)}</span>}
                    <button
                      type="button"
                      onClick={() => removeExtraFile(sessionId, file.path)}
                      className="md-focus rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-0.5 hover:bg-dark-surfaceContainerHigh"
                    >
                      {t('share.compose.removeFile')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(draft.selectedMessageIds.length > 0 || draft.extraFiles.length > 0) && (
            <button
              type="button"
              onClick={() => clearSelection(sessionId)}
              className="md-focus mt-2 self-start rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-1 text-ui-xs hover:bg-dark-surfaceContainerHigh"
            >
              {t('share.compose.clearAll')}
            </button>
          )}
        </div>
      </section>

      {/* 右：将要发布的内容（真实投影，不是摘要） */}
      <section className="flex min-h-0 flex-col gap-3">
        <div className="rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
          <h3 className="text-ui-sm font-medium">{t('share.compose.preview')}</h3>
          <p className="mt-1 text-ui-xs text-dark-onSurfaceVariant">{t('share.compose.previewHint')}</p>
          <p className="mt-1 text-ui-xs text-dark-onSurfaceVariant">
            {t('share.compose.limits', {
              messages: DEFAULT_SHARE_LIMITS.maxMessages,
              bytes: formatShareBytes(DEFAULT_SHARE_LIMITS.maxTotalBytes),
              files: DEFAULT_SHARE_LIMITS.maxFiles,
              fileBytes: formatShareBytes(DEFAULT_SHARE_LIMITS.maxFileBytes),
            })}
          </p>
        </div>

        {issues.length > 0 && (
          <ul className="space-y-1 rounded-md3-md border border-md-error/30 p-3 text-ui-xs" role="alert">
            {issues.map((issue, index) => (
              <li key={`${issue.code}-${index}`} className="flex items-start gap-2">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
                <span>
                  {t(ISSUE_KEY[issue.code])}
                  {issue.name ? ` · ${issue.name}` : ''}
                  {issue.limit > 0 ? ` (${issue.actual} / ${issue.limit})` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto rounded-md3-md border border-dark-onSurfaceVariant/10 p-3">
          {projection.ok ? (
            <ShareProjectionPreview messages={projection.projection.messages} attachments={projection.projection.attachments} />
          ) : (
            <p className="text-ui-sm text-dark-onSurfaceVariant">{t('share.compose.previewBlocked')}</p>
          )}
        </div>

        {failure && (
          <p role="alert" className="text-ui-xs text-md-error">
            {t(FAILURE_KEY[failure.code] ?? 'share.errors.unknown')}
          </p>
        )}

        {result ? (
          <div className="space-y-2 rounded-md3-md border border-md-success/30 p-3">
            <p className="flex items-center gap-2 text-ui-sm font-medium">
              <Link2 size={14} aria-hidden />
              {t('share.compose.published')}
            </p>
            {result.url ? <CopyField label={t('share.compose.linkLabel')} value={result.url} /> : <p className="text-ui-xs text-dark-onSurfaceVariant">{t('share.compose.noLinkHint')}</p>}
            <CopyField label={t('share.compose.tokenLabel')} value={result.token} />
            <p className="text-ui-xs text-dark-onSurfaceVariant">
              {t('share.compose.expiresAt', { time: new Date(result.expiresAt).toLocaleString() })}
            </p>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void publish()}
            disabled={!projection.ok || publishing}
            className="md-focus inline-flex min-h-10 items-center justify-center gap-2 rounded-md3-sm bg-md-primary px-4 py-2 text-ui-sm font-medium text-md-onPrimary disabled:opacity-50"
          >
            {publishing && <Loader2 size={14} className="animate-spin" aria-hidden />}
            {t(publishing ? 'share.compose.publishing' : 'share.compose.publish')}
          </button>
        )}
      </section>
    </div>
  )
}
