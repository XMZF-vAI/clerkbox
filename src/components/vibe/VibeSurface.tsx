import { memo, type ComponentPropsWithRef, type CSSProperties } from 'react'
import { Glass } from 'glisse'
import { DEFAULT_GLASS_TRANSPARENCY, useVibeStore } from '../../stores/vibe-store'

type Tone = 'reading' | 'composer' | 'bubble' | 'panel'

/** Only change the tint's alpha when requested. Let Glisse own all defaults. */
type GlassTint = CSSProperties & { '--lg-glass'?: string; '--lg-sidebar-glass'?: string }

export function glassTint(transparency: number, sidebar = false): GlassTint | undefined {
  if (transparency === DEFAULT_GLASS_TRANSPARENCY) return undefined
  const alpha = (100 - transparency) / 100
  return sidebar
    ? { '--lg-sidebar-glass': `rgb(19 19 19 / ${alpha})` }
    : { '--lg-glass': `rgb(40 40 40 / ${alpha})` }
}

/** Keep the lens separate from live editors, terminals and positioned menus.
 * Repeated rows and the full reading pane use Glisse's lower-cost material. */
export const VibeMaterial = memo(function VibeMaterial({ tone = 'panel' }: { tone?: Tone }) {
  const transparency = useVibeStore((s) => tone === 'reading' ? 100 - s.readingOpacity : s.glassTransparency)
  return (
    <Glass
      aria-hidden="true"
      data-glisse-refraction={tone === 'bubble' || tone === 'reading' ? 'off' : undefined}
      variant="regular"
      style={glassTint(transparency)}
      className={`vibe-material vibe-material-${tone}`}
    />
  )
})

/** The host retains its position and children across mode changes. */
export function VibeSurface({ vibe, tone, children, className, ...props }: ComponentPropsWithRef<'div'> & {
  vibe?: boolean
  tone?: Tone
}) {
  return (
    <div {...props} data-theme={vibe ? 'dark' : undefined} className={vibe ? `isolate ${className ?? ''}` : className}>
      {vibe && <VibeMaterial tone={tone} />}
      {children}
    </div>
  )
}
