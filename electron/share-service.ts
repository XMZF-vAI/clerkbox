/**
 * 分享服务的桌面装配与只读 HTTP 路由。
 *
 * 与 `electron/remote-access.ts` / `workers/remote-gateway` 的私有远控配对**完全分开**：
 * 远控是设备配对后长期持有本机能力；这里是「一次性、只读、带有效期与撤销」的公开读取面。
 * 两条线共用任何代码都会把远控的设备身份带进分享载荷。
 *
 * 本模块不 import electron（目录与窗口由 main.ts 注入），因此可以脱离运行时单测。
 */
import * as http from 'http'
import type { ShareService } from '../src/lib/share-store'
import { createShareService, ShareServiceError } from '../src/lib/share-store'
import type { ShareAttachmentManifestEntry } from '../src/types/share'

export interface DesktopShareServiceOptions {
  storageDir: string
  /** 只读地址基址；分享服务未在运行时返回 null（不伪造 URL） */
  baseUrl: () => string | null
  now?: () => number
}

export function createDesktopShareService(options: DesktopShareServiceOptions): ShareService {
  return createShareService({
    storageDir: options.storageDir,
    ...(options.now ? { now: options.now } : {}),
    baseUrl: options.baseUrl,
  })
}

/**
 * 附件的响应头：永远 `Content-Disposition: attachment` + `nosniff`。
 *
 * 主动内容（HTML / 脚本 / SVG / 可执行）一律降级成 `application/octet-stream`，
 * 浏览器既不会内联渲染也不会按声明类型执行；其余类型即便声明是图片/文本，也只是下载。
 */
export function shareAttachmentResponseHeaders(entry: ShareAttachmentManifestEntry): Record<string, string> {
  const filename = entry.name.replace(/[\x00-\x1f"\\/]/g, '_') || 'attachment'
  const encoded = encodeURIComponent(filename)
  return {
    'Content-Type': entry.inert ? 'application/octet-stream' : entry.mimeType,
    'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encoded}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function statusForError(code: ShareServiceError['code']): number {
  switch (code) {
    case 'share-not-found':
      return 404
    case 'share-expired':
    case 'share-revoked':
      return 410
    case 'share-mode-view-only':
      return 403
    case 'share-attachment-missing':
      return 404
    default:
      return 400
  }
}

/**
 * 公开只读路由：`/share/<token>` 与 `/share/<token>/attachments/<attachmentId>`。
 *
 * 刻意**不**走 WebUI 的 `x-webui-token` 门：这条路径的凭据就是分享令牌本身，
 * 有效期与撤销状态由分享服务在每次读取时重新判定（正文与附件都判）。
 * 返回 true 表示请求已被本路由接管。
 */
export async function handleShareHttpRequest(
  service: ShareService,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url || '/', 'http://localhost')
  if (!url.pathname.startsWith('/share/')) return false
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return true
  }

  const segments = url.pathname.split('/').filter(Boolean)
  // ['share', token] 或 ['share', token, 'attachments', attachmentId]
  const token = segments[1] ? decodeURIComponent(segments[1]) : ''
  if (!token) {
    sendJson(res, 404, { error: 'Not found' })
    return true
  }

  try {
    if (segments.length === 2) {
      const snapshot = await service.read(token)
      sendJson(res, 200, { snapshot })
      return true
    }
    if (segments.length === 4 && segments[2] === 'attachments') {
      const attachmentId = decodeURIComponent(segments[3] || '')
      const { entry, bytes } = await service.readAttachment(token, attachmentId)
      res.writeHead(200, { ...shareAttachmentResponseHeaders(entry), 'Content-Length': String(bytes.length) })
      res.end(req.method === 'HEAD' ? undefined : bytes)
      return true
    }
    sendJson(res, 404, { error: 'Not found' })
    return true
  } catch (error) {
    if (error instanceof ShareServiceError) {
      // 到期/撤销统一 410：正文与附件走同一套判定，撤销会同时关掉附件访问
      sendJson(res, statusForError(error.code), { error: error.code })
      return true
    }
    sendJson(res, 500, { error: 'share-unavailable' })
    return true
  }
}
