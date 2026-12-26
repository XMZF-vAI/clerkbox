import { create } from 'zustand'
import { DEFAULT_SIDEBAR_WIDTH, clampSidebarWidth } from '../lib/sidebar-width'

const SIDEBAR_WIDTH_KEY = 'clerkbox.sidebarWidth'

function readStoredSidebarWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_SIDEBAR_WIDTH
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY)
    return raw === null ? DEFAULT_SIDEBAR_WIDTH : clampSidebarWidth(Number(raw), window.innerWidth)
  } catch {
    return DEFAULT_SIDEBAR_WIDTH
  }
}

interface UIState {
  showTaskPanel: boolean
  showSkillStore: boolean
  showScheduledTasks: boolean
  showKnowledge: boolean
  /** 命令面板开关（Ctrl/Cmd+K） */
  commandPaletteOpen: boolean
  /** 桌面端侧边栏折叠态（从 App 提升到 store，供快捷键/命令面板驱动） */
  sidebarCollapsed: boolean
  sidebarWidth: number
  /** VIBE 会话抽屉独立于常规侧栏偏好。 */
  vibeSidebarOpen: boolean
  setShowTaskPanel: (show: boolean) => void
  setShowSkillStore: (show: boolean) => void
  setShowScheduledTasks: (show: boolean) => void
  setShowKnowledge: (show: boolean) => void
  closeAuxiliaryPages: () => void
  setCommandPaletteOpen: (open: boolean) => void
  toggleSidebar: () => void
  setSidebarWidth: (width: number) => void
  toggleVibeSidebar: () => void
  setVibeSidebarOpen: (open: boolean) => void
}

export const useUIStore = create<UIState>((set) => ({
  showTaskPanel: false,
  showSkillStore: false,
  showScheduledTasks: false,
  showKnowledge: false,
  commandPaletteOpen: false,
  sidebarCollapsed: false,
  sidebarWidth: readStoredSidebarWidth(),
  vibeSidebarOpen: false,
  setShowTaskPanel: (show) => set({ showTaskPanel: show }),
  setShowSkillStore: (show) => set({ showSkillStore: show, ...(show ? { showScheduledTasks: false, showKnowledge: false } : {}) }),
  setShowScheduledTasks: (show) => set({ showScheduledTasks: show, ...(show ? { showSkillStore: false, showKnowledge: false } : {}) }),
  setShowKnowledge: (show) => set({ showKnowledge: show, ...(show ? { showSkillStore: false, showScheduledTasks: false } : {}) }),
  closeAuxiliaryPages: () => set({ showKnowledge: false, showSkillStore: false, showScheduledTasks: false }),
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  setSidebarWidth: (width) => {
    const viewport = typeof window !== 'undefined' ? window.innerWidth : 1280
    const next = clampSidebarWidth(width, viewport)
    if (typeof window !== 'undefined') {
      try { window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next)) } catch { /* 隐私模式下忽略持久化失败 */ }
    }
    set({ sidebarWidth: next })
  },
  toggleVibeSidebar: () => set((state) => ({ vibeSidebarOpen: !state.vibeSidebarOpen })),
  setVibeSidebarOpen: (open) => set({ vibeSidebarOpen: open }),
}))
