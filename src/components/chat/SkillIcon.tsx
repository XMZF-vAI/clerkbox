import { Package } from 'lucide-react'

// Old message snapshots have no source or author. Recognize the shipped icons
// only under the legacy IDs used for those global skills.
const legacyBundledIcons = new Map([
  ['global-clerkbox-create-skill', '🛠️'],
  ['global-clerkbox-docx', '📄'],
  ['global-clerkbox-find-skills', '🔍'],
  ['global-clerkbox-pdf', '📕'],
  ['global-clerkbox-pptx', '📽️'],
  ['global-clerkbox-xlsx', '📊'],
])

export default function SkillIcon({ icon, size, skillId }: { icon?: string; size: number; skillId: string }) {
  const legacyIcon = legacyBundledIcons.get(skillId)
  // A missing icon was previously stored as a lightning emoji by the host.
  if (!icon?.trim() || /^⚡[\uFE0E\uFE0F]?$/u.test(icon.trim()) || icon === legacyIcon) {
    return <Package aria-hidden="true" className="shrink-0" size={size} />
  }
  return <span aria-hidden="true" className="shrink-0 leading-none">{icon}</span>
}
