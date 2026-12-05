/**
 * 文档工具的 IPC 面（仅主进程）。
 *
 * 通道全部是「本机能力」：列表查询要起子进程探测系统工具并回吐本机绝对路径，
 * 下载 / 激活 / 回滚 / 禁用都要写盘 —— 所以整组都在 electron/webui-server.ts 的
 * REMOTE_INVOKE_BLOCKLIST 里，远程视图一条都拿不到。
 *
 * 管理器在主进程初始化时创建：它只写清单文件并把清单路径放进 process.env，
 * 之后前台 executeCommand 与后台命令任务派生的子进程都继承同一份环境变量，
 * 「Agent 工具调用」与「应用自己的命令路径」因此解析到同一个稳定绝对路径。
 * 初始化本身不碰网络：没有任何东西会在启动时自动下载。
 */
import { app, ipcMain } from 'electron'
import * as path from 'path'
import { DocumentToolsManager } from './document-tools-manager'
import type { DocumentToolActionResult, DocumentToolInfo } from '../src/types/document-tools'

let manager: DocumentToolsManager | null = null
let initFailure: string | null = null

function ensureManager(): DocumentToolsManager {
  if (manager) return manager
  if (initFailure) throw new Error(initFailure)
  try {
    manager = new DocumentToolsManager({
      rootDir: path.join(app.getPath('userData'), 'document-tools'),
      publishProcessEnv: true,
    })
    return manager
  } catch (error) {
    initFailure = error instanceof Error ? error.message : String(error)
    throw error
  }
}

/** 主进程启动时调用一次；失败只记录，不阻断应用启动（工具不可用不该拖垮整个工作台） */
export function initDocumentTools(): void {
  try {
    ensureManager()
  } catch (error) {
    console.error('[document-tools] initialization failed:', error)
  }
}

/** 供主进程其它模块（未来的工具调用面）解析稳定绝对路径 */
export function getDocumentToolsManager(): DocumentToolsManager | null {
  try {
    return ensureManager()
  } catch {
    return null
  }
}

function unavailable(): DocumentToolActionResult {
  return { ok: false, code: 'io-error', message: initFailure ?? 'Document tools manager is unavailable' }
}

export function registerDocumentToolsIpc(): void {
  ipcMain.handle('documentTools:list', (): DocumentToolInfo[] => {
    try {
      return ensureManager().listTools()
    } catch (error) {
      console.error('[document-tools] list failed:', error)
      return []
    }
  })

  ipcMain.handle('documentTools:download', async (_event, toolId: unknown): Promise<DocumentToolActionResult> => {
    if (typeof toolId !== 'string' || toolId.length === 0) {
      return { ok: false, code: 'unknown-tool', message: 'toolId must be a non-empty string' }
    }
    try {
      return await ensureManager().download(toolId)
    } catch (error) {
      return { ok: false, code: 'io-error', message: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('documentTools:activate', (_event, toolId: unknown, version: unknown): DocumentToolActionResult => {
    if (typeof toolId !== 'string' || typeof version !== 'string' || toolId.length === 0 || version.length === 0) {
      return { ok: false, code: 'unknown-tool', message: 'toolId and version must be non-empty strings' }
    }
    try {
      return ensureManager().activate(toolId, version)
    } catch {
      return unavailable()
    }
  })

  ipcMain.handle('documentTools:rollback', (_event, toolId: unknown): DocumentToolActionResult => {
    if (typeof toolId !== 'string' || toolId.length === 0) {
      return { ok: false, code: 'unknown-tool', message: 'toolId must be a non-empty string' }
    }
    try {
      return ensureManager().rollback(toolId)
    } catch {
      return unavailable()
    }
  })

  ipcMain.handle('documentTools:setDisabled', (_event, toolId: unknown, disabled: unknown): DocumentToolActionResult => {
    if (typeof toolId !== 'string' || toolId.length === 0 || typeof disabled !== 'boolean') {
      return { ok: false, code: 'unknown-tool', message: 'toolId must be a string and disabled must be a boolean' }
    }
    try {
      return ensureManager().setDisabled(toolId, disabled)
    } catch {
      return unavailable()
    }
  })
}
