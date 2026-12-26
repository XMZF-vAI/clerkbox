/**
 * 会话归档 / 恢复的纯逻辑（渲染层与 node 单测共用）。
 *
 * 归档的语义是「从日常入口隐退」而不是删除：消息、标题、工作目录、harness 一律原样保留，
 * 也不走会话删除流程（因此不会连带回收快照、后台任务与宿主运行态）。
 */

/** 归档会话后要顶上的那个会话：先同项目，再任意活动会话，都没有则交回调用方新建 */
export function pickReplacementSessionId(
  sessions: Array<{ id: string; projectId?: string | null; workingDir?: string; archivedAt?: number }>,
  archivedId: string,
): string | null {
  const archived = sessions.find((session) => session.id === archivedId)
  const active = sessions.filter((session) => session.id !== archivedId && !session.archivedAt)
  if (active.length === 0) return null
  if (archived?.projectId) {
    const byProject = active
      .filter((session) => session.projectId === archived.projectId)
      .sort((a, b) => (a.id < b.id ? -1 : 1))[0]
    if (byProject) return byProject.id
  }
  const sameProject = archived?.workingDir?.trim()
  if (sameProject) {
    const sibling = active
      .filter((session) => (session.workingDir ?? '').trim() === sameProject)
      .sort((a, b) => (a.id < b.id ? -1 : 1))[0]
    if (sibling) return sibling.id
  }
  return active[0]!.id
}

/** 归档列表的排序与筛选：按归档时间倒序，标题/目录命中关键词 */
export function filterArchivedSessions<T extends { title: string; workingDir?: string; archivedAt?: number }>(
  sessions: T[],
  query: string,
): T[] {
  const keyword = query.trim().toLowerCase()
  return sessions
    .filter((session) => typeof session.archivedAt === 'number')
    .filter((session) => !keyword || `${session.title} ${session.workingDir ?? ''}`.toLowerCase().includes(keyword))
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
}
