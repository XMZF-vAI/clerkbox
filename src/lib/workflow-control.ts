/**
 * 工作流停止的门面（仿 subagent-control.ts）：渲染层宿主本地直接 abort，
 * 宿主模式发 workflow.stop 命令给主进程。调用方不感知模式差异。
 */
import { agentClient } from './agent-client'
import { getWorkflowRun, stopWorkflowRun } from './workflow-runtime'
import type { WorkflowManagementList, WorkflowManagementOperation, WorkflowManagementResult } from './workflow-tools'
import { getSessionAgent } from '../hooks/use-agent'
import { isCloudRemoteMode } from '../remote/browser'
import { ipc } from './ipc-client'
import { useChatStore } from '../stores/chat-store'

export async function listWorkflowManagement(sessionId: string): Promise<WorkflowManagementList> {
  if (isCloudRemoteMode()) return { runs: [], saved: [] }
  if (await agentClient.ensureMode() === 'main') {
    const session = useChatStore.getState().sessions.find((item) => item.id === sessionId)
    if (session?.messages.length === 0) {
      const local = getSessionAgent(sessionId)
      if (local) return local.listWorkflows()
    }
    const response = await agentClient.send({ type: 'workflow.list', sessionId })
    if (!response.ok || !response.workflows) throw new Error(response.error || 'workflow-unavailable')
    return response.workflows
  }
  const session = getSessionAgent(sessionId)
  if (!session) throw new Error('workflow-unavailable')
  return session.listWorkflows()
}

export async function submitWorkflowManagement(
  sessionId: string,
  operation: WorkflowManagementOperation,
): Promise<WorkflowManagementResult> {
  if (isCloudRemoteMode()) return { ok: false, error: 'workflow-local-only' }
  if (await agentClient.ensureMode() === 'main') {
    const session = useChatStore.getState().sessions.find((item) => item.id === sessionId)
    if (operation.kind === 'launch' && session?.messages.length === 0) {
      await ipc.dbCreateSession({
        id: session.id, title: session.title, created_at: session.createdAt, updated_at: session.updatedAt,
        working_dir: session.workingDir ?? null, default_work_dir: session.defaultWorkDir ?? null,
        harness_mode: session.harnessMode ?? 'default',
      })
    }
    return agentClient.send({ type: 'workflow.manage', sessionId, operation, settings: getSessionAgent(sessionId)?.getSettings() })
  }
  return getSessionAgent(sessionId)?.manageWorkflow(operation) ?? { ok: false, error: 'workflow-unavailable' }
}

/** 停止单个工作流运行；返回是否受理（运行不存在/已终态时 false） */
export async function stopWorkflowRunControlled(runId: string, sessionId: string): Promise<boolean> {
  const mode = await agentClient.ensureMode()
  if (mode === 'main') {
    const res = await agentClient.send({ type: 'workflow.stop', sessionId, runId })
    return res.ok
  }
  return getWorkflowRun(runId)?.sessionId === sessionId && stopWorkflowRun(runId)
}
