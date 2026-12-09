/**
 * 后台任务空闲唤醒（v2 工作流 + 权限三期子代理）。
 * 源码文本断言：两种宿主都有入口、四条终态都入队并唤醒、唤醒轮守卫齐备。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { SessionContextStore } from '../src/agent-core/session-context'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

const loop = read('src/agent-core/loop.ts')
const useAgent = read('src/hooks/use-agent.ts')
const host = read('electron/agent-host.ts')
const workflowTools = read('src/lib/workflow-tools.ts')

describe('后台子代理终态唤醒', () => {
  it('四条终态通知统一经 pushSubagentNotification（入队 + requestWake）', () => {
    const pushes = loop.match(/pushSubagentNotification\(ctx, formatSubagentNotification\(/g) ?? []
    expect(pushes.length).toBe(4)
    expect(loop).toContain('ctx.pendingSubagentNotifications.push(text)')
    expect(loop).toContain('ctx.requestWake?.()')
    expect(loop).not.toContain('ctx.pendingSubagentNotifications.push(formatSubagentNotification(')
  })
})

describe('两种宿主都装配唤醒', () => {
  it('渲染层：wakeSession 守卫齐全 + ctx.requestWake 挂载', () => {
    expect(useAgent).toContain('const wakeSession = useCallback')
    expect(useAgent).toContain('if (state.streamingSessionIds.has(sessionId)) return')
    expect(useAgent).toContain('if (ctx.pendingSubagentNotifications.length === 0) return')
    expect(useAgent).toContain('const sessionContexts = new SessionContextStore()')
    expect(useAgent).toContain('ctx.registerWakeListener(')
  })

  it('同一会话的多个唤醒入口可以独立卸载', () => {
    const contexts = new SessionContextStore()
    const ctx = contexts.get('shared')
    const scheduledTaskWake = vi.fn()
    const chatWake = vi.fn()
    const removeTaskWake = ctx.registerWakeListener(scheduledTaskWake)
    const removeChatWake = contexts.get('shared').registerWakeListener(chatWake)

    ctx.requestWake?.()
    expect(scheduledTaskWake).toHaveBeenCalledTimes(1)
    expect(chatWake).toHaveBeenCalledTimes(1)

    removeTaskWake()
    ctx.requestWake?.()
    expect(scheduledTaskWake).toHaveBeenCalledTimes(1)
    expect(chatWake).toHaveBeenCalledTimes(2)

    removeChatWake()
    ctx.requestWake?.()
    expect(chatWake).toHaveBeenCalledTimes(2)
  })

  it('主进程宿主：wake 保留原运行来源，不落 user 消息', () => {
    expect(host).toContain('ctx.requestWake = () => this.wakeIdleSession(s)')
    expect(host).toContain('private wakeIdleSession(s: HostSession): void')
    expect(host).toContain('if (s.run || ctx.pendingSubagentNotifications.length === 0) return')
    expect(host).toContain('void this.startRun(s, { ...cmd, content: \'\' }, { ...this.snapshotOrigins.get(s.sessionId), wake: true })')
    expect(host).toContain('this.snapshotOrigins.set(sessionId, snapshotOrigin)')
    expect(host).toContain('const userMsg: Message | null = meta.wake ? null : {')
    expect(host).toContain('if (userMsg) this.persistMessage(s, userMsg)')
    expect(host).toContain('!userMsg ? history')
  })

  it('工作流 settle 仍沿用同一 requestWake 桥（aborted 不唤醒）', () => {
    expect(workflowTools).toContain("if (run.status !== 'aborted') bridge.requestWake()")
  })
})
