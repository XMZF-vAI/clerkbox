/**
 * 工作台 Git 审查面板（编程模式专属 tab）。
 *
 * 结构对齐 ZCode 的 GitPane：数据源切换（未暂存/已暂存）+ 变更文件列表（+/- 行数）
 * + 展开懒加载 per-file diff；写操作（提交/推送）走独立弹窗，面板本体保持只读。
 * 刷新 = 打开时拉取 + 操作成功后广播 + 手动刷新按钮；没有 watcher 自动刷新。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleSlash,
  CloudUpload,
  FileDiff,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ipc } from '../../lib/ipc-client'
import { useSettingsStore } from '../../stores/settings-store'
import {
  buildCommitDiffText,
  computeCommitFingerprint,
  decideMessageOverwrite,
  hasModelConfig,
  isStaleCommitResult,
  requestCommitMessage,
  sanitizeDiffForPrompt,
} from '../../lib/commit-message'
import type { GitDiffResult, GitFileChange, GitStatusSummary } from '../../types/ipc'
import DiffView from '../git/DiffView'
import WorktreePanel from '../git/WorktreePanel'
import { useChatStore } from '../../stores/chat-store'
import { emitGitRefresh, useGitStatus } from '../git/use-git'

type SourceId = 'unstaged' | 'staged'

/** 文件行展示：目录弱化、文件名加亮（路径为仓库根相对） */
function FilePathLabel({ path, vibe }: { path: string; vibe?: boolean }) {
  const idx = path.lastIndexOf('/')
  const dir = idx === -1 ? '' : path.slice(0, idx + 1)
  const base = idx === -1 ? path : path.slice(idx + 1)
  return (
    <span className="min-w-0 truncate font-mono text-ui-xs">
      <span className={vibe ? 'text-white/40' : 'text-dark-onSurfaceVariant/55'}>{dir}</span>
      <span className={vibe ? 'text-white/90' : 'text-dark-onSurface'}>{base}</span>
    </span>
  )
}

/** +/- 行数；二进制文件显示 BIN 徽标 */
function ChangeStat({ change }: { change: GitFileChange }) {
  const { t } = useTranslation()
  if (change.added === null && change.removed === null) {
    return (
      <span className="shrink-0 rounded px-1 text-ui-xs font-medium bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant/70">
        BIN
      </span>
    )
  }
  return (
    <span className="flex shrink-0 items-center gap-1 font-mono text-ui-xs">
      {change.kind !== 'deleted' && change.added !== null && change.added > 0 && (
        <span className="text-md-success">+{change.added}</span>
      )}
      {change.kind !== 'added' && change.removed !== null && change.removed > 0 && (
        <span className="text-md-error">-{change.removed}</span>
      )}
      {change.added === 0 && change.removed === 0 && (
        <span className="text-dark-onSurfaceVariant/50">{t('git.noLineChanges')}</span>
      )}
    </span>
  )
}

function KindBadge({ change }: { change: GitFileChange }) {
  const { t } = useTranslation()
  const map: Record<string, { label: string; className: string }> = {
    added: { label: t('git.kind.added'), className: 'text-md-success border-md-success/30' },
    deleted: { label: t('git.kind.deleted'), className: 'text-md-error border-md-error/30' },
    renamed: { label: t('git.kind.renamed'), className: 'text-md-info border-md-info/30' },
    conflict: { label: t('git.kind.conflict'), className: 'text-md-warning border-md-warning/30' },
    untracked: { label: t('git.kind.untracked'), className: 'text-dark-onSurfaceVariant/70 border-dark-onSurfaceVariant/25' },
  }
  const meta = map[change.kind]
  if (!meta) return null
  return (
    <span className={`shrink-0 rounded border px-1 text-ui-xs leading-normal ${meta.className}`}>
      {meta.label}
    </span>
  )
}

// ── 提交弹窗 ──

/** 生成说明的提示态（都只是提示，生成永不代替用户提交） */
type GenerateNotice =
  | { kind: 'noModel' }
  | { kind: 'nothing' }
  | { kind: 'truncated' }
  | { kind: 'kept' }
  | { kind: 'failed'; error: string }

