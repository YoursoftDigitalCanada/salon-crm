import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { useAuth } from '../app/auth'
import { Empty, Icon } from '../components/typed'
import { billingBanner } from '../lib/billing'
import { useNow } from '../lib/hooks'
import './billing.css'

/**
 * Phase 16 (Dev A): the salon's billing state over every page: trial days left, trial over, past due, read-only,
 * suspended. The owner (billing.manage) gets the way to Settings → Billing; others see the state only.
 */
export function BillingBanner() {
  const { t } = useTranslation()
  const { session, can } = useAuth()
  const now = useNow(60_000) as number
  const tenant = session?.tenant
  // An impersonating admin sees Dev B's banner; the salon's state is still shown (it explains the 402s).
  const b = tenant ? billingBanner(tenant.status, tenant.trialEndsAt, now) : null
  if (!b) return null
  const text =
    b.kind === 'trial'
      ? t('billing.banner.trial', { count: b.days })
      : b.kind === 'trial_over'
        ? t('billing.banner.trialOver')
        : b.kind === 'past_due'
          ? t('billing.banner.pastDue')
          : b.kind === 'read_only'
            ? t('billing.banner.readOnly')
            : t('billing.banner.suspended')
  const warn = b.kind !== 'trial' || b.urgent
  return (
    <div className={`billing-banner${warn ? ' warn' : ''}`} role={warn ? 'alert' : 'status'} data-testid="billing-banner" data-kind={b.kind}>
      <Icon name={b.kind === 'trial' ? 'clock' : 'info'} size={18} />
      <span>{text}</span>
      {can('billing.manage') ? (
        <Link className="btn sm solid" to="/settings/billing">
          {b.kind === 'trial' || b.kind === 'trial_over' ? t('billing.banner.choose') : t('billing.banner.fix')}
        </Link>
      ) : null}
    </div>
  )
}

/** Suspended: every page but Settings → Billing shows this instead (the API refuses them with 402 anyway). */
export function BillingLock() {
  const { t } = useTranslation()
  const { can } = useAuth()
  return (
    <section className="card" style={{ padding: 40 }} data-testid="billing-lock">
      <Empty
        icon="lock"
        title={t('billing.locked.title')}
        body={can('billing.manage') ? t('billing.locked.body') : t('billing.ownerOnly')}
        action={
          can('billing.manage') ? (
            <Link className="btn accent" to="/settings/billing">
              {t('billing.locked.open')}
            </Link>
          ) : null
        }
      />
    </section>
  )
}
