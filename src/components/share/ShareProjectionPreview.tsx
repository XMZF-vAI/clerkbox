/**
 * 分享正文的只读预览。
 *
 * 确认界面与收件人视图共用这一份：确认界面传入的是 `projectShareSelection` 的输出
 * （脱敏后的真实发布内容），收件人视图传入的是不可变快照——两边看到的是同一种渲染。
 * Markdown 走项目唯一的 `MarkdownContent`（内部转义后再注入，XSS 边界仍在 lib/markdown.ts）。
 */
import { useTranslation } from 'react-i18next'
import { MarkdownContent } from '../chat/MarkdownContent'
import ShareAttachmentCard, { type SharePreviewAttachment } from './ShareAttachmentCard'

export interface SharePreviewMessage {
  id: string
  role: 'user' | 'assistant' | 'tool'
  content: string
  timestamp: number
  attachmentIds: string[]
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  toolResults?: Array<{ toolCallId: string; content: string; isError?: boolean }>
}

const ROLE_LABEL_KEY: Record<SharePreviewMessage['role'], string> = {
  user: 'share.roles.user',
  assistant: 'share.roles.assistant',
  tool: 'share.roles.tool',
}

export default function ShareProjectionPreview({
  messages,
  attachments,
  attachmentData,
  onLoadAttachment,
  loadingAttachmentId,
}: {
  messages: readonly SharePreviewMessage[]
  attachments: readonly SharePreviewAttachment[]
  /** attachmentId → base64；未提供的附件只显示清单项 */
  attachmentData?: Record<string, string>
  /** 收件人按需取字节；确认界面不传（那里只有清单） */
  onLoadAttachment?: (attachmentId: string) => void
  loadingAttachmentId?: string | null
}) {
  const { t } = useTranslation()
  const byId = new Map(attachments.map((entry) => [entry.id, entry]))

  if (messages.length === 0 && attachments.length === 0) {
    return <p className="text-ui-sm text-dark-onSurfaceVariant">{t('share.preview.empty')}</p>
  }

  return (
    <div className="flex flex-col gap-3">
      {messages.map((message) => {
        const linked = message.attachmentIds
          .map((id) => byId.get(id))
          .filter((entry): entry is SharePreviewAttachment => !!entry)
        return (
          <article key={message.id} className="rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer/50 p-3">
            <header className="mb-1.5 flex items-center gap-2 text-ui-xs text-dark-onSurfaceVariant">
              <span className="font-medium">{t(ROLE_LABEL_KEY[message.role])}</span>
              <span className="opacity-65">{new Date(message.timestamp).toLocaleString()}</span>
            </header>
            {message.content.trim() && (
              <div className="min-w-0 break-words text-ui-sm leading-relaxed">
                <MarkdownContent content={message.content} size="compact" />
              </div>
            )}
            {message.toolCalls && message.toolCalls.length > 0 && (
              <div className="mt-2 space-y-1">
                <p className="text-ui-xs text-dark-onSurfaceVariant">{t('share.preview.toolCalls')}</p>
                {message.toolCalls.map((call) => (
                  <pre key={call.id} className="overflow-auto whitespace-pre-wrap break-words rounded-md3-sm bg-dark-surfaceContainerHigh px-2 py-1.5 font-mono text-[11px] leading-relaxed">
                    {`${call.name} ${JSON.stringify(call.arguments)}`}
                  </pre>
                ))}
              </div>
            )}
            {message.toolResults && message.toolResults.length > 0 && (
              <div className="mt-2 space-y-1">
                <p className="text-ui-xs text-dark-onSurfaceVariant">{t('share.preview.toolResults')}</p>
                {message.toolResults.map((result) => (
                  <pre key={result.toolCallId} className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md3-sm bg-dark-surfaceContainerHigh px-2 py-1.5 font-mono text-[11px] leading-relaxed">
                    {result.content}
                  </pre>
                ))}
              </div>
            )}
            {linked.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2">
                {linked.map((entry) => (
                  <ShareAttachmentCard
                    key={entry.id}
                    entry={entry}
                    data={attachmentData?.[entry.id]}
                    onLoad={onLoadAttachment ? () => onLoadAttachment(entry.id) : undefined}
                    loading={loadingAttachmentId === entry.id}
                  />
                ))}
              </div>
            )}
          </article>
        )
      })}
      {/* 只走附件清单的文件（FilesPanel 加入的工作区文件）没有消息行，单独列出来 */}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {attachments
            .filter((entry) => !messages.some((message) => message.attachmentIds.includes(entry.id)))
            .map((entry) => (
              <ShareAttachmentCard
                key={entry.id}
                entry={entry}
                data={attachmentData?.[entry.id]}
                onLoad={onLoadAttachment ? () => onLoadAttachment(entry.id) : undefined}
                loading={loadingAttachmentId === entry.id}
              />
            ))}
        </div>
      )}
    </div>
  )
}
