/**
 * 工作区目标（WorkspaceTarget）的数据模型。
 *
 * 两条轴必须分开看：
 * - 设备配对（electron/remote-access.ts）决定**谁操控宿主**；
 * - WorkspaceTarget 决定**任务在哪里运行**。
 *
 * 目标本身不携带任何凭据：SSH 走用户已有的 OpenSSH 配置与 agent，WSL 走用户选中的发行版。
 * 这里出现的 hostKeyFingerprint 是主机公钥指纹（用于识别主机身份变更），不是密钥材料。
 */

/** 目标种类：local=本机；wsl=用户选中的发行版；ssh=用户已授权的 OpenSSH 主机。 */
export type WorkspaceTargetKind = 'local' | 'ssh' | 'wsl'

export interface WorkspaceTargetBase {
  /** 稳定身份。同路径的不同目标 id 必然不同——状态缓存一律按 id + 路径做键。 */
  id: string
  kind: WorkspaceTargetKind
  /** 给人看的名字（不含凭据，不参与身份判定）。 */
  label: string
  /** 目标环境自己命名空间下的根目录（Linux 目标恒为 POSIX 路径）。 */
  rootPath: string
  /** 显式授权：未经用户授权的目标一律不可用。 */
  authorized: boolean
  authorizedAt?: number
}

export interface LocalWorkspaceTarget extends WorkspaceTargetBase {
  kind: 'local'
}

export interface WslWorkspaceTarget extends WorkspaceTargetBase {
  kind: 'wsl'
  /** 用户选中的发行版名（wsl.exe -d <distro>）。 */
  distro: string
}

export interface SshWorkspaceTarget extends WorkspaceTargetBase {
  kind: 'ssh'
  host: string
  user?: string
  port?: number
  /** 已钉住的主机公钥指纹（`SHA256:...`）。指纹变化必须拒绝，绝不静默重试。 */
  hostKeyFingerprint?: string
}

export type WorkspaceTarget = LocalWorkspaceTarget | WslWorkspaceTarget | SshWorkspaceTarget

/** 目标链接状态：中止、断连、重连都要显式传递，绝不在本机错误重试。 */
export type WorkspaceLinkState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'host-identity-changed'

export type WorkspaceLinkEvent =
  | 'connect'
  | 'connected'
  | 'failed'
  | 'disconnect'
  | 'host-key-changed'
  | 'reconnect'
  | 'abort'

/** 目标能力。第一阶段：文件 / shell / 终端 / Git；其余为按能力上线的第二阶段。 */
export type WorkspaceCapability =
  | 'files.read'
  | 'files.write'
  | 'files.preview'
  | 'shell.exec'
  | 'terminal'
  | 'git.read'
  | 'git.write'
  | 'rewind.snapshot'
  | 'worktree.managed'

/** 目标不支持某项能力时抛出的错误码（供 UI/API 如实回报，而不是伪造或降级到本机）。 */
export type WorkspaceTargetErrorCode =
  | 'workspace-target-invalid'
  | 'workspace-target-unauthorized'
  | 'workspace-target-disconnected'
  | 'workspace-target-host-identity-changed'
  | 'workspace-target-capability-unsupported'
  | 'workspace-target-path-invalid'
  | 'workspace-target-encoding-unsupported'
  | 'workspace-target-credentials-rejected'
  | 'workspace-target-aborted'

/** 过 IPC 的目标视图：定义 + 链接状态 + 能力（含显式的不支持清单）。 */
export interface WorkspaceTargetInfo {
  target: WorkspaceTarget
  linkState: WorkspaceLinkState
  capabilities: Record<WorkspaceCapability, boolean>
  /** 该目标上明确不支持的能力（UI 如实展示，不隐藏、不伪造）。 */
  unsupported: WorkspaceCapability[]
}
