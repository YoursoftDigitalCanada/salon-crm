import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardHead, Chip, Icon, Toggle } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from './common'

interface Alerts {
  available: boolean
  bot: string | null
  linked: { at: string } | null
  lowStock: boolean
  canLowStock: boolean
}
interface Code {
  code: string
  text: string
  link: string
  expiresAt: string
  bot: string
}
const TG_ALERTS_KEY = ['me', 'telegram-alerts'] as const

/**
 * Settings → Notifications → "Telegram alerts" (Phase 17, acceptance #8): each owner or manager links their own Telegram
 * chat to the salon's Telegram bot with a one-time start link, then gets low-stock alerts there. Copies the WhatsApp
 * alerts card.
 */
export default function TelegramAlertsCard() {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: TG_ALERTS_KEY, queryFn: () => api<Alerts>('/me/telegram-alerts') })
  const [code, setCode] = useState<Code | null>(null)
  const [leaving, setLeaving] = useState(false)
  const getCode = useMutation({ mutationFn: () => api<Code>('/me/telegram-alerts/code', { method: 'POST' }), onSuccess: setCode })
  const save = useMutation({
    mutationFn: (d: { lowStock: boolean }) => api<Alerts>('/me/telegram-alerts', { method: 'PATCH', body: d }),
    onSuccess: (v) => qc.setQueryData(TG_ALERTS_KEY, v),
  })
  const unlink = useMutation({
    mutationFn: () => api<Alerts>('/me/telegram-alerts', { method: 'DELETE' }),
    onSuccess: (v) => {
      qc.setQueryData(TG_ALERTS_KEY, v)
      setCode(null)
    },
  })

  const v = q.data
  // Only low-stock alerts go out here today, and they are the owner's and managers'.
  if (!v || !v.canLowStock) return null
  const until = code ? new Intl.DateTimeFormat(i18n.language, { hour: 'numeric', minute: '2-digit' }).format(new Date(code.expiresAt)) : ''

  return (
    <Card className="st-card" d={90} aria-label={t('settings.tgAlerts.title')}>
      <CardHead title={t('settings.tgAlerts.title')} sub={t('settings.tgAlerts.sub')}>
        {v.linked ? <Chip tone="green" dot>{t('settings.tgAlerts.connected')}</Chip> : null}
      </CardHead>
      {!v.available ? (
        <p className="muted" style={{ padding: '0 20px 20px' }}>
          {t('settings.tgAlerts.unavailable')}
        </p>
      ) : v.linked ? (
        <>
          <div className="st-row slim">
            <span className="st-row-ic">
              <Icon name="chat" size={18} />
            </span>
            <div>
              <strong data-testid="tg-alerts-bot">{v.bot}</strong>
              <small>{t('settings.tgAlerts.linked')}</small>
            </div>
            <button type="button" className="btn ghost sm" onClick={() => setLeaving(true)}>
              {t('settings.tgAlerts.disconnect')}
            </button>
          </div>
          <div className="st-row slim">
            <div>
              <strong>{t('settings.tgAlerts.lowStock')}</strong>
              <small>{t('settings.tgAlerts.lowStockSub')}</small>
            </div>
            <Toggle on={v.lowStock} label={t('settings.tgAlerts.lowStock')} onChange={(on) => save.mutate({ lowStock: on })} />
          </div>
        </>
      ) : (
        <div className="st-row slim">
          <span className="st-row-ic">
            <Icon name="chat" size={18} />
          </span>
          {code ? (
            <div>
              <strong>{t('settings.tgAlerts.send', { text: code.text, bot: code.bot })}</strong>
              <small>{t('settings.tgAlerts.until', { time: until })}</small>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <code data-testid="tg-alerts-code">{code.text}</code>
                <a className="btn outline sm" href={code.link} target="_blank" rel="noreferrer">
                  <Icon name="send" size={14} /> {t('settings.tgAlerts.open')}
                </a>
              </div>
            </div>
          ) : (
            <div>
              <strong>{t('settings.tgAlerts.how')}</strong>
              <small>{t('settings.tgAlerts.howSub')}</small>
            </div>
          )}
          <button type="button" className="btn sm" disabled={getCode.isPending} onClick={() => getCode.mutate()}>
            {code ? t('settings.tgAlerts.newCode') : t('settings.tgAlerts.connect')}
          </button>
        </div>
      )}
      {leaving ? (
        <Confirm
          title={t('settings.tgAlerts.disconnectTitle')}
          body={t('settings.tgAlerts.disconnectBody')}
          action={t('settings.tgAlerts.disconnect')}
          run={() => unlink.mutateAsync()}
          onClose={() => setLeaving(false)}
        />
      ) : null}
    </Card>
  )
}
