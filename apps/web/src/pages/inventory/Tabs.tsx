import { useTranslation } from 'react-i18next'
import { Segmented } from '../../components/typed'
import { useNav } from '../clients/data'

const TABS = ['products', 'orders', 'suppliers', 'counts'] as const
type Tab = (typeof TABS)[number]

/** Products, purchase orders, suppliers and stock counts: the lists of Inventory. */
export function InventoryTabs({ current }: { current: Tab }) {
  const { t } = useTranslation()
  const { go } = useNav()
  return (
    <div className="inv-tabs">
      <Segmented label={t('inventory.title')} value={current} onChange={(v: Tab) => go('inventory', v === 'products' ? '' : v)} items={TABS.map((v) => ({ value: v, label: t(`inventory.tabs.${v}`) }))} />
    </div>
  )
}
