import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { CommandTaskOutput, CommandTaskStatus, CommandTaskStopButton } from '../CommandTaskView'
import { ToolBadge, ToolCopyButton, ToolDetailPanel, MonoBlock, ToolSkeleton, ToolStatusLine, useToolDuration } from './ToolShell'
import { parseCommandResult, takeLines } from './shared'
import type { ToolRendererProps } from './resolveRenderer'

function FinishedCommandDetails({ result, isError, duration, vibe }: Pick<ToolRendererProps, 'result' | 'isError'> & { duration: string; vibe: boolean }) {
  const { t } = useTranslation()
  const meta = parseCommandResult(result?.content ?? '')
  const stdout = takeLines(meta.stdout || '')
  const stderr = meta.stderr ? takeLines(meta.stderr, 10).lines : []
  return (
    <>
      {meta.stdout && (
        <MonoBlock text={stdout.lines.join('\n')} vibe={vibe} />
      )}
      {stdout.hidden > 0 && (
        <span className="opacity-60 text-xs">{t('toolRenderer.hiddenLines', { count: stdout.hidden })}</span>
      )}
      {!meta.stdout && stderr.length === 0 && !isError && (
        <span className="opacity-60 text-xs">{t('toolRenderer.noOutput')}</span>
      )}
      {stderr.length > 0 && (
        <div className="mt-0.5 flex flex-col gap-0.5">
          <span className="text-xs text-md-error">{t('toolRenderer.standardError')}</span>
          {stderr.map((line, i) => (
            <span key={i} title={line} className="truncate font-mono text-xs text-md-error">
              {line}
            </span>
          ))}
        </div>
      )}
      <ToolStatusLine vibe={vibe}>
        {meta.exitCode !== null && meta.exitCode === 0 && <ToolBadge tone="success">exit 0</ToolBadge>}
        {meta.exitCode !== null && meta.exitCode !== 0 && <ToolBadge tone="error">exit {meta.exitCode}</ToolBadge>}
        {meta.timedOut && <ToolBadge tone="warning">{t('toolRenderer.timedOut')}</ToolBadge>}
        {meta.encodingFallback && <ToolBadge tone="info">GBK→UTF-8</ToolBadge>}
        {isError && (
          <span className="inline-flex items-center gap-1 text-xs text-md-error">
            <AlertTriangle size={11} />
            {t('toolRenderer.failed')}
          </span>
        )}
        {duration && <span>{duration}</span>}
      </ToolStatusLine>
    </>
  )
}

export default function ExecuteCommandRenderer({ call, result, isError, args, vibe = false, commandTask, commandNotice }: ToolRendererProps) {
  const { t } = useTranslation()
  const task = commandTask?.endedAt ? commandTask : commandNotice ?? commandTask
  const running = !result && (!task || task.status === 'running')
  const duration = useToolDuration(call.id, running)
  const command = String(args.command ?? '')
  const cwd = args.cwd ? String(args.cwd) : ''
  const foregroundResult = result && !commandTask?.wasBackground && !commandNotice

  if (!task && !result) return <ToolSkeleton vibe={vibe} lines={3} />

  return (
    <ToolDetailPanel vibe={vibe}>
      <div className="flex items-start gap-1">
        <div className={`min-w-0 flex-1 font-mono text-xs break-all ${vibe ? 'text-white/85' : 'text-dark-onSurface/85'}`}>
          <span className="opacity-60">$ </span>
          {command || t('toolRenderer.emptyCommand')}
          {cwd && <span className="ml-2 opacity-60">({cwd})</span>}
        </div>
        {command && <ToolCopyButton text={command} vibe={vibe} />}
      </div>
      {foregroundResult ? (
        <FinishedCommandDetails result={result} isError={isError} duration={duration} vibe={vibe} />
      ) : task && (
        <div className="my-1 flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
            <ToolStatusLine vibe={vibe}>
              <CommandTaskStatus task={task} />
              {typeof task.exitCode === 'number' && task.exitCode >= 0 && <span>{t('toolRenderer.commandTask.exitCode', { code: task.exitCode })}</span>}
              {!commandTask?.wasBackground && !commandNotice && duration && <span>{duration}</span>}
            </ToolStatusLine>
            {commandTask && task === commandTask && <CommandTaskStopButton task={commandTask} vibe={vibe} />}
          </div>
          <CommandTaskOutput key={task.id} task={task} vibe={vibe} />
        </div>
      )}
    </ToolDetailPanel>
  )
}