function CommitDialog({
  workDir,
  changes,
  onClose,
}: {
  workDir: string
  changes: GitFileChange[]
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [message, setMessage] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set(changes.map((c) => c.path)))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [notice, setNotice] = useState<GenerateNotice | null>(null)
  const messageRef = useRef<HTMLTextAreaElement>(null)
  const dialogRef = useModalAccessibility(() => { if (!busy) onClose() }, messageRef)

  // ── 生成说明的竞态守卫 ──
  // 输入框当前值与「上一次生成结果」都放 ref：响应到达时读的是**此刻**的真实值，
  // 而不是发起那次点击时闭包里的旧值——否则慢响应会覆盖用户刚敲的字。
  const messageValueRef = useRef('')
  const lastGeneratedRef = useRef<string | null>(null)
  /** 单调递增序号：每次发起 / 取消 / 输入变更都 +1，对不上的响应一律作废 */
  const serialRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const inputsRef = useRef({ workDir, selected })
  inputsRef.current = { workDir, selected }

  const selectedKey = useMemo(() => [...selected].sort().join('\n'), [selected])

  // 目录或勾选变了：在途结果对应的已不是现在的输入，立刻中止并作废
  useEffect(() => {
    serialRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    setGenerating(false)
  }, [workDir, selectedKey])

  // 弹窗卸载：别让慢响应回来写一个已经不存在的输入框
  useEffect(() => () => {
    serialRef.current += 1
    abortRef.current?.abort()
  }, [])

  const allSelected = selected.size === changes.length
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(changes.map((c) => c.path)))
  }
  const toggleOne = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const cancelGeneration = () => {
    serialRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    setGenerating(false)
  }

  /**
   * 生成提交说明：只填输入框，绝不提交。
   * 每次发起都换一个序号 + AbortController，响应回来先过「序号 + 指纹」双闸再决定写不写。
   */
  const generate = async () => {
    // 防连点：上一次还没结束就忽略
    if (generating || abortRef.current) return
    const paths = [...selected]
    if (paths.length === 0) return
    const settings = useSettingsStore.getState()
    const modelSettings = {
      model: settings.model,
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      apiCompat: settings.apiCompat,
      directFetch: settings.directFetch,
    }
    if (!hasModelConfig(modelSettings)) {
      setNotice({ kind: 'noModel' })
      return
    }

    serialRef.current += 1
    const serial = serialRef.current
    const controller = new AbortController()
    abortRef.current = controller
    setGenerating(true)
    setNotice(null)

    let diffText = ''
    try {
      const files = await ipc.gitGetCommitDiff(workDir, paths)
      if (serial !== serialRef.current || controller.signal.aborted) return
      const built = buildCommitDiffText(files)
      if (!built.hasChange) {
        setNotice({ kind: 'nothing' })
        return
      }
      if (built.truncated) setNotice({ kind: 'truncated' })
      // 脱敏：当前 apiKey 逐字替换 + 常见密钥形态兜底 + 系统信封防伪
      diffText = sanitizeDiffForPrompt(built.text, [modelSettings.apiKey])
      const generated = await requestCommitMessage(modelSettings, diffText, controller.signal)

      // 指纹 = 目录 + 勾选 + 实际发出去的 diff；与「此刻的输入」对不上就是过期结果
      const requestFingerprint = computeCommitFingerprint(workDir, paths, diffText)
      const currentFingerprint = computeCommitFingerprint(
        inputsRef.current.workDir,
        [...inputsRef.current.selected],
        diffText,
      )
      if (isStaleCommitResult(
        { serial, fingerprint: requestFingerprint },
        { serial: serialRef.current, fingerprint: currentFingerprint },
      )) return

      // 手写内容保护：输入框里有用户自己敲的字时只提示、不覆盖
      if (decideMessageOverwrite(messageValueRef.current, lastGeneratedRef.current) === 'keep') {
        setNotice({ kind: 'kept' })
        return
      }
      lastGeneratedRef.current = generated
      messageValueRef.current = generated
      setMessage(generated)
    } catch (err) {
      // 被取消 / 被更新的请求顶掉：静默丢弃，不弹错误
      if (serial !== serialRef.current || controller.signal.aborted) return
      setNotice({ kind: 'failed', error: err instanceof Error ? err.message : String(err) })
    } finally {
      if (serial === serialRef.current) {
        abortRef.current = null
        setGenerating(false)
      }
    }
  }

  const submit = async () => {
    if (busy || !message.trim() || selected.size === 0) return
    setBusy(true)
    setFailure(null)
    try {
      await ipc.gitCommit(workDir, message, [...selected])
      emitGitRefresh(workDir)
      onClose()
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return typeof document === 'undefined' ? null : createPortal((
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 animate-fade-in" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}>
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-label={t('git.commitTitle')}
        className="w-[560px] max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-6rem)] bg-dark-surfaceDim text-dark-onSurface rounded-md3-xl border border-dark-onSurfaceVariant/10 flex flex-col shadow-elevation-3 animate-pop-in outline-none overflow-hidden"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !busy) void submit()
        }}
      >
        <div className="px-5 py-3.5 border-b border-dark-onSurfaceVariant/10">
          <h2 className="text-ui-sm font-semibold">{t('git.commitTitle')}</h2>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          <div className="flex items-center justify-between pb-2">
            <label className="flex items-center gap-2 text-ui-xs text-dark-onSurfaceVariant cursor-pointer">
              <input type="checkbox" checked={allSelected} onChange={toggleAll} className="accent-md-primary" />
              {t('git.selectAll')}
            </label>
            <span className="text-ui-xs text-dark-onSurfaceVariant/60">
              {t('git.selectedCount', { count: selected.size })}
            </span>
          </div>
          <div className="rounded-md3-md border border-dark-onSurfaceVariant/10 divide-y divide-dark-onSurfaceVariant/5 max-h-56 overflow-y-auto">
            {changes.map((c) => (
              <label
                key={c.path}
                className="flex items-center gap-2 px-2.5 py-1.5 hover:bg-dark-surfaceContainer cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={selected.has(c.path)}
                  onChange={() => toggleOne(c.path)}
                  className="accent-md-primary shrink-0"
                />
                <FilePathLabel path={c.path} />
                {c.origPath && (
                  <span className="shrink-0 truncate font-mono text-ui-xs text-dark-onSurfaceVariant/45">
                    ← {c.origPath}
                  </span>
                )}
                <span className="ml-auto flex items-center gap-1.5">
                  <KindBadge change={c} />
                  <ChangeStat change={c} />
                </span>
              </label>
            ))}
          </div>
          <textarea
            ref={messageRef}
            aria-label={t('git.commitMessagePlaceholder')}
            value={message}
            onChange={(e) => { messageValueRef.current = e.target.value; setMessage(e.target.value) }}
            placeholder={t('git.commitMessagePlaceholder')}
            rows={3}
            className="md-focus mt-4 w-full resize-none rounded-md3-md border border-dark-onSurfaceVariant/10 bg-dark-surfaceContainer px-3 py-2 text-ui-sm outline-none focus:border-md-primary/50 placeholder:text-dark-onSurfaceVariant/40"
          />
          {notice && (
            <p
              role={notice.kind === 'failed' ? 'alert' : 'status'}
              className="mt-2 break-all rounded-md3-sm bg-dark-surfaceContainerHigh px-2.5 py-1.5 text-ui-xs text-dark-onSurfaceVariant"
            >
              {notice.kind === 'noModel' && t('git.generateNoModel')}
              {notice.kind === 'nothing' && t('git.generateNothing')}
              {notice.kind === 'truncated' && t('git.generateTruncated')}
              {notice.kind === 'kept' && t('git.generateKeptManual')}
              {notice.kind === 'failed' && t('git.generateFailed', { error: notice.error })}
            </p>
          )}
          {failure && (
            <p role="alert" className="mt-2 break-all rounded-md3-sm bg-md-error/10 px-2.5 py-1.5 text-ui-xs text-md-error">{failure}</p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5 py-4 border-t border-dark-onSurfaceVariant/10">
          <button
            type="button"
            onClick={() => { if (generating) cancelGeneration(); else void generate() }}
            disabled={busy || (!generating && selected.size === 0)}
            className="md-focus mr-auto flex min-h-9 items-center gap-1.5 rounded-md3-sm px-3 py-2 text-ui-xs text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh transition-colors disabled:opacity-40"
          >
            {generating ? <X size={13} /> : <Sparkles size={13} />}
            {generating ? t('git.generateCancel') : t('git.generateMessage')}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="md-focus min-h-9 rounded-md3-sm px-4 py-2 text-ui-xs hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant transition-colors disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || !message.trim() || selected.size === 0}
            className="md-focus flex min-h-9 items-center gap-1.5 rounded-md3-sm bg-md-primary px-4 py-2 text-ui-xs font-medium text-md-onPrimary hover:opacity-90 transition-opacity disabled:opacity-40"
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            {busy ? t('git.commitRunning') : t('git.commitButton')}
          </button>
        </div>
      </div>
    </div>
  ), document.body)
}

