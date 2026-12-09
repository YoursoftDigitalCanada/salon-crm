import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import type { MessagingRulesView } from '@salon/shared'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { Icon } from './typed'
import '../billing/billing.css'

/**
 * Phase 18F: on the dashboard and in the Inbox while the owner has turned automated client messages off (Settings →
 * Messaging rules), so nobody wonders why reminders stopped. Owners and managers get the way to turn them back on.
 */
export default function AutomationOffBanner() {
  const { t } = useTranslation()
  const { can, hasModule } = useAuth()
  const q = useQuery({
    queryKey: ['settings', 'messagingRules'],
    queryFn: () => api<MessagingRulesView>('/messaging/rules'),
    enabled: hasModule('notifications'),
    retry: false,
    staleTime: 60_000,
  })
  if (!q.data || q.data.automatedOn) return null
  return (
    <div className="billing-banner warn" role="status" data-testid="automation-off-banner">
      <Icon name="info" size={18} />
      <span>{t('settings.messagingRules.banner')}</span>
      {can('settings.manage') ? (
        <Link className="btn sm solid" to="/settings/messaging">
          {t('settings.messagingRules.bannerAction')}
        </Link>
      ) : null}
    </div>
  )
}
