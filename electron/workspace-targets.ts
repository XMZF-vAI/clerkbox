/**
 * 工作区目标注册表：已授权目标 + 各自的链接状态。
 *
 * 只存「连接身份 + 目标自己的路径 + 主机公钥指纹」，永远不存密钥、口令或 token——
 * 凭据一律由系统（OpenSSH 配置 / agent、wsl.exe）管理。
 *
 * 链接状态显式保存：断连 / 主机身份变更之后，任何执行请求都会在这里被拒，
 * 不会因为「找不到远端」而悄悄退回到本机。
 */
import os from 'os'
import type { WorkspaceLinkEvent, WorkspaceLinkState, WorkspaceTarget } from '../src/types/workspace-target'
import {
  WorkspaceTargetError,
  createLocalTarget,
  nextLinkState,
  parseWorkspaceTarget,
  revokeTarget,
  serializeWorkspaceTarget,
} from '../src/agent-core/workspace-target'

export class WorkspaceTargetRegistry {
  private readonly targets = new Map<string, WorkspaceTarget>()
  private readonly links = new Map<string, WorkspaceLinkState>()
  private readonly sessionTargets = new Map<string, string>()

  /** 本机目标永远存在且恒为 connected（它不是一条需要建连的链路）。 */
  local(rootPath: string = os.homedir()): WorkspaceTarget {
    return createLocalTarget(rootPath)
  }

  /** 登记一个目标。未授权的目标可以先登记（等用户点授权），但不可执行。 */
  upsert(target: WorkspaceTarget): WorkspaceTarget {
    const parsed = parseWorkspaceTarget(JSON.parse(serializeWorkspaceTarget(target)))
    this.targets.set(parsed.id, parsed)
    if (!this.links.has(parsed.id)) this.links.set(parsed.id, 'idle')
    return parsed
  }

  get(id: string): WorkspaceTarget | undefined {
    if (!id || id === 'local') return this.local()
    return this.targets.get(id)
  }

  /** 取一个可执行的目标；不存在就抛错，绝不退回本机。 */
  require(id: string | undefined): WorkspaceTarget {
    if (!id || id === 'local') return this.local()
    const target = this.targets.get(id)
    if (!target) throw new WorkspaceTargetError('workspace-target-invalid', `unknown workspace target '${id}'`)
    return target
  }

  list(): WorkspaceTarget[] {
    return [...this.targets.values()]
  }

  remove(id: string): void {
    this.targets.delete(id)
    this.links.delete(id)
  }

  revoke(id: string): WorkspaceTarget | undefined {
    const target = this.targets.get(id)
    if (!target) return undefined
    const next = revokeTarget(target)
    this.targets.set(id, next)
    this.links.set(id, 'disconnected')
    return next
  }

  linkState(id: string | undefined): WorkspaceLinkState {
    if (!id || id === 'local') return 'connected'
    return this.links.get(id) ?? 'idle'
  }

  /** 状态迁移只有这一条入口：非法迁移在这里抛错，调用方拿不到「静默保持原状」。 */
  applyLinkEvent(id: string, event: WorkspaceLinkEvent): WorkspaceLinkState {
    if (!id || id === 'local') return 'connected'
    const target = this.targets.get(id)
    if (!target) throw new WorkspaceTargetError('workspace-target-invalid', `unknown workspace target '${id}'`)
    const next = nextLinkState(this.linkState(id), event)
    this.links.set(id, next)
    return next
  }

  /** 主机身份变更：进入终态，之后的重连必须先由用户重新授权 + 重新钉指纹。 */
  markHostIdentityChanged(id: string): WorkspaceLinkState {
    return this.applyLinkEvent(id, 'host-key-changed')
  }

  /** 会话 → 目标 id 的映射（缺省 = 本机）。目标选择与会话绑定，不是一个全局开关。 */
  setSessionTarget(sessionId: string, targetId: string | undefined): void {
    if (!targetId || targetId === 'local') this.sessionTargets.delete(sessionId)
    else this.sessionTargets.set(sessionId, targetId)
  }

  sessionTarget(sessionId: string): string | undefined {
    return this.sessionTargets.get(sessionId)
  }

  /** 落库用：只导出序列化后的目标定义（无凭据）。 */
  snapshot(): string[] {
    return this.list().map((target) => serializeWorkspaceTarget(target))
  }

  snapshotSessionTargets(): Record<string, string> {
    return Object.fromEntries(this.sessionTargets)
  }

  /** 恢复：坏条目跳过而不是让整份配置失效；被改过的 id 会被重算。 */
  hydrate(rows: unknown): void {
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      try {
        this.upsert(parseWorkspaceTarget(row))
      } catch {
        /* 坏条目丢弃：一份坏配置不该让所有目标都不可用 */
      }
    }
  }

  hydrateSessionTargets(rows: unknown): void {
    if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return
    for (const [sessionId, targetId] of Object.entries(rows as Record<string, unknown>)) {
      if (typeof targetId !== 'string' || !targetId) continue
      if (!this.targets.has(targetId)) continue
      this.sessionTargets.set(sessionId, targetId)
    }
  }
}

export const workspaceTargets = new WorkspaceTargetRegistry()
