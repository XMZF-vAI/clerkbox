/**
 * 分享选集草稿（渲染层唯一持有者）。
 *
 * 草稿按 sessionId 分桶：切换会话不会把上一个会话的勾选、标题、权限或有效期带过来。
 * 草稿只表达「用户勾了什么」，不缓存任何投影结果——确认界面的预览永远由
 * `projectShareSelection` 现算，因此预览看到的就是会发布出去的那一份。
 */
import { create } from 'zustand'
import type { ShareMode } from '../../types/share'
import type { ShareExtraFile } from '../../lib/share-projection'

export type ShareDialogTab = 'compose' | 'mine' | 'received'

export interface ShareDraft {
  title: string
  mode: ShareMode
  ttlMs: number
  /** 工具数据默认排除，只有显式勾选才带上 */
  includeToolData: boolean
  selectedMessageIds: string[]
  selectedAttachmentIds: string[]
  /** FilesPanel 里显式加入的工作区文件（只走附件清单，不插消息行） */
  extraFiles: ShareExtraFile[]
}

export const DEFAULT_SHARE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** 稳定引用：选择器在会话没有草稿时返回它，避免每次渲染都产生新对象 */
const EMPTY_DRAFT: ShareDraft = {
  title: '',
  mode: 'view',
  ttlMs: DEFAULT_SHARE_TTL_MS,
  includeToolData: false,
  selectedMessageIds: [],
  selectedAttachmentIds: [],
  extraFiles: [],
}

export function emptyShareDraft(): ShareDraft {
  return {
    ...EMPTY_DRAFT,
    selectedMessageIds: [],
    selectedAttachmentIds: [],
    extraFiles: [],
  }
}

interface ShareSelectionState {
  open: boolean
  tab: ShareDialogTab
  sessionId: string
  drafts: Record<string, ShareDraft>
  openDialog: (sessionId: string, tab?: ShareDialogTab) => void
  closeDialog: () => void
  setTab: (tab: ShareDialogTab) => void
  patchDraft: (sessionId: string, patch: Partial<ShareDraft>) => void
  toggleMessage: (sessionId: string, messageId: string) => void
  toggleAttachment: (sessionId: string, attachmentId: string) => void
  addExtraFile: (sessionId: string, file: ShareExtraFile) => void
  removeExtraFile: (sessionId: string, path: string) => void
  clearSelection: (sessionId: string) => void
}

function withDraft(state: ShareSelectionState, sessionId: string): ShareDraft {
  return state.drafts[sessionId] ?? EMPTY_DRAFT
}

export const useShareSelection = create<ShareSelectionState>((set) => ({
  open: false,
  tab: 'compose',
  sessionId: '',
  drafts: {},
  openDialog: (sessionId, tab = 'compose') => set({ open: true, sessionId, tab }),
  closeDialog: () => set({ open: false }),
  setTab: (tab) => set({ tab }),
  patchDraft: (sessionId, patch) =>
    set((state) => ({
      drafts: { ...state.drafts, [sessionId]: { ...withDraft(state, sessionId), ...patch } },
    })),
  toggleMessage: (sessionId, messageId) =>
    set((state) => {
      const draft = withDraft(state, sessionId)
      const exists = draft.selectedMessageIds.includes(messageId)
      return {
        drafts: {
          ...state.drafts,
          [sessionId]: {
            ...draft,
            selectedMessageIds: exists
              ? draft.selectedMessageIds.filter((id) => id !== messageId)
              : [...draft.selectedMessageIds, messageId],
          },
        },
      }
    }),
  toggleAttachment: (sessionId, attachmentId) =>
    set((state) => {
      const draft = withDraft(state, sessionId)
      const exists = draft.selectedAttachmentIds.includes(attachmentId)
      return {
        drafts: {
          ...state.drafts,
          [sessionId]: {
            ...draft,
            selectedAttachmentIds: exists
              ? draft.selectedAttachmentIds.filter((id) => id !== attachmentId)
              : [...draft.selectedAttachmentIds, attachmentId],
          },
        },
      }
    }),
  addExtraFile: (sessionId, file) =>
    set((state) => {
      const draft = withDraft(state, sessionId)
      if (draft.extraFiles.some((item) => item.path === file.path)) return state
      return {
        drafts: { ...state.drafts, [sessionId]: { ...draft, extraFiles: [...draft.extraFiles, file] } },
      }
    }),
  removeExtraFile: (sessionId, path) =>
    set((state) => {
      const draft = withDraft(state, sessionId)
      return {
        drafts: {
          ...state.drafts,
          [sessionId]: { ...draft, extraFiles: draft.extraFiles.filter((item) => item.path !== path) },
        },
      }
    }),
  clearSelection: (sessionId) =>
    set((state) => {
      const draft = withDraft(state, sessionId)
      return {
        drafts: {
          ...state.drafts,
          [sessionId]: { ...draft, selectedMessageIds: [], selectedAttachmentIds: [], extraFiles: [] },
        },
      }
    }),
}))

export function useShareDraft(sessionId: string): ShareDraft {
  return useShareSelection((state) => state.drafts[sessionId] ?? EMPTY_DRAFT)
}
