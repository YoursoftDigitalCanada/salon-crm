import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type PaymentProviderName, paymentConnectionSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm, PanelPending, Pick } from './common'
import '../../styles/pages/settings-salon.css'

interface Connection {
  provider: PaymentProviderName | null
  connected: boolean
  live: boolean
  keyHint: string | null
  connectedAt: string | null
  webhookUrls: Record<PaymentProviderName, string>
  /** PAYMENTS_MODE=fake: nothing leaves this server; checkout is a local test page. */
  fake: boolean
}
const KEY = ['settings', 'payments'] as const
const NAMES: Record<PaymentProviderName, string> = { stripe: 'Stripe', razorpay: 'Razorpay' }
/** The webhook events the salon picks in the provider's dashboard. */
const EVENTS: Record<PaymentProviderName, string[]> = {
  stripe: ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired'],
  razorpay: ['payment_link.paid', 'payment_link.expired', 'payment_link.cancelled'],
}

/**
 * Settings → Payments: the salon's own Stripe (Canada) or Razorpay (India) account, for booking deposits now and POS
 * payment links later (PLAN.md §0 "Booking deposits"). Keys are sent once and never shown again.
 */
export default function PaymentsPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: KEY, queryFn: () => api<Connection>('/payments/connection'), enabled: canEdit })
  const [removing, setRemoving] = useState(false)
  if (!canEdit) return <Alert>{t('settings.readOnly')}</Alert>
  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  const c = q.data
  return (
    <>
      {c.fake ? <Alert>{t('settings.payments.fake')}</Alert> : null}
      <Card className="st-card" d={120}>
        <CardHead title={t('settings.payments.title')} sub={t('settings.payments.sub')} />
        {c.connected && c.provider ? (
          <ul className="st-list" aria-label={t('settings.payments.title')}>
            <li className="st-row" data-testid="payments-connected">
              <span className="st-row-ic">
                <Icon name="dollar" size={18} />
              </span>
              <div>
                <strong>
                  {NAMES[c.provider]} · {c.keyHint}
                </strong>
                <small>{c.connectedAt ? t('settings.payments.connectedOn', { date: new Date(c.connectedAt).toLocaleDateString() }) : null}</small>
              </div>
              <Chip tone={c.live ? 'green' : 'amber'}>{c.live ? t('settings.payments.live') : t('settings.payments.test')}</Chip>
              <div className="st-actions">
                <button type="button" className="btn ghost sm" onClick={() => setRemoving(true)}>
                  {t('settings.payments.disconnect')}
                </button>
              </div>
            </li>
          </ul>
        ) : (
          <p className="field-hint" data-testid="payments-none">
            {t('settings.payments.none')}
          </p>
        )}
      </Card>
      <Card className="st-card" d={200}>
        <CardHead title={c.connected ? t('settings.payments.replace') : t('settings.payments.connect')} sub={t('settings.payments.connectSub')} />
        <ConnectForm webhookUrls={c.webhookUrls} initial={c.provider ?? 'stripe'} />
      </Card>
      {removing ? (
        <Confirm
          title={t('settings.payments.disconnectTitle')}
          body={t('settings.payments.disconnectBody')}
          action={t('settings.payments.disconnect')}
          run={() => api('/payments/connection', { method: 'DELETE' })}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </>
  )
}

function ConnectForm({ webhookUrls, initial }: { webhookUrls: Connection['webhookUrls']; initial: PaymentProviderName }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const empty = { secretKey: '', webhookSecret: '', keyId: '', keySecret: '' }
  const [provider, setProvider] = useState<PaymentProviderName>(initial)
  const [v, setV] = useState(empty)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [copied, setCopied] = useState(false)
  const save = useMutation({
    mutationFn: (body: unknown) => api<Connection>('/payments/connection', { method: 'PUT', body }),
    onSuccess: (saved) => {
      qc.setQueryData(KEY, saved)
      void qc.invalidateQueries({ queryKey: ['settings'] })
    },
  })
  const body =
    provider === 'stripe'
      ? { provider, secretKey: v.secretKey, webhookSecret: v.webhookSecret }
      : { provider, keyId: v.keyId, keySecret: v.keySecret, webhookSecret: v.webhookSecret }
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = paymentConnectionSchema.safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setV(empty)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const url = webhookUrls[provider]
  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value })
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.payments.connect')}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {save.isSuccess ? <Alert tone="success">{t('settings.payments.saved')}</Alert> : null}
      <Pick
        label={t('settings.payments.provider')}
        value={provider}
        onChange={(p) => {
          setProvider(p as PaymentProviderName)
          setErrors({})
        }}
      >
        <option value="stripe">{t('settings.payments.stripe')}</option>
        <option value="razorpay">{t('settings.payments.razorpay')}</option>
      </Pick>
      <div className="field">
        <span className="field-label">{t('settings.payments.webhookUrl')}</span>
        <div className="st-actions">
          <code data-testid="webhook-url">{url}</code>
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => undefined)}
          >
            <Icon name="copy" size={14} /> {copied ? t('settings.payments.copied') : t('settings.payments.copy')}
          </button>
        </div>
        <small className="field-hint">{t('settings.payments.events', { events: EVENTS[provider].join(', ') })}</small>
      </div>
      {provider === 'stripe' ? (
        <>
          <TextField label={t('settings.payments.secretKey')} name="secretKey" type="password" autoComplete="off" placeholder="sk_live_…" value={v.secretKey} onChange={set('secretKey')} error={errors.secretKey} />
          <TextField label={t('settings.payments.signingSecret')} name="webhookSecret" type="password" autoComplete="off" placeholder="whsec_…" value={v.webhookSecret} onChange={set('webhookSecret')} error={errors.webhookSecret} />
        </>
      ) : (
        <>
          <TextField label={t('settings.payments.keyId')} name="keyId" autoComplete="off" placeholder="rzp_…" value={v.keyId} onChange={set('keyId')} error={errors.keyId} />
          <TextField label={t('settings.payments.keySecret')} name="keySecret" type="password" autoComplete="off" value={v.keySecret} onChange={set('keySecret')} error={errors.keySecret} />
          <TextField label={t('settings.payments.webhookSecret')} name="webhookSecret" type="password" autoComplete="off" value={v.webhookSecret} onChange={set('webhookSecret')} error={errors.webhookSecret} />
        </>
      )}
      <small className="field-hint">{t('settings.payments.keysHint')}</small>
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={save.isPending}>
          <Icon name="check" size={16} stroke={2.4} /> {t('settings.payments.save')}
        </button>
      </div>
    </form>
  )
}
