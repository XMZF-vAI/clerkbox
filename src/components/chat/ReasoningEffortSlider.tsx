import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReasoningEffort } from '../../types/agent'
import './reasoning-effort.css'

export default function ReasoningEffortSlider({ efforts, index, active, onSelect }: {
  efforts: readonly ReasoningEffort[]
  index: number
  active: boolean
  onSelect: (index: number) => void
}) {
  const { t } = useTranslation()
  const rangeRef = useRef<HTMLInputElement>(null)
  const [changeCount, setChangeCount] = useState(0)
  const last = efforts.length - 1
  const label = t(`chat.reasoningEffort.${efforts[index]}`)

  useEffect(() => { rangeRef.current?.focus({ preventScroll: true }) }, [])

  if (last <= 0) return null

  const ratio = index / last
  const railStyle = {
    '--effort-position': `${ratio * 100}%`,
    '--effort-fill-inset': `${10 - ratio * 20}px`,
    '--effort-flow-duration': `${(1.25 - ratio * 0.65).toFixed(2)}s`,
  } as CSSProperties

  const select = (next: number) => {
    if (next === index && active) return
    onSelect(next)
    setChangeCount((count) => count + 1)
  }

  return (
    <div className="mt-1.5">
      <div className="reasoning-slider" data-active={active} style={railStyle}>
        <div aria-hidden="true" className="reasoning-slider-track">
          <div className="reasoning-slider-fill">
            <span className="reasoning-slider-flow" />
            {changeCount > 0 && <span key={changeCount} className="reasoning-slider-feedback" />}
          </div>
        </div>
        <div aria-hidden="true" className="reasoning-slider-stops">
          {efforts.map((effort, stop) => <span key={effort} className="reasoning-slider-stop" data-filled={active && stop <= index} />)}
          <span className="reasoning-slider-thumb" />
        </div>
        <input
          ref={rangeRef}
          type="range"
          min={0}
          max={last}
          step={1}
          value={index}
          aria-label={t('chat.thinkingLevel')}
          aria-valuetext={active ? label : `${label} · ${t('chat.thinkingOff')}`}
          onChange={(event) => select(event.currentTarget.valueAsNumber)}
          onPointerUp={(event) => { if (!active) select(event.currentTarget.valueAsNumber) }}
          onKeyUp={(event) => {
            if (!active && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
              select(event.currentTarget.valueAsNumber)
            }
          }}
          className="reasoning-slider-input"
        />
      </div>
      <div className="flex gap-0.5" role="group" aria-label={t('chat.thinkingLevel')}>
        {efforts.map((effort, stop) => {
          const fullLabel = t(`chat.reasoningEffort.${effort}`)
          const shortLabel = effort === 'medium' || effort === 'xhigh' ? t(`chat.reasoningEffortShort.${effort}`) : fullLabel
          return (
            <button
              key={effort}
              type="button"
              onClick={() => select(stop)}
              aria-pressed={active && stop === index}
              aria-label={fullLabel}
              title={fullLabel}
              className="reasoning-slider-label md-focus min-h-7 min-w-0 flex-1 whitespace-nowrap rounded-md3-xs px-0.5 text-ui-xs leading-tight max-md:min-h-11"
            >
              {shortLabel}
            </button>
          )
        })}
      </div>
    </div>
  )
}
