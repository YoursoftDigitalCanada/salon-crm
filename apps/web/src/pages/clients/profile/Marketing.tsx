// A client's marketing consent (CASL, review log #44): every opt-in and opt-out, where it came from (the salon, the
// booking page's tick box, an import, the client's own unsubscribe link), the words they agreed to, and until when a
// recent purchase counts as consent.
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../../auth/kit'
import { Chip, Empty } from '../../../components/typed'
import { api } from '../../../lib/api'

interface Change {
  id: string
  channel: 'marketing' | 'email' | 'sms' | 'whatsapp'
  granted: boolean
  source: 'staff' | 'booking_page' | 'import' | 'unsubscribe_link' | 'system' | 'keyword' | 'whatsapp_flow'
  wording: string | null
  by: string | null
  at: string
}
interface History {
  unsubscribedAt: string | null
  impliedUntil: string | null
  data: Change[]
}

export function Marketing({ clientId }: { clientId: string }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const q = useQuery({ queryKey: ['clients', clientId, 'marketing-consents'], queryFn: () => api<History>(`/clients/${clientId}/marketing-consents`) })
  const when = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }), [i18n.resolvedLanguage])
  const [now] = useState(() => Date.now())
  const day = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }), [i18n.resolvedLanguage])

  if (q.error) return <Alert tone="error">{errorText(q.error)}</Alert>
  if (!q.data) return null
  const h = q.data
  const implied = h.impliedUntil && new Date(h.impliedUntil).getTime() > now ? h.impliedUntil : null
  return (
    <div className="cl-notes">
      <div className="cl-loyalty-head" data-testid="marketing-status">
        {h.unsubscribedAt ? (
          <Chip tone="red">{t('clients.marketing.unsubscribed', { date: day.format(new Date(h.unsubscribedAt)) })}</Chip>
        ) : implied ? (
          <span className="muted">{t('clients.marketing.implied', { date: day.format(new Date(implied)) })}</span>
        ) : null}
      </div>
      {h.data.length ? (
        <ul className="cl-note-list" aria-label={t('clients.marketing.history')}>
          {h.data.map((e) => (
            <li key={e.id} className="cl-note" data-testid="marketing-change">
              <div className="cl-note-head">
                <Chip tone={e.granted ? 'green' : 'muted'}>{t(e.granted ? 'clients.marketing.granted' : 'clients.marketing.withdrawn', { channel: t(`clients.marketing.channel.${e.channel}`) })}</Chip>
                <small className="muted">
                  {t(`clients.marketing.source.${e.source}`)} · {e.by ? `${e.by} · ` : ''}
                  {when.format(new Date(e.at))}
                </small>
              </div>
              {e.wording ? <p>{e.wording}</p> : null}
            </li>
          ))}
        </ul>
      ) : (
        <Empty icon="mail" title={t('clients.marketing.empty')} />
      )}
    </div>
  )
}
