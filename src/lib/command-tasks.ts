import { createContext, useCallback, useSyncExternalStore } from 'react'
import type { CommandTaskSnapshot } from '../types/command-task'
import type { CommandTaskNotice } from './command-task-notices'
import { ipc, isCloudRemoteMode } from './ipc-client'

const emptyTasks: CommandTaskSnapshot[] = []
const pairedRefreshMs = 1000
export const CommandTaskNoticesContext = createContext<ReadonlyMap<string, CommandTaskNotice>>(new Map())

interface SessionTaskView {
  tasks: CommandTaskSnapshot[]
  listeners: Set<() => void>
  dispose: () => void
}

const sessionViews = new Map<string, SessionTaskView>()

function updateTasks(view: SessionTaskView, tasks: CommandTaskSnapshot[]): void {
  if (view.tasks.length === tasks.length && view.tasks.every((previous, index) =>
    previous.id === tasks[index].id && previous.revision === tasks[index].revision
  )) return
  view.tasks = tasks
  for (const listener of view.listeners) listener()
}

function subscribeToTasks(sessionId: string, listener: () => void): () => void {
  if (!sessionId) return () => {}
  const existingView = sessionViews.get(sessionId)
  if (existingView) {
    existingView.listeners.add(listener)
  } else {
    const paired = isCloudRemoteMode()
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const view: SessionTaskView = {
      tasks: emptyTasks,
      listeners: new Set([listener]),
      dispose() {
        active = false
        clearTimeout(timer)
        unsubscribe()
      },
    }
    sessionViews.set(sessionId, view)

    const unsubscribe = paired ? () => {} : ipc.onCommandTaskChanged((task) => {
      if (!active || task.sessionId !== sessionId) return
      const previous = view.tasks.find((item) => item.id === task.id)
      if (previous && previous.revision >= task.revision) return
      const tasks = previous ? view.tasks.map((item) => item === previous ? task : item) : [...view.tasks, task]
      updateTasks(view, tasks)
    })
    const refresh = async () => {
      try {
        const tasks = await ipc.listCommandTasks(sessionId)
        if (!active) return
        if (paired) {
          updateTasks(view, tasks)
        } else {
          const merged = new Map(tasks.map((task) => [task.id, task]))
          for (const task of view.tasks) {
            if ((merged.get(task.id)?.revision ?? -1) < task.revision) merged.set(task.id, task)
          }
          updateTasks(view, [...merged.values()])
        }
      } catch {
        // Paired clients retry after the host reconnects.
      } finally {
        if (active && paired) timer = setTimeout(refresh, pairedRefreshMs)
      }
    }
    void refresh()
  }

  return () => {
    const view = sessionViews.get(sessionId)
    if (!view?.listeners.delete(listener) || view.listeners.size > 0) return
    sessionViews.delete(sessionId)
    view.dispose()
  }
}

export function useCommandTasks(sessionId: string): CommandTaskSnapshot[] {
  const subscribe = useCallback((listener: () => void) => subscribeToTasks(sessionId, listener), [sessionId])
  const getSnapshot = useCallback(() => sessionViews.get(sessionId)?.tasks ?? emptyTasks, [sessionId])
  return useSyncExternalStore(subscribe, getSnapshot)
}

export function useCommandTask(sessionId: string, toolCallId: string): CommandTaskSnapshot | undefined {
  const subscribe = useCallback((listener: () => void) => subscribeToTasks(sessionId, listener), [sessionId])
  const getSnapshot = useCallback(
    () => sessionViews.get(sessionId)?.tasks.find((task) => task.toolCallId === toolCallId),
    [sessionId, toolCallId],
  )
  return useSyncExternalStore(subscribe, getSnapshot)
}

export function stopCommandTask(sessionId: string, taskId: string): Promise<boolean> {
  return ipc.stopCommandTask(sessionId, taskId)
}
