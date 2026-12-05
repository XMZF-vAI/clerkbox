/**
 * 历史版本指纹（纯函数，渲染层 / 主进程 / node 单测共用）。
 *
 * 为什么单独一个模块：撤回（rewind.ts）与分叉（session-fork.ts）都要用它做乐观并发校验，
 * 而 rewind.ts 顶部引了 i18n —— 主进程的存储层不能为了一个哈希把 i18next 拉进来。
 *
 * 为什么不用 sha256：本模块同时要跑在 Electron 渲染层、主进程和 node 测试里，
 * 而 WebUI 走局域网 http:// 时不是安全上下文，crypto.subtle 直接不存在。
 * 用途只是「自上次读取以来历史变过没有」，不是安全校验。
 */

export function contentFingerprint(text: string): string {
  let h1 = 0x9e3779b9, h2 = 0x243f6a88, h3 = 0xb7e15162, h4 = 0x8fc2bc2
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x85ebca6b) >>> 0
    h2 = Math.imul(h2 ^ (c ^ (i + 1)), 0xc2b2ae35) >>> 0
    h3 = (h3 + Math.imul(c + i, 0x9e3779b1)) >>> 0
    h4 = (h4 ^ Math.imul(c + 0x5bf03635, 0x27d4eb2f)) >>> 0
  }
  h1 = (h1 ^ (h1 >>> 15)) >>> 0
  h2 = (h2 ^ (h2 >>> 16)) >>> 0
  h3 = (h3 ^ (h3 >>> 17)) >>> 0
  h4 = (h4 ^ (h4 >>> 11)) >>> 0
  return `${text.length}:${h1.toString(16)}${h2.toString(16)}${h3.toString(16)}${h4.toString(16)}`
}

/**
 * 与 scope 无关的历史版本：预览与执行之间新增/改写任意一条消息都需要重新确认。
 * 入参只要能被 JSON.stringify 稳定序列化即可（内存 Message[] 或映射后的行）。
 */
export function historyVersion(messages: unknown): string {
  return contentFingerprint(JSON.stringify(messages))
}
