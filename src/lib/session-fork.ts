/**
 * 会话分叉的纯逻辑（对标 ZCode 的 stable-fork-target + session-fork）。
 *
 * 只做「选前缀 + 判边界 + 出新 ID」：不碰存储、不碰进程边界，
 * 因此 SQLite 与 JSON 两个引擎、渲染层与 node 单测共用同一份判定。
 *
 * 与 ZCode 的两处刻意不同：
 * 1. ZCode 是 append-only + branch cut，分叉要重建整套 id 映射（message/part/toolCall/turn）；
 *    本项目消息是「一行一条、工具调用与结果同列」，所以只需换行 id 与 session_id，
 *    toolCallId ↔ tool_result 的配对天然保持闭合。
 * 2. ZCode 允许把锚点回溯到最近的可撤回用户消息；本项目的分叉锚点必须精确命中，
 *    锚点不存在或工具序列没闭合一律拒绝，绝不悄悄换一个位置分叉。
 */
import type { MessageRow } from '../types/ipc'
import { mapMessageRows, parseFileCheckpoints, parseToolCalls, parseToolResults } from './chat-row'
import { historyVersion } from './history-version'

/**
 * 持久化行的历史版本：两个端口都必须走这一个入口（行 → 内存消息 → 指纹），
 * 任何一侧自己拼一遍 JSON 都会让并发校验要么永远对不上、要么永远误判。
 */
export function forkHistoryVersion(rows: MessageRow[]): string {
  return historyVersion(mapMessageRows(rows))
}

export type ForkRejection =
  | 'source-not-found'
  | 'anchor-not-found'
  | 'anchor-not-closed'
  | 'history-changed'

/** 渲染层可见的失败原因（拒绝原因 + 会话忙 + 宿主失败） */
export type ForkError = ForkRejection | 'session-busy' | 'host-failed'

/** 主进程抛出的 `fork-*` 文案 → 稳定的失败原因（界面上按它出文案，不显示原始英文） */
export function forkErrorFromMessage(message: string): ForkError {
  const known: ForkRejection[] = ['source-not-found', 'anchor-not-found', 'anchor-not-closed', 'history-changed']
  const matched = known.find((code) => message.includes(`fork-${code}`))
  return matched ?? 'host-failed'
}

export interface ForkPlan {
  /** 要复制到新会话的有序前缀（含锚点） */
  prefix: MessageRow[]
  /** 前缀里引用到的快照正文名（beforeRef），主进程据此把正文复制到新会话目录 */
  snapshotRefs: string[]
}

export type ForkDecision = { ok: true; plan: ForkPlan } | { ok: false; error: ForkRejection }

/**
 * 锚点是否落在「完整调用与结果闭合」的边界上。
 *
 * 本项目把 tool_calls 与 tool_results 存在同一行，所以一条消息就是一个完整的工具序列；
 * 但流式/中断会留下「有调用、缺结果」的行 —— 从那里分叉等于把半截工具序列交给模型，
 * 模型会看到调用却没有结果。宁可拒绝，也不能造出这种历史。
 */
export function isClosedToolBoundary(row: MessageRow): boolean {
  const calls = parseToolCalls(row.tool_calls) ?? []
  if (calls.length === 0) return true
  const results = parseToolResults(row.tool_results) ?? []
  const answered = new Set(results.map((result) => result.toolCallId))
  return calls.every((call) => answered.has(call.id))
}

/** 前缀里引用到的快照正文名（去重）；正文缺失不影响分叉本身，只影响分叉后的文件回滚 */
export function collectSnapshotRefs(rows: MessageRow[]): string[] {
  const refs = new Set<string>()
  for (const row of rows) {
    for (const checkpoint of parseFileCheckpoints(row.file_checkpoints) ?? []) {
      if (checkpoint.beforeRef) refs.add(checkpoint.beforeRef)
    }
  }
  return [...refs]
}

/**
 * 选出分叉前缀。
 * expectedHistoryVersion 由调用方用 forkHistoryVersion 算好后传入，
 * 与主进程在事务内重算的口径一致，避免两端口径漂移导致永远对不上或永远误判。
 */
export function planSessionFork(
  rows: MessageRow[],
  anchorMessageId: string,
  expectedHistoryVersion?: string,
): ForkDecision {
  if (expectedHistoryVersion && forkHistoryVersion(rows) !== expectedHistoryVersion) {
    return { ok: false, error: 'history-changed' }
  }
  const anchorIndex = rows.findIndex((row) => row.id === anchorMessageId)
  if (anchorIndex < 0) return { ok: false, error: 'anchor-not-found' }
  const anchor = rows[anchorIndex]!
  if (!isClosedToolBoundary(anchor)) return { ok: false, error: 'anchor-not-closed' }
  const prefix = rows.slice(0, anchorIndex + 1)
  return { ok: true, plan: { prefix, snapshotRefs: collectSnapshotRefs(prefix) } }
}

/** 新会话 id：与渲染层 createEmptySession 同形状，主进程与渲染层都能生成 */
export function makeForkSessionId(now: number = Date.now()): string {
  return `sess-${now}-${Math.random().toString(36).slice(2, 8)}`
}

/** 新消息 id：与 agent-core 的 makeId 同形状；messages.id 是全局主键，分叉必须换新 */
export function makeForkMessageId(now: number = Date.now()): string {
  return `msg-${now}-${Math.random().toString(36).slice(2, 8)}`
}

/** 把前缀行改写成属于新会话的行（换 id + session_id，其余列原样保留） */
export function forkMessageRows(prefix: MessageRow[], newSessionId: string, makeId: () => string): MessageRow[] {
  return prefix.map((row) => ({ ...row, id: makeId(), session_id: newSessionId }))
}
