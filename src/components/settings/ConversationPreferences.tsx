import { useTranslation } from 'react-i18next'
import { isMacPlatform } from '../../lib/commands'
import { useSettingsStore } from '../../stores/settings-store'

interface PreferenceSwitchProps {
  target: string
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}

function PreferenceSwitch({ target, label, checked, onChange }: PreferenceSwitchProps) {
  return (
    <label data-settings-search-target={target} className="flex min-h-12 cursor-pointer items-center justify-between gap-4 px-1 py-2">
      <span className="break-words text-ui-sm text-dark-onSurface">{label}</span>
      <span className="relative flex h-6 w-11 shrink-0 items-center">
        <input type="checkbox" role="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} className="peer sr-only" />
        <span aria-hidden="true" className={`absolute inset-0 rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-md-primary peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-dark-surface ${checked ? 'border-md-primary bg-md-primary' : 'border-dark-onSurfaceVariant/30 bg-dark-surfaceContainerHighest'}`} />
        <span aria-hidden="true" className={`absolute left-1 size-4 rounded-full transition-transform motion-reduce:transition-none ${checked ? 'translate-x-5 bg-md-onPrimary' : 'bg-dark-onSurfaceVariant'}`} />
      </span>
    </label>
  )
}

export default function ConversationPreferences() {
  const { t } = useTranslation()
  const sendShortcut = useSettingsStore((state) => state.sendShortcut)
  const expandReasoningByDefault = useSettingsStore((state) => state.expandReasoningByDefault)
  const showExecutionMascot = useSettingsStore((state) => state.showExecutionMascot)
  const generalResponseDetail = useSettingsStore((state) => state.generalResponseDetail)
  const codingResponseDetail = useSettingsStore((state) => state.codingResponseDetail)
  const updateSettings = useSettingsStore((state) => state.updateSettings)
  const modifierLabel = t(isMacPlatform() ? 'settings.conversation.commandEnter' : 'settings.conversation.controlEnter')

  const renderResponseDetailSelect = (value: string, onChange: (value: 'concise' | 'balanced' | 'detailed') => void) => (
    <select
      value={value}
      onChange={(event) => onChange(event.target.value as 'concise' | 'balanced' | 'detailed')}
      className="md-focus min-h-11 max-w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surface px-2 text-ui-sm text-dark-onSurface"
    >
      <option value="concise">{t('settings.conversation.responseDetailConcise')}</option>
      <option value="balanced">{t('settings.conversation.responseDetailBalanced')}</option>
      <option value="detailed">{t('settings.conversation.responseDetailDetailed')}</option>
    </select>
  )

  return (
    <div className="space-y-5">
      <section>
        <h4 className="border-b border-dark-onSurfaceVariant/15 pb-2 text-ui-sm font-semibold text-dark-onSurfaceVariant">{t('settings.conversation.inputTitle')}</h4>
        <label data-settings-search-target="send-shortcut" className="flex min-h-12 flex-wrap items-center justify-between gap-2 px-1 py-2">
          <span className="text-ui-sm text-dark-onSurface">{t('settings.conversation.sendShortcut')}</span>
          <select
            value={sendShortcut}
            onChange={(event) => updateSettings({ sendShortcut: event.target.value === 'modifier-enter' ? 'modifier-enter' : 'enter' })}
            className="md-focus min-h-11 max-w-full rounded-md3-sm border border-dark-onSurfaceVariant/20 bg-dark-surface px-2 text-ui-sm text-dark-onSurface"
          >
            <option value="enter">Enter</option>
            <option value="modifier-enter">{modifierLabel}</option>
          </select>
        </label>
      </section>
      <section>
        <h4 className="border-b border-dark-onSurfaceVariant/15 pb-2 text-ui-sm font-semibold text-dark-onSurfaceVariant">{t('settings.conversation.timelineTitle')}</h4>
        <div className="divide-y divide-dark-onSurfaceVariant/10">
          <label data-settings-search-target="response-detail" className="flex min-h-12 cursor-pointer flex-wrap items-center justify-between gap-4 px-1 py-2">
            <span className="min-w-0 text-ui-sm text-dark-onSurface">{t('settings.conversation.generalResponseDetail')}</span>
            {renderResponseDetailSelect(generalResponseDetail, (value) => updateSettings({ generalResponseDetail: value }))}
          </label>
          <label className="flex min-h-12 flex-wrap items-center justify-between gap-4 px-1 py-2">
            <span className="min-w-0 text-ui-sm text-dark-onSurface">{t('settings.conversation.codingResponseDetail')}</span>
            {renderResponseDetailSelect(codingResponseDetail, (value) => updateSettings({ codingResponseDetail: value }))}
          </label>
          <PreferenceSwitch target="reasoning-display" label={t('settings.conversation.reasoningDisplay')} checked={expandReasoningByDefault} onChange={(checked) => updateSettings({ expandReasoningByDefault: checked })} />
          <PreferenceSwitch target="execution-mascot" label={t('settings.conversation.executionMascot')} checked={showExecutionMascot} onChange={(checked) => updateSettings({ showExecutionMascot: checked })} />
        </div>
      </section>
    </div>
  )
}
