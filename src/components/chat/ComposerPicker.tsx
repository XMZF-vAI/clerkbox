import { type KeyboardEventHandler, type RefObject, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Check, CornerDownLeft, Package, Search, Store, X, type LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useModalAccessibility } from '../../hooks/use-modal-accessibility'
import SkillIcon from './SkillIcon'

export type ComposerPickerItem = {
  id: string
  label: string
  description?: string
} & (
  | { kind: 'command'; icon: LucideIcon }
  | { kind: 'skill'; skill: { slug: string; icon: string } }
)

interface ComposerPickerProps {
  listId: string
  menuRef: RefObject<HTMLDivElement | null>
  listRef: RefObject<HTMLDivElement | null>
  items: ComposerPickerItem[]
  highlighted: number
  activeSkillIds: readonly string[]
  trigger: '/' | '$'
  usesSearch: boolean
  focusSearch: boolean
  search: string
  mobile: boolean
  keyboardOffset: number
  vibe: boolean
  onSearch: (value: string) => void
  onSearchKeyDown: KeyboardEventHandler<HTMLInputElement>
  onHighlight: (index: number) => void
  onSelect: (index: number) => void
  onClose: () => void
  onShowSkills: () => void
  onShowStore: () => void
}

export default function ComposerPicker({
  listId, menuRef, listRef, items, highlighted, activeSkillIds, trigger, usesSearch, focusSearch, search,
  mobile, keyboardOffset, vibe, onSearch, onSearchKeyDown, onHighlight, onSelect, onClose, onShowSkills, onShowStore,
}: ComposerPickerProps) {
  const { t } = useTranslation()
  const searchRef = useRef<HTMLInputElement>(null)
  const modal = mobile && focusSearch
  const modalRef = useModalAccessibility(onClose, searchRef, { active: modal })

  useLayoutEffect(() => {
    if (focusSearch && !mobile) searchRef.current?.focus({ preventScroll: true })
  }, [mobile, focusSearch, trigger])

  const label = t(trigger === '$' ? 'chat.skillsSection' : 'chat.commandMenuAria')
  const border = vibe ? 'border-white/15' : 'border-dark-onSurfaceVariant/15'
  const muted = vibe ? 'text-white/65' : 'text-dark-onSurfaceVariant'
  const hover = vibe ? 'hover:bg-white/10' : 'hover:bg-dark-surfaceContainer'
  const panel = (
    <div
      ref={(node) => { menuRef.current = node; modalRef.current = node }}
      id={mobile ? `${listId}-sheet` : undefined}
      role={mobile ? 'dialog' : undefined}
      aria-modal={modal || undefined}
      aria-label={mobile ? label : undefined}
      tabIndex={mobile ? -1 : undefined}
      style={mobile ? { bottom: keyboardOffset, maxHeight: `min(64dvh, calc(100dvh - ${keyboardOffset + 36}px))` } : undefined}
      className={`flex min-w-0 flex-col overflow-hidden border outline-none shadow-elevation-3 ${border} ${vibe ? 'bg-neutral-900/95 text-white' : 'bg-dark-surfaceContainerHighest text-dark-onSurface'} ${mobile
        ? 'fixed inset-x-0 z-[70] rounded-t-md3-xl pb-[env(safe-area-inset-bottom)]'
        : 'absolute bottom-full left-0 z-[60] mb-2 w-[min(100%,28rem)] max-h-[min(46dvh,22rem)] rounded-md3-lg'}`}
    >
      {usesSearch ? (
        <div className={`flex shrink-0 items-center gap-2.5 border-b px-3 ${border}`}>
          <Search size={16} aria-hidden className={`shrink-0 ${muted}`} />
          <input ref={searchRef} role="combobox" aria-label={label} aria-autocomplete="list" aria-expanded="true"
            aria-controls={listId} aria-activedescendant={highlighted >= 0 ? `${listId}-${highlighted}` : undefined}
            value={search} onChange={(event) => onSearch(event.target.value)} onKeyDown={onSearchKeyDown}
            autoComplete="off" enterKeyHint="go"
            placeholder={t(trigger === '$' ? 'chat.skillsSearchPlaceholder' : 'chat.pickerSearchPlaceholder')}
            className="h-11 min-w-0 flex-1 bg-transparent text-ui-sm outline-none placeholder:opacity-70 max-md:text-ui-base" />
          <button type="button" onClick={onClose} aria-label={t('common.close')}
            className={`md-focus flex size-8 shrink-0 items-center justify-center rounded-md3-sm max-md:size-11 ${muted} ${hover}`}>
            <X size={15} aria-hidden />
          </button>
        </div>
      ) : null}

      <div ref={listRef} id={listId} role="listbox" aria-label={label} className="min-h-0 overflow-y-auto overscroll-contain p-1.5">
        {items.length === 0 ? (
          <p role="status" className={`px-3 py-5 text-center text-ui-sm ${muted}`}>{t('chat.cmdNoMatch')}</p>
        ) : items.map((item, index) => {
          const selected = index === highlighted
          const attached = item.kind === 'skill' && activeSkillIds.includes(item.id)
          return (
            <div key={`${item.kind}:${item.id}`} role="presentation">
              {!search.trim() && (index === 0 || items[index - 1].kind !== item.kind) && (
                <p aria-hidden="true" className={`px-2.5 pb-1 pt-1.5 text-ui-xs font-medium ${muted}`}>
                  {t(item.kind === 'command' ? 'chat.cmdSection' : 'chat.skillsSection')}
                </p>
              )}
              <button type="button" role="option" tabIndex={-1} id={`${listId}-${index}`} data-command-index={index}
                aria-selected={selected} onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => onHighlight(index)} onClick={() => onSelect(index)}
                className={`flex min-h-11 w-full items-center gap-3 rounded-md3-sm px-2.5 py-1.5 text-left ${selected
                  ? vibe ? 'bg-white/12' : 'bg-dark-surfaceContainerHigh'
                  : hover}`}>
                <span className={`flex size-7 shrink-0 items-center justify-center rounded-md3-sm ${vibe ? 'bg-white/10' : 'bg-dark-surfaceContainer'}`}>
                  {item.kind === 'command' ? <item.icon size={15} aria-hidden /> : (
                    <SkillIcon skillId={item.id} icon={item.skill.icon} size={15} />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-sm font-medium">{item.label}</span>
                  {item.description && <span className={`block truncate text-ui-xs ${muted}`}>{item.description}</span>}
                </span>
                {attached ? <Check size={15} aria-label={t('chat.pickerSkillAdded')} className="shrink-0 text-md-primary" /> : (
                  selected && !mobile && <CornerDownLeft size={13} aria-hidden className={`shrink-0 ${muted}`} />
                )}
              </button>
            </div>
          )
        })}
      </div>

      <div className={`flex shrink-0 items-center gap-1 border-t px-1.5 py-1 ${border}`}>
        {trigger === '/' && usesSearch && (
          <button type="button" onClick={onShowSkills} className={`md-focus flex min-h-8 items-center gap-1.5 rounded-md3-sm px-2 text-ui-xs max-md:min-h-11 ${muted} ${hover}`}>
            <Package size={14} aria-hidden />{t('chat.skillsSection')} <kbd aria-hidden>$</kbd>
          </button>
        )}
        <button type="button" onClick={onShowStore} className={`md-focus ml-auto flex min-h-8 items-center gap-1.5 rounded-md3-sm px-2 text-ui-xs max-md:min-h-11 ${muted} ${hover}`}>
          <Store size={14} aria-hidden />{t('chat.getSkills')}
        </button>
      </div>
    </div>
  )

  if (!mobile) return panel
  return createPortal(
    <>
      <div className="fixed inset-0 z-[69] bg-black/55" onMouseDown={(event) => event.stopPropagation()} onClick={onClose} aria-hidden="true" />
      {panel}
    </>, document.body,
  )
}
