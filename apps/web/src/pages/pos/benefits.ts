import { useTranslation } from 'react-i18next'

/** "10 % off services · 5 % off products" (only what the plan gives). */
export function useBenefits() {
  const { t } = useTranslation()
  return (b: { servicesPct: number; productsPct: number }) =>
    [b.servicesPct > 0 ? t('pos.memberships.offServices', { pct: b.servicesPct }) : null, b.productsPct > 0 ? t('pos.memberships.offProducts', { pct: b.productsPct }) : null]
      .filter(Boolean)
      .join(' · ')
}
