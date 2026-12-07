import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../../auth/kit'
import { Chip, Empty, Icon } from '../../../components/typed'
import { api } from '../../../lib/api'
import { useBenefits } from '../../pos/benefits'
import type { ClientMemberships } from '../../pos/data'

const TONE: Record<ClientMemberships['data'][number]['status'], string> = { active: 'green', upcoming: 'blue', ended: 'muted', refunded: 'red' }

/** A client's memberships: whether they're a member now and until when, and every period they bought. */
export function Memberships({ clientId }: { clientId: string }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const benefits = useBenefits()
  const q = useQuery({ queryKey: ['clients', clientId, 'memberships'], queryFn: () => api<ClientMemberships>(`/clients/${clientId}/memberships`) })
  const day = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }), [i18n.resolvedLanguage])

  if (q.error) return <Alert tone="error">{errorText(q.error)}</Alert>
  if (!q.data) return null
  const { current, data } = q.data
  return (
    <div className="cl-notes">
      <div className="cl-loyalty-head" data-testid="member-now">
        {current ? (
          <>
            <Icon name="crown" size={18} />
            <strong>{current.plans.join(', ')}</strong>
            <span className="muted">
              {benefits(current)} · {t('clients.memberships.until', { date: day.format(new Date(current.until)) })}
            </span>
          </>
        ) : (
          <span className="muted">{t('clients.memberships.notMember')}</span>
        )}
      </div>
      {data.length ? (
        <ul className="cl-note-list" aria-label={t('clients.memberships.list')}>
          {data.map((m) => (
            <li key={m.id} className="cl-note" data-testid="client-membership">
              <div className="cl-note-head">
                <strong>{m.name}</strong>
                <Chip tone={TONE[m.status]}>{t(`clients.memberships.status.${m.status}`)}</Chip>
                <small className="muted">
                  {m.invoiceNo ? `${m.invoiceNo} · ` : ''}
                  {m.startsAt && m.endsAt ? t('clients.memberships.period', { from: day.format(new Date(m.startsAt)), to: day.format(new Date(m.endsAt)) }) : ''}
                </small>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Empty icon="crown" title={t('clients.memberships.empty')} body={t('clients.memberships.emptyBody')} />
      )}
    </div>
  )
}
