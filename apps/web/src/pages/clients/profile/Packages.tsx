import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../../auth/kit'
import { Chip, Empty } from '../../../components/typed'
import { api } from '../../../lib/api'
import type { ClientPackage } from '../../pos/data'

const TONE: Record<ClientPackage['status'], string> = { active: 'green', expired: 'amber', used_up: 'muted', refunded: 'red' }

/** The packages a client bought: what's left of each service, until when, and the invoice it was bought on. */
export function Packages({ clientId }: { clientId: string }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const q = useQuery({ queryKey: ['clients', clientId, 'packages'], queryFn: () => api<{ data: ClientPackage[] }>(`/clients/${clientId}/packages`).then((r) => r.data) })
  const day = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }), [i18n.resolvedLanguage])

  if (q.error) return <Alert tone="error">{errorText(q.error)}</Alert>
  if (!q.data) return null
  if (!q.data.length) return <Empty icon="layers" title={t('clients.packages.empty')} body={t('clients.packages.emptyBody')} />
  return (
    <ul className="cl-note-list" aria-label={t('clients.packages.list')}>
      {q.data.map((p) => (
        <li key={p.id} className="cl-note" data-testid="client-package">
          <div className="cl-note-head">
            <strong>{p.name}</strong>
            <Chip tone={TONE[p.status]}>{t(`clients.packages.status.${p.status}`)}</Chip>
            <small className="muted">
              {p.invoiceNo ? `${p.invoiceNo} · ` : ''}
              {p.expiresAt ? t('clients.packages.until', { date: day.format(new Date(p.expiresAt)) }) : t('clients.packages.noEnd')}
            </small>
          </div>
          <ul className="cl-pkg-left">
            {p.remaining.map((r) => (
              <li key={r.serviceId} data-testid="package-left">
                {t('clients.packages.left', { name: r.name, left: r.left, total: r.total })}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  )
}
