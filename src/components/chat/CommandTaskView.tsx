import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, Loader2, Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { stopCommandTask } from '../../lib/command-tasks'
import type { CommandTaskSnapshot } from '../../types/command-task'

const STATUS_TONE: Record<CommandTaskSnapshot['status'], string> = {
  running: 'text-md-info',
  background: 'text-md-info',
  succeeded: 'text-md-success',
  failed: 'text-md-error',
  stopped: '',
  timed_out: 'text-md-warning',
}

export function CommandTaskStatus({ task, compact = false }: { task: Pick<CommandTaskSnapshot, 'status'>; compact?: boolean }) {
  const { t } = useTranslation()
  const active = task.status === 'running' || task.status === 'background'
  return (
    <span role="status" className={`inline-flex shrink-0 items-center gap-1.5 text-ui-xs font-medium ${compact ? STATUS_TONE[task.status] : ''}`}>
      <span aria-hidden="true" className={`relative flex h-1.5 w-1.5 shrink-0 ${STATUS_TONE[task.status]}`}>
        {active && <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-50 motion-reduce:animate-none" />}
        <span className="h-full w-full rounded-full bg-current" />
      </span>
      {t(`toolRenderer.commandTask.status.${task.status}`)}
    </span>
  )
}

export function CommandTaskOutput({ task, vibe = false }: {
  task: Pick<CommandTaskSnapshot, 'output' | 'outputTruncated' | 'status'>
  vibe?: boolean
}) {
  const { t } = useTranslation()
  const viewport = useRef<HTMLPreElement>(null)
  const following = useRef(true)
  const [atLatest, setAtLatest] = useState(true)
  const output = useMemo(() => task.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''), [task.output])
  const active = task.status === 'running' || task.status === 'background'

  useLayoutEffect(() => {
    if (viewport.current && following.current) viewport.current.scrollTop = viewport.current.scrollHeight
  }, [output])

  if (!output) {
    return (
      <p className={`py-2 text-ui-xs ${vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant'}`}>
        {t(active ? 'toolRenderer.commandTask.waiting' : 'toolRenderer.noOutput')}
      </p>
    )
  }

  return (
    <div className="min-w-0">
      <div className={`relative rounded-md3-sm border ${vibe ? 'border-white/10 bg-black/25 text-white/90' : 'border-dark-onSurfaceVariant/15 bg-dark-surfaceContainer text-dark-onSurface'}`}>
        <pre
          ref={viewport}
          role="region"
          aria-label={t('toolRenderer.commandTask.output')}
          tabIndex={0}
          onScroll={({ currentTarget }) => {
            const nearBottom = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop < 20
            following.current = nearBottom
            setAtLatest(nearBottom)
          }}
          className="md-focus m-0 max-h-44 overflow-auto overscroll-contain whitespace-pre rounded-md3-sm px-3 py-2.5 font-mono text-xs leading-relaxed max-md:max-h-36"
        >
          <code>{output}</code>
        </pre>
        {!atLatest && (
          <button
            type="button"
            onClick={() => {
              following.current = true
              setAtLatest(true)
              if (viewport.current) {
                viewport.current.scrollTop = viewport.current.scrollHeight
                viewport.current.focus({ preventScroll: true })
              }
            }}
            className={`md-focus absolute bottom-2 right-2 inline-flex min-h-8 items-center gap-1 rounded-md3-sm border px-2 text-ui-xs shadow-elevation-1 transition-colors max-md:min-h-11 ${
              vibe ? 'border-white/15 bg-neutral-900 text-white hover:bg-neutral-800' : 'border-dark-onSurfaceVariant/20 bg-dark-surfaceContainerHigh text-dark-onSurface hover:bg-dark-surfaceContainerHighest'
            }`}
          >
            <ArrowDown size={12} aria-hidden="true" />
            {t('toolRenderer.commandTask.latest')}
          </button>
        )}
      </div>
      {task.outputTruncated && (
        <p className={`mt-1 text-ui-xs ${vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant'}`}>
          {t('toolRenderer.commandTask.outputTruncated')}
        </p>
      )}
    </div>
  )
}

export function CommandTaskStopButton({ task, vibe = false }: { task: CommandTaskSnapshot; vibe?: boolean }) {
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  if (task.status !== 'background') return null

  async function stop() {
    setPending(true)
    setFailed(false)
    try {
      const stopped = await stopCommandTask(task.sessionId, task.id)
      if (!stopped) setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="flex max-w-[45%] flex-wrap items-center justify-end gap-1.5">
      <button
        type="button"
        disabled={pending}
        onClick={() => void stop()}
        aria-label={t('toolRenderer.commandTask.stopLabel', { command: task.command })}
        className={`md-focus inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md3-xs px-2 text-ui-xs transition-colors disabled:opacity-65 max-md:min-h-11 ${
          vibe ? 'text-white/85 hover:bg-white/10' : 'text-dark-onSurfaceVariant hover:bg-dark-surfaceContainerHighest hover:text-dark-onSurface'
        }`}
      >
        {pending ? <Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Square size={11} aria-hidden="true" />}
        {t('toolRenderer.commandTask.stop')}
      </button>
      {failed && <span role="alert" className="text-ui-xs text-md-error">{t('toolRenderer.commandTask.stopFailed')}</span>}
    </div>
  )
}
