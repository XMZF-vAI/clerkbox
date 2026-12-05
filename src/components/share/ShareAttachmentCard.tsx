/**
 * 分享附件的**非执行**预览。
 *
 * 三条硬约束（收件人拿到的字节是发布者可控内容）：
 *  - 主动内容（HTML / 脚本 / SVG / 可执行）一律 `inert`：不内联、不渲染、不执行，只提供下载；
 *  - 图片只在内联 data URL 且 MIME 是位图时用 `<img>` 呈现（走的是浏览器解码器，不是脚本）；
 *  - 文本只在 `<pre>` 里按纯文本呈现，从不 dangerouslySetInnerHTML。
 * 下载一律 `application/octet-stream` + download 属性，浏览器不会按声明类型打开它。
 */
import { useEffect, useMemo, useState } from 'react'
import { Download, FileText, Image as ImageIcon, Loader2, ShieldAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ShareAttachmentPreview } from '../../types/share'

export interface SharePreviewAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  inert: boolean
  preview: ShareAttachmentPreview
}

const RASTER_IMAGE_MIME = /^image\/(?:png|jpeg|jpg|gif|webp|bmp|avif)$/i
const TEXT_PREVIEW_LIMIT = 4000

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export function formatShareBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

export default function ShareAttachmentCard({
  entry,
  data,
  onLoad,
  loading = false,
}: {
  entry: SharePreviewAttachment
  /** base64 字节；确认界面只有清单没有字节时为 undefined */
  data?: string
  /** 按需读取字节（收件人侧）；每次读取都要重新过有效期与撤销判定 */
  onLoad?: () => void
  loading?: boolean
}) {
  const { t } = useTranslation()
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)

  const textPreview = useMemo(() => {
    if (!data || entry.inert || entry.preview !== 'text') return null
    try {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(decodeBase64(data))
      return text.length > TEXT_PREVIEW_LIMIT ? `${text.slice(0, TEXT_PREVIEW_LIMIT)}…` : text
    } catch {
      return null
    }
  }, [data, entry.inert, entry.preview])

  const imageUrl = useMemo(() => {
    if (!data || entry.inert || entry.preview !== 'image') return null
    // 二次复核 MIME：清单被改写时也不允许出现 image/svg+xml 之类的主动内容内联。
    if (!RASTER_IMAGE_MIME.test(entry.mimeType)) return null
    return `data:${entry.mimeType};base64,${data}`
  }, [data, entry.inert, entry.mimeType, entry.preview])

  useEffect(() => {
    if (!data) {
      setDownloadUrl(null)
      return
    }
    let url: string | null = null
    try {
      url = URL.createObjectURL(new Blob([decodeBase64(data) as unknown as BlobPart], { type: 'application/octet-stream' }))
      setDownloadUrl(url)
    } catch {
      setDownloadUrl(null)
    }
    return () => {
      if (url) URL.revokeObjectURL(url)
    }
  }, [data])

  return (
    <figure className="max-w-full overflow-hidden rounded-md3-md border border-dark-onSurfaceVariant/15 bg-dark-surfaceContainer text-ui-xs">
      {imageUrl && (
        <img src={imageUrl} alt={entry.name} className="max-h-40 max-w-[240px] object-cover" />
      )}
      {textPreview !== null && (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[11px] leading-relaxed">
          {textPreview}
        </pre>
      )}
      <figcaption className="flex flex-wrap items-center gap-2 px-2.5 py-2">
        {entry.inert ? <ShieldAlert size={13} className="shrink-0" aria-hidden /> : entry.preview === 'image' ? <ImageIcon size={13} className="shrink-0" aria-hidden /> : <FileText size={13} className="shrink-0" aria-hidden />}
        <span className="min-w-0 truncate" title={entry.name}>{entry.name}</span>
        <span className="opacity-65">{formatShareBytes(entry.size)}</span>
        {entry.inert && <span className="opacity-75">{t('share.attachment.inert')}</span>}
        {!entry.inert && entry.preview === 'none' && <span className="opacity-65">{t('share.attachment.noPreview')}</span>}
        {downloadUrl && (
          <a
            href={downloadUrl}
            download={entry.name}
            className="md-focus ml-auto inline-flex items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-1 hover:bg-dark-surfaceContainerHigh"
          >
            <Download size={12} aria-hidden />
            {t('share.attachment.download')}
          </a>
        )}
        {!data && onLoad && (
          <button
            type="button"
            onClick={onLoad}
            disabled={loading}
            className="md-focus ml-auto inline-flex items-center gap-1 rounded-md3-sm border border-dark-onSurfaceVariant/20 px-2 py-1 hover:bg-dark-surfaceContainerHigh disabled:opacity-50"
          >
            {loading && <Loader2 size={12} className="animate-spin" aria-hidden />}
            {t('share.attachment.load')}
          </button>
        )}
      </figcaption>
    </figure>
  )
}
