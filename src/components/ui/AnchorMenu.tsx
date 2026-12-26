import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check } from 'lucide-react'

export interface AnchorMenuItem {
  id: string
  label: string
  icon?: ReactNode
  danger?: boolean
  checked?: boolean
}

interface AnchorMenuProps {
  anchor: HTMLElement | null
  items: AnchorMenuItem[]
  onSelect: (id: string) => void
  onClose: () => void
  ariaLabel?: string
}

/** 轻量锚点下拉菜单：Portal 到 body，避免被侧栏分组折叠的 overflow-hidden 裁剪 */
export default function AnchorMenu({ anchor, items, onSelect, onClose, ariaLabel }: AnchorMenuProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })

  useLayoutEffect(() => {
    if (!anchor || !panelRef.current) return
    const rect = anchor.getBoundingClientRect()
    const panel = panelRef.current
    const width = panel.offsetWidth || 224
    const height = panel.offsetHeight || 200
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))
    const below = rect.bottom + 4
    const top = below + height > window.innerHeight - 8 ? Math.max(8, rect.top - height - 4) : below
    setPos({ left, top })
  }, [anchor, items.length])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    const onScrollOrResize = () => onClose()
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [onClose])

  if (!anchor) return null
  return createPortal(
    <>
      <div className="fixed inset-0 z-[70]" onMouseDown={(e) => { e.preventDefault(); onClose() }} onContextMenu={(e) => { e.preventDefault(); onClose() }} />
      <div
        ref={panelRef}
        role="menu"
        aria-label={ariaLabel}
        style={{ left: pos.left, top: pos.top }}
        className="fixed z-[75] min-w-56 max-w-72 overflow-y-auto rounded-md3-md border border-dark-onSurfaceVariant/15 bg-dark-surfaceDim py-1 text-dark-onSurface shadow-elevation-3"
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            onClick={() => { onClose(); onSelect(item.id) }}
            className={`flex min-h-9 w-full items-center gap-2 px-3 py-1.5 text-left text-ui-xs transition-colors hover:bg-dark-surfaceContainerHigh ${
              item.danger ? 'text-md-error hover:bg-md-error/10' : 'text-dark-onSurface'
            }`}
          >
            {item.icon && <span className="flex h-4 w-4 shrink-0 items-center justify-center opacity-80">{item.icon}</span>}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.checked && <Check size={13} className="shrink-0 text-md-primary" aria-hidden />}
          </button>
        ))}
      </div>
    </>,
    document.body,
  )
}
