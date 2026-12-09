import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { EMAIL_SENDER_PROVIDERS, type EmailSenderProvider, emailSenderSchema, SMTP_PORTS, SMTP_SECURITY, type SmtpSecurity } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from './common'

/** GET /channels/email: the provider and From address only; the password or key is never sent back. */
interface EmailSender {
  connected: boolean
  provider: EmailSenderProvider | null
  fromEmail: string | null
  /** error: the last send failed (lastError); emails go through the platform's sender meanwhile. */
  status: 'connected' | 'error' | null
  lastError: string | null
  lastErrorAt: string | null
  connectedAt: string | null
}
// Under 'settings': a send that fails or a test (settings.changed) refreshes it.
const KEY = ['settings', 'channels', 'email'] as const
type Field = { name: string; type: 'text' | 'password' | 'email'; placeholder?: string; optional?: boolean }
const COMMON: Field[] = [
  { name: 'fromName', type: 'text' },
  { name: 'fromEmail', type: 'email', placeholder: 'hello@yoursalon.com' },
  { name: 'replyTo', type: 'email', optional: true },
]
const FIELDS: Record<EmailSenderProvider, Field[]> = {
  smtp: [
    { name: 'host', type: 'text', placeholder: 'smtp.yourprovider.com' },
    { name: 'user', type: 'text' },
    { name: 'password', type: 'password' },
    ...COMMON,
  ],
  resend: [{ name: 'apiKey', type: 'password', placeholder: 're_…' }, ...COMMON],
}

/**
 * Settings → Channels → Email sender (Phase 18B): the salon's own address for its clients' emails (booking
 * confirmations, reminders, receipts, campaigns), through its SMTP server or Resend account. Account emails stay on the
 * platform's sender.
 */
export default function EmailSenderCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const q = useQuery({ queryKey: KEY, queryFn: () => api<EmailSender>('/channels/email') })
  const [removing, setRemoving] = useState(false)
  const s = q.data
  return (
    <Card className="st-card" d={100}>
      <CardHead title={t('settings.channels.email.title')} sub={t('settings.channels.email.sub')} />
      {q.error ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {s?.connected ? (
        <ul className="st-list" aria-label={t('settings.channels.email.title')}>
          <li className="st-row" data-testid="channel-email">
            <span className="st-row-ic">
              <Icon name="mail" size={18} />
            </span>
            <div>
              <strong>{s.fromEmail}</strong>
              <small>
                {t(`settings.channels.email.providers.${s.provider}`)}
                {s.connectedAt ? ` · ${t('settings.channels.connectedOn', { date: new Date(s.connectedAt).toLocaleDateString() })}` : null}
              </small>
            </div>
            {s.status === 'error' ? <Chip tone="red">{t('settings.channels.email.failing')}</Chip> : <Chip tone="green">{t('settings.channels.connected')}</Chip>}
            <div className="st-actions">
              <button type="button" className="btn ghost sm" onClick={() => setRemoving(true)}>
                {t('settings.channels.disconnect')}
              </button>
            </div>
          </li>
        </ul>
      ) : null}
      {s?.status === 'error' && s.lastError ? (
        <Alert tone="error">{t('settings.channels.email.lastError', { error: s.lastError, date: s.lastErrorAt ? new Date(s.lastErrorAt).toLocaleString() : '' })}</Alert>
      ) : null}
      {s ? <ConnectEmail connected={s.connected} current={s.provider} /> : null}
      {s?.connected ? <TestEmail /> : null}
      {removing ? (
        <Confirm
          title={t('settings.channels.disconnectTitle', { name: t('settings.channels.email.title') })}
          body={t('settings.channels.email.disconnectBody')}
          action={t('settings.channels.disconnect')}
          run={() => api<EmailSender>('/channels/email', { method: 'DELETE' })}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </Card>
  )
}

function ConnectEmail({ connected, current }: { connected: boolean; current: EmailSenderProvider | null }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [provider, setProvider] = useState<EmailSenderProvider>(current ?? 'smtp')
  const [v, setV] = useState<Record<string, string>>({})
  const [port, setPort] = useState<string>('587')
  const [security, setSecurity] = useState<SmtpSecurity>('starttls')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<EmailSender>('/channels/email', { method: 'PUT', body }),
    onSuccess: (saved) => qc.setQueryData(KEY, saved),
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = emailSenderSchema.safeParse({ provider, ...v, ...(provider === 'smtp' ? { port, security } : {}) })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setV({})
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const label = t(connected ? 'settings.channels.replace' : 'settings.channels.connect', { name: t('settings.channels.email.title') })
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={label}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {save.isSuccess ? <Alert tone="success">{t('settings.channels.email.saved')}</Alert> : null}
      <div className="field">
        <span className="field-label">{t('settings.channels.email.provider')}</span>
        <Segmented
          label={t('settings.channels.email.provider')}
          value={provider}
          onChange={(p: EmailSenderProvider) => {
            setProvider(p)
            setV({})
            setErrors({})
          }}
          items={EMAIL_SENDER_PROVIDERS.map((p) => ({ value: p, label: t(`settings.channels.email.providers.${p}`) }))}
        />
      </div>
      <small className="field-hint">{t(`settings.channels.email.how_${provider}`)}</small>
      {FIELDS[provider].map((f) => (
        <TextField
          key={f.name}
          label={t(`settings.channels.email.${f.name}`)}
          name={f.name}
          type={f.type}
          autoComplete="off"
          placeholder={f.placeholder}
          value={v[f.name] ?? ''}
          onChange={(e: { target: { value: string } }) => setV({ ...v, [f.name]: e.target.value })}
          error={errors[f.name]}
          hint={f.optional ? t('settings.channels.email.replyToHint') : undefined}
        />
      ))}
      {provider === 'smtp' ? (
        <>
          <div className="field">
            <label className="field-label" htmlFor="email-port">
              {t('settings.channels.email.port')}
            </label>
            <select id="email-port" name="port" className="input" value={port} onChange={(e) => setPort(e.target.value)}>
              {SMTP_PORTS.map((p) => (
                <option key={p} value={String(p)}>
                  {p}
                </option>
              ))}
            </select>
            {errors.port ? <small className="field-error">{errors.port}</small> : null}
          </div>
          <div className="field">
            <label className="field-label" htmlFor="email-security">
              {t('settings.channels.email.security')}
            </label>
            <select id="email-security" name="security" className="input" value={security} onChange={(e) => setSecurity(e.target.value as SmtpSecurity)}>
              {SMTP_SECURITY.map((x) => (
                <option key={x} value={x}>
                  {t(`settings.channels.email.securities.${x}`)}
                </option>
              ))}
            </select>
            <small className="field-hint">{t('settings.channels.email.securityHint')}</small>
          </div>
        </>
      ) : null}
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={save.isPending}>
          <Icon name="check" size={16} stroke={2.4} /> {label}
        </button>
      </div>
    </form>
  )
}

/** One email through the salon's own sender, to the signed-in user's own address. */
function TestEmail() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const send = useMutation({
    mutationFn: () => api<{ sent: boolean; to: string }>('/channels/email/test', { method: 'POST' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: KEY }),
  })
  return (
    <div className="st-fields">
      {send.isSuccess ? <Alert tone="success">{t('settings.channels.testSent', { to: send.data.to })}</Alert> : null}
      {send.isError ? <Alert tone="error">{errorText(send.error)}</Alert> : null}
      <div className="st-actions">
        <button type="button" className="btn ghost" disabled={send.isPending} onClick={() => send.mutate()}>
          <Icon name="send" size={16} /> {t('settings.channels.email.test')}
        </button>
      </div>
    </div>
  )
}
