import { useTranslation } from 'react-i18next'
import { Segmented } from '../../components/typed'
import { useNav } from '../clients/data'

const TABS = ['automations', 'campaigns', 'templates', 'log'] as const
type Tab = (typeof TABS)[number]

/** The automations, the message templates and the message log: the lists of Automations. */
export function AutomationTabs({ current }: { current: Tab }) {
  const { t } = useTranslation()
  const { go } = useNav()
  return (
    <div className="msg-tabs">
      <Segmented label={t('messaging.title')} value={current} onChange={(v: Tab) => go('workflows', v === 'automations' ? '' : v)} items={TABS.map((v) => ({ value: v, label: t(`messaging.tabs.${v}`) }))} />
    </div>
  )
}