// ── 推送弹窗 ──

function PushDialog({
  workDir,
  summary,
  onClose,
}: {
  workDir: string
  summary: GitStatusSummary
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const dialogRef = useModalAccessibility(() => { if (!busy) onClose() })

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setFailure(null)
    try {
      const result = await ipc.gitPush(workDir)
      setDone(result.output || t('git.pushDone'))
      emitGitRefresh(workDir)
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return typeof document === 'undefined' ? null : createPortal((
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 animate-fade-in" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}>
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-label={t('git.pushTitle')}
        className="w-[480px] max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-6rem)] bg-dark-surfaceDim text-dark-onSurface rounded-md3-xl border border-dark-onSurfaceVariant/10 flex flex-col shadow-elevation-3 animate-pop-in outline-none overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-dark-onSurfaceVariant/10">
          <h2 className="text-ui-sm font-semibold">{t('git.pushTitle')}</h2>
        </div>
        <div className="min-h-0 overflow-y-auto px-5 py-4 space-y-3 text-ui-sm">
          <div className="flex flex-wrap items-center gap-2">
            <GitBranch size={13} className="text-dark-onSurfaceVariant shrink-0" />
            <span className="font-medium">{summary.branchName}</span>
            <span className="text-dark-onSurfaceVariant/60">
              {summary.upstreamName
                ? t('git.pushUpstream', { upstream: summary.upstreamName, ahead: summary.ahead, behind: summary.behind })
                : t('git.pushNoUpstream')}
            </span>
          </div>
          {done && (
            <pre role="status" className="whitespace-pre-wrap break-all rounded-md3-sm bg-dark-surfaceContainer px-2.5 py-2 text-ui-xs text-md-success">
              {done}
            </pre>
          )}
          {failure && (
            <pre role="alert" className="whitespace-pre-wrap break-all rounded-md3-sm bg-md-error/10 px-2.5 py-2 text-ui-xs text-md-error">
              {failure}
            </pre>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5 py-4 border-t border-dark-onSurfaceVariant/10">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="md-focus min-h-9 rounded-md3-sm px-4 py-2 text-ui-xs hover:bg-dark-surfaceContainerHigh text-dark-onSurfaceVariant transition-colors"
          >
            {done ? t('common.close') : t('common.cancel')}
          </button>
          {!done && (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy}
              className="md-focus flex min-h-9 items-center gap-1.5 rounded-md3-sm bg-md-primary px-4 py-2 text-ui-xs font-medium text-md-onPrimary hover:opacity-90 transition-opacity disabled:opacity-40"
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <CloudUpload size={13} />}
              {busy ? t('git.pushRunning') : t('git.pushButton')}
            </button>
          )}
        </div>
      </div>
    </div>
  ), document.body)
}

// ── 面板本体 ──

export default function GitPanel({
  active,
  vibe,
  workDir,
  onClose,
}: {
  active: boolean
  vibe?: boolean
  workDir?: string
  onClose?: () => void
}) {
  const { t } = useTranslation()
  const { data, loading, error, refresh } = useGitStatus(workDir)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const [source, setSource] = useState<SourceId>('unstaged')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [diffs, setDiffs] = useState<Record<string, GitDiffResult | 'loading'>>({})
  const [showCommit, setShowCommit] = useState(false)
  const [showPush, setShowPush] = useState(false)
  const diffEpochRef = useRef(0)

  // 目录切换或数据刷新后清空 diff 缓存与展开态：缓存按「当时的仓库状态」渲染，不能跨刷新复用
  useEffect(() => {
    diffEpochRef.current += 1
    setDiffs({})
    setExpanded(null)
  }, [workDir, data])

  // Escape 关闭整个 tab（与 tab 栏 X 同义）
  useEffect(() => {
    if (!active) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onClose) onClose()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [active, onClose])

  const changes = source === 'unstaged' ? data?.unstaged ?? [] : data?.staged ?? []
  const totalChanges = (data?.unstaged.length ?? 0) + (data?.staged.length ?? 0)

  const toggleExpand = (path: string) => {
    if (expanded === path) {
      setExpanded(null)
      return
    }
    setExpanded(path)
    const key = `${source}:${path}`
    if (!workDir || diffs[key]) return
    const epoch = diffEpochRef.current
    setDiffs((prev) => ({ ...prev, [key]: 'loading' }))
    ipc
      .gitGetDiff(workDir, path, source)
      .then((res) => { if (diffEpochRef.current === epoch) setDiffs((prev) => ({ ...prev, [key]: res })) })
      .catch(() => {
        if (diffEpochRef.current === epoch) setDiffs((prev) => ({ ...prev, [key]: { path, availability: 'unavailable', patch: null } }))
      })
  }

  const summary = data?.summary
  const canWrite = Boolean(workDir && summary?.isRepository && summary.branchName)

  const emptyHint = useMemo(() => {
    if (!workDir) return null
    if (loading && !data) return t('git.loading')
    if (error) return error
    if (!summary) return null
    if (!summary.isGitAvailable) return t('git.gitMissing')
    if (!summary.isRepository) return t('git.notGitRepo')
    return null
  }, [workDir, loading, data, error, summary, t])

  const renderDiff = (path: string) => {
    const res = diffs[`${source}:${path}`]
    if (!res || res === 'loading') {
      return (
        <div className="flex items-center gap-1.5 px-3 py-2 text-ui-xs text-dark-onSurfaceVariant">
          <Loader2 size={12} className="animate-spin" />
          {t('git.loadingDiff')}
        </div>
      )
    }
    if (res.availability === 'binary') {
      return <div className="px-3 py-2 text-ui-xs text-dark-onSurfaceVariant/70">{t('git.binaryFile')}</div>
    }
    if (res.availability === 'unavailable' || !res.patch) {
      return <div className="px-3 py-2 text-ui-xs text-dark-onSurfaceVariant/70">{t('git.diffUnavailable')}</div>
    }
    return <DiffView patch={res.patch} />
  }

  return (
    <div className={`flex h-full flex-col ${vibe ? 'text-white' : 'bg-dark-surface'}`}>
      {/* 顶部：数据源 + 操作 */}
      <div
        className={`flex min-h-12 shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5 ${
          vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'
        }`}
      >
        <button
          type="button"
          aria-pressed={source === 'unstaged'}
          onClick={() => { setSource('unstaged'); setExpanded(null) }}
          className={`md-focus flex h-9 items-center gap-1.5 rounded-md3-md px-2 text-ui-xs transition-colors ${
            source === 'unstaged'
              ? 'bg-md-primary/15 text-md-primary'
              : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh'
          }`}
        >
          {t('git.source.unstaged')}
          <span className="rounded-full bg-dark-surfaceContainerHigh px-1.5 text-ui-xs">
            {data?.unstaged.length ?? 0}
          </span>
        </button>
        <button
          type="button"
          aria-pressed={source === 'staged'}
          onClick={() => { setSource('staged'); setExpanded(null) }}
          className={`md-focus flex h-9 items-center gap-1.5 rounded-md3-md px-2 text-ui-xs transition-colors ${
            source === 'staged'
              ? 'bg-md-primary/15 text-md-primary'
              : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh'
          }`}
        >
          {t('git.source.staged')}
          <span className="rounded-full bg-dark-surfaceContainerHigh px-1.5 text-ui-xs">
            {data?.staged.length ?? 0}
          </span>
        </button>

        <span className="flex-1" />

        <button
          type="button"
          onClick={() => setShowPush(true)}
          disabled={!canWrite}
          title={t('git.pushTitle')}
          aria-label={t('git.pushTitle')}
          className="md-focus flex h-9 w-9 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface transition-colors disabled:opacity-40"
        >
          <CloudUpload size={14} />
        </button>
        <button
          type="button"
          onClick={() => setShowCommit(true)}
          disabled={!canWrite || totalChanges === 0}
          className="md-focus flex h-9 items-center gap-1.5 rounded-md3-md bg-md-primary/15 px-2 text-ui-xs font-medium text-md-primary hover:bg-md-primary/25 transition-colors disabled:opacity-40"
        >
          <Plus size={13} />
          {t('git.commit')}
        </button>
        <button
          type="button"
          onClick={refresh}
          disabled={!workDir || loading}
          title={t('git.refresh')}
          aria-label={t('git.refresh')}
          className="md-focus flex h-9 w-9 items-center justify-center rounded-md3-sm text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHigh hover:text-dark-onSurface transition-colors disabled:opacity-40"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* 分支行 */}
      <WorktreePanel sessionId={activeSessionId} />
      {summary?.isRepository && (
        <div
          className={`flex h-8 shrink-0 items-center gap-2 border-b px-3 text-ui-xs ${
            vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'
          }`}
        >
          {summary.headRefType === 'detached' ? (
            <span className="flex items-center gap-1.5 text-dark-onSurfaceVariant">
              <CircleSlash size={12} />
              {t('git.detached')}
            </span>
          ) : (
            <span className="flex items-center gap-1.5">
              <GitBranch size={12} className="text-md-primary" />
              <span className="font-medium">{summary.branchName}</span>
            </span>
          )}
          {summary.upstreamName && (summary.ahead > 0 || summary.behind > 0) && (
            <span className="flex items-center gap-1.5 font-mono text-dark-onSurfaceVariant/70">
              {summary.ahead > 0 && <span>↑{summary.ahead}</span>}
              {summary.behind > 0 && <span>↓{summary.behind}</span>}
            </span>
          )}
        </div>
      )}

      {/* 主体 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {emptyHint ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <FileDiff size={22} className="text-dark-onSurfaceVariant/40" />
            <p className="text-ui-xs text-dark-onSurfaceVariant/70">{emptyHint}</p>
          </div>
        ) : changes.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <Check size={22} className="text-md-success/70" />
            <p className="text-ui-xs text-dark-onSurfaceVariant/70">{t('git.noChanges', { source: t(`git.source.${source}`) })}</p>
          </div>
        ) : (
          changes.map((change) => {
            const isOpen = expanded === change.path
            return (
              <div key={`${source}:${change.path}`}>
                <button
                  type="button"
                  onClick={() => toggleExpand(change.path)}
                  className={`md-focus flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left transition-colors ${
                    vibe ? 'hover:bg-white/5' : 'hover:bg-dark-surfaceContainer'
                  }`}
                  aria-expanded={isOpen}
                >
                  {isOpen ? (
                    <ChevronDown size={12} className="shrink-0 text-dark-onSurfaceVariant/60" />
                  ) : (
                    <ChevronRight size={12} className="shrink-0 text-dark-onSurfaceVariant/60" />
                  )}
                  <FilePathLabel path={change.path} vibe={vibe} />
                  <span className="ml-auto flex items-center gap-1.5">
                    <KindBadge change={change} />
                    <ChangeStat change={change} />
                  </span>
                </button>
                {isOpen && <div className="px-3 pb-2">{renderDiff(change.path)}</div>}
              </div>
            )
          })
        )}
      </div>

      {/* 底部错误条（拉取失败但已有旧数据时仍然可见） */}
      {error && data && (
        <div
          className={`flex shrink-0 items-center gap-1.5 border-t px-3 py-1.5 text-ui-xs text-md-error ${
            vibe ? 'border-white/10' : 'border-dark-onSurfaceVariant/10'
          }`}
        >
          <CircleAlert size={12} className="shrink-0" />
          <span className="break-words leading-relaxed">{error}</span>
        </div>
      )}

      {showCommit && workDir && totalChanges > 0 && (() => {
        // 暂存/未暂存可能同时含同一个文件（部分暂存），按路径去重：提交列表以路径为单位
        const seen = new Set<string>()
        const all: GitFileChange[] = []
        for (const c of [...(data?.staged ?? []), ...(data?.unstaged ?? [])]) {
          if (seen.has(c.path)) continue
          seen.add(c.path)
          all.push(c)
        }
        return <CommitDialog workDir={workDir} changes={all} onClose={() => setShowCommit(false)} />
      })()}
      {showPush && workDir && summary && (
        <PushDialog workDir={workDir} summary={summary} onClose={() => setShowPush(false)} />
      )}
    </div>
  )
}
