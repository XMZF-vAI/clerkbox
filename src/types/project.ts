/**
 * 项目（Project）模型：对齐 ZCode「虚拟项目」语义——
 * 项目是一个逻辑容器，可绑定 0..n 个源文件夹（roots）与至多一个主目录（isPrimary），
 * 会话创建时绑定 projectId，其 cwd 固定为项目主目录（或会话默认工作目录），
 * 其余源文件夹作为 additionalDirectories 提供给 Agent 运行环境。
 * 项目软删除（deleted=true）不删除任何用户文件夹，也不删除会话记录，可随时恢复。
 */

export interface ProjectRoot {
  path: string
  isPrimary: boolean
}

export interface ClerkBoxProject {
  id: string
  name: string
  /** 用户手动改过名则为 true；否则名称跟随主目录（或默认名） */
  nameOverridden: boolean
  roots: ProjectRoot[]
  /** 运行目标（设备）：null/undefined = 本机；其余对应 WorkspaceTarget.id（WSL/SSH 工作区目标） */
  targetId?: string | null
  /** 未删除项目间的排序权重（越小越靠前） */
  position: number
  pinned: boolean
  deleted: boolean
  createdAt: number
  updatedAt: number
}

export interface ProjectSaveInput {
  /** 缺省 = 新建；传入已有项目 id = 编辑 */
  id?: string
  name?: string
  roots: string[]
  primaryRoot?: string | null
  targetId?: string | null
  pinned?: boolean
}

export interface ProjectSummary {
  project: ClerkBoxProject
  sessionCount: number
  lastActiveAt: number
}

export type ProjectSaveResult =
  | { ok: true; project: ClerkBoxProject }
  | {
      ok: false
      code: 'DUPLICATE_ROOTS' | 'MATCHES_DELETED' | 'NOT_FOUND' | 'INVALID_INPUT'
      error: string
      existingProject?: ClerkBoxProject
      deletedProject?: ClerkBoxProject
    }

export interface ProjectPurgeDataInput {
  projectId: string
  /** 必须精确输入「删除」才执行 */
  confirmText: string
  /** 删除该项目下的会话与消息（仅限已软删除项目） */
  deleteSessions: boolean
  /** 清理各源目录下 ClerkBox 自建的 .clerkbox/memory 目录（绝不删除用户文件夹或源码） */
  deleteMemory: boolean
}

export interface ProjectPurgeDataResult {
  ok: boolean
  error?: string
  deletedSessions?: number
  removedMemoryDirs?: number
}
