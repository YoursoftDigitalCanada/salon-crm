import { useTranslation } from 'react-i18next'
import { Segmented } from '../../components/typed'
import { useNav } from '../clients/data'
import type { Section } from './data'
import { useSections } from './hooks'

/** Calls, Agent, Phone numbers and Knowledge base: the sections of AI & Calls this member may open (as InventoryTabs). */
export function AiTabs({ current }: { current: Section }) {
  const { t } = useTranslation()
  const { go } = useNav()
  const sections = useSections()
  if (sections.length < 2) return null
  return (
    <div className="ai-tabs">
      <Segmented label={t('ai.title')} value={current} onChange={(v: Section) => go('ai', v === 'calls' ? '' : v)} items={sections.map((v) => ({ value: v, label: t(`ai.tabs.${v}`) }))} />
    </div>
  )
}
