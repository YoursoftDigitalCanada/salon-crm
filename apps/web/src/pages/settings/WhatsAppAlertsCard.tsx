import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardHead, Chip, Icon, Toggle } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from './common'

interface Alerts {
  available: boolean
  number: string | null
  linked: { phone: string; at: string } | null
  dailySummary: boolean
  newBookings: boolean
  schedule: boolean
  lowStock: boolean
  canSummary: boolean
  canSchedule: boolean
}
interface Code {
  code: string
  text: string
  link: string
  expiresAt: string
  number: string
}
type Pref = 'dailySummary' | 'newBookings' | 'schedule' | 'lowStock'
const WA_ALERTS_KEY = ['me', 'whatsapp-alerts'] as const

/**
 * Settings → Notifications → "WhatsApp alerts" (review log #69): each team member links their own phone to the salon's
 * WhatsApp bot by sending a one-time code from it, then picks what the bot sends them. Answers to "today", "done",
 * "late 10" come with it.
 */
export default function WhatsAppAlertsCard() {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: WA_ALERTS_KEY, queryFn: () => api<Alerts>('/me/whatsapp-alerts') })
  const [code, setCode] = useState<Code | null>(null)
  const [leaving, setLeaving] = useState(false)
  const getCode = useMutation({ mutationFn: () => api<Code>('/me/whatsapp-alerts/code', { method: 'POST' }), onSuccess: setCode })
  const save = useMutation({
    mutationFn: (d: Partial<Record<Pref, boolean>>) => api<Alerts>('/me/whatsapp-alerts', { method: 'PATCH', body: d }),
    onSuccess: (v) => qc.setQueryData(WA_ALERTS_KEY, v),
  })
  const unlink = useMutation({
    mutationFn: () => api<Alerts>('/me/whatsapp-alerts', { method: 'DELETE' }),
    onSuccess: (v) => {
      qc.setQueryData(WA_ALERTS_KEY, v)
      setCode(null)
    },
  })

  const v = q.data
  if (!v) return null
  const prefs: { key: Pref; show: boolean }[] = [
    { key: 'dailySummary', show: v.canSummary },
    { key: 'newBookings', show: v.canSummary },
    { key: 'schedule', show: v.canSchedule },
    { key: 'lowStock', show: v.canSummary },
  ]
  const until = code ? new Intl.DateTimeFormat(i18n.language, { hour: 'numeric', minute: '2-digit' }).format(new Date(code.expiresAt)) : ''

  return (
    <Card className="st-card" d={80} aria-label={t('settings.waAlerts.title')}>
      <CardHead title={t('settings.waAlerts.title')} sub={t('settings.waAlerts.sub')}>
        {v.linked ? <Chip tone="green" dot>{t('settings.waAlerts.connected')}</Chip> : null}
      </CardHead>
      {!v.available ? (
        <p className="muted" style={{ padding: '0 20px 20px' }}>
          {t('settings.waAlerts.unavailable')}
        </p>
      ) : v.linked ? (
        <>
          <div className="st-row slim">
            <span className="st-row-ic">
              <Icon name="phone" size={18} />
            </span>
            <div>
              <strong data-testid="wa-alerts-phone">{v.linked.phone}</strong>
              <small>{t('settings.waAlerts.commands')}</small>
            </div>
            <button type="button" className="btn ghost sm" onClick={() => setLeaving(true)}>
              {t('settings.waAlerts.disconnect')}
            </button>
          </div>
          {prefs
            .filter((p) => p.show)
            .map((p) => (
              <div key={p.key} className="st-row slim">
                <div>
                  <strong>{t(`settings.waAlerts.${p.key}`)}</strong>
                  <small>{t(`settings.waAlerts.${p.key}Sub`)}</small>
                </div>
                <Toggle on={v[p.key]} label={t(`settings.waAlerts.${p.key}`)} onChange={(on) => save.mutate({ [p.key]: on })} />
              </div>
            ))}
        </>
      ) : (
        <div className="st-row slim">
          <span className="st-row-ic">
            <Icon name="chat" size={18} />
          </span>
          {code ? (
            <div>
              <strong>
                {t('settings.waAlerts.send', { text: code.text, number: code.number })}
              </strong>
              <small>{t('settings.waAlerts.until', { time: until })}</small>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <code data-testid="wa-alerts-code">{code.text}</code>
                <a className="btn outline sm" href={code.link} target="_blank" rel="noreferrer">
                  <Icon name="send" size={14} /> {t('settings.waAlerts.open')}
                </a>
              </div>
            </div>
          ) : (
            <div>
              <strong>{t('settings.waAlerts.how')}</strong>
              <small>{t('settings.waAlerts.howSub')}</small>
            </div>
          )}
          <button type="button" className="btn sm" disabled={getCode.isPending} onClick={() => getCode.mutate()}>
            {code ? t('settings.waAlerts.newCode') : t('settings.waAlerts.connect')}
          </button>
        </div>
      )}
      {leaving ? (
        <Confirm
          title={t('settings.waAlerts.disconnectTitle')}
          body={t('settings.waAlerts.disconnectBody')}
          action={t('settings.waAlerts.disconnect')}
          run={() => unlink.mutateAsync()}
          onClose={() => setLeaving(false)}
        />
      ) : null}
    </Card>
  )
}
