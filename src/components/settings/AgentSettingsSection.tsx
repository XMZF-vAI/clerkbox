import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '../../stores/settings-store'
import ConversationPreferences from './ConversationPreferences'

function ToggleRow({ target, label, description, checked, onChange }: {
  target?: string
  label: string
  description?: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  const descriptionId = useId()
  return (
    <label data-settings-search-target={target} className="flex min-h-12 cursor-pointer items-center justify-between gap-4 px-4 py-3 hover:bg-dark-surfaceContainer/60">
      <span className="min-w-0">
        <span className="block text-ui-sm font-medium">{label}</span>
        {description && <span id={descriptionId} className="mt-1 block text-ui-xs leading-relaxed text-dark-onSurfaceVariant">{description}</span>}
      </span>
      <span className="relative shrink-0">
        <input type="checkbox" role="switch" aria-label={label} aria-describedby={description ? descriptionId : undefined} checked={checked} onChange={(event) => onChange(event.target.checked)} className="peer sr-only" />
        <span aria-hidden className={`block h-6 w-11 rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-md-primary peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-dark-surface ${checked ? 'border-md-primary bg-md-primary' : 'border-dark-onSurfaceVariant/30 bg-dark-surfaceContainerHighest'}`} />
        <span aria-hidden className={`absolute left-1 top-1 h-4 w-4 rounded-full transition-transform motion-reduce:transition-none ${checked ? 'translate-x-5 bg-md-onPrimary' : 'bg-dark-onSurfaceVariant'}`} />
      </span>
    </label>
  )
}

export default function AgentSettingsSection({ desktop }: { desktop: boolean }) {
  const { t } = useTranslation()
  const { agentsMdEnabled, claudeMdCompat, browserUseEnabled, computerUseEnabled, updateSettings } = useSettingsStore()

  return (
    <div className="space-y-6">
      <ConversationPreferences />
      <section className="space-y-2">
        <h4 className="text-ui-sm font-semibold">{t('settings.general.agentsMdTitle')}</h4>
        <div className="divide-y divide-dark-onSurfaceVariant/10 rounded-md3-sm border border-dark-onSurfaceVariant/15">
          <ToggleRow target="project-instructions" label={t('settings.general.agentsMdToggle')} description={t('settings.general.agentsMdDesc')} checked={agentsMdEnabled} onChange={(agentsMdEnabled) => updateSettings({ agentsMdEnabled })} />
          {agentsMdEnabled && <ToggleRow label={t('settings.general.claudeMdCompat')} checked={claudeMdCompat} onChange={(claudeMdCompat) => updateSettings({ claudeMdCompat })} />}
        </div>
      </section>
      {desktop && (
        <>
          <section className="space-y-2">
            <h4 className="text-ui-sm font-semibold">{t('settings.agentTools')}</h4>
            <div className="divide-y divide-dark-onSurfaceVariant/10 rounded-md3-sm border border-dark-onSurfaceVariant/15">
              <ToggleRow target="browser-control" label={t('settings.general.browserUseTitle')} description={t('settings.general.browserUseDesc')} checked={browserUseEnabled} onChange={(browserUseEnabled) => updateSettings({ browserUseEnabled })} />
              <ToggleRow target="computer-control" label={t('settings.general.computerUseTitle')} description={t('settings.general.computerUseDesc')} checked={computerUseEnabled} onChange={(computerUseEnabled) => updateSettings({ computerUseEnabled })} />
              {computerUseEnabled && <p className="px-4 py-2 text-ui-xs text-dark-onSurfaceVariant">{t('settings.general.computerUseNotice')}</p>}
            </div>
          </section>
        </>
      )}
    </div>
  )
}
