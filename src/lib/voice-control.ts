/**
 * 语音输入的跨组件控制面。
 *
 * 快捷键（commands.ts）与按钮（VoiceInputButton）之间只通过这份注册表通信：
 * 按钮挂载时登记「开始 / 结束 / 是否正在录音」，卸载时撤销。
 * 没有任何按钮在场（没有聊天输入框）时命令的 when() 为假，快捷键不会凭空启动录音。
 */

export interface VoiceController {
  /** 开始录音；内部已处理配置/配额/权限与焦点校验 */
  start(): void
  /** 结束录音并进入识别 */
  stop(): void
  isRecording(): boolean
}

let current: VoiceController | null = null

/** 登记控制器；返回撤销函数（只撤销自己那一次登记） */
export function registerVoiceController(controller: VoiceController): () => void {
  current = controller
  return () => {
    if (current === controller) current = null
  }
}

export function getVoiceController(): VoiceController | null {
  return current
}
