import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

/** Glisse shows a native dialog. Close it before React detaches it so the
 * browser can restore focus even when its owner conditionally unmounts. */
export function useVibeDialog(active: boolean, initialFocus?: RefObject<HTMLElement | null>, sheet = false) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    if (!active) return
    const dialog = ref.current
    const trigger = document.activeElement
    return () => {
      if (dialog?.open) dialog.close()
      // A parent can replace its children before this cleanup (e.g. Ctrl+K).
      // Do not steal focus from a second dialog or a newly selected editor.
      queueMicrotask(() => {
        if (document.activeElement === document.body && trigger instanceof HTMLElement && trigger.isConnected) {
          trigger.focus({ preventScroll: true })
        }
      })
    }
  }, [active, sheet])
  useEffect(() => {
    if (active && ref.current?.open) initialFocus?.current?.focus()
  }, [active, initialFocus, sheet])
  return ref
}
