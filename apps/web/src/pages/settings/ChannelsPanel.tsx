import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { channelConnectSchema, channelTestSchema, type OwnChannel, SMS_PROVIDERS, type SmsProvider } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm, PanelPending } from './common'
import EmailSenderCard from './EmailSenderCard'
import VoiceTwilioCard from './VoiceTwilioCard'
import WhatsAppChannel from './WhatsAppTwilioCard'
import '../../styles/pages/settings-salon.css'

interface Channel {
  channel: OwnChannel
  connected: boolean
  /** The bot's @username, the Viber bot's name, or the Twilio number. */
  hint: string | null
  /** Texts: who sends them. */
  provider: SmsProvider | null
  connectedAt: string | null
  /** Texts: the URL Twilio posts incoming texts to (set by hand on the number); null for the bots, which are set up when connected. */
  inboundUrl: string | null
}
interface Channels {
  /** CHANNELS_MODE=fake: nothing leaves this server. */
  fake: boolean
  data: Channel[]
}
const KEY = ['settings', 'channels'] as const
const ICON: Record<OwnChannel, string> = { telegram: 'send', viber: 'chat', sms: 'phone' }
type Field = { name: string; secret: boolean; placeholder?: string }
/** The fields each channel's form asks for, in order (texts: each provider's own). */
const FIELDS: Record<'telegram' | 'viber' | SmsProvider, Field[]> = {
  telegram: [{ name: 'botToken', secret: true, placeholder: '123456789:AA…' }],
  viber: [{ name: 'authToken', secret: true }],
  twilio: [
    { name: 'accountSid', secret: false, placeholder: 'AC…' },
    { name: 'authToken', secret: true },
    { name: 'from', secret: false, placeholder: '+14165550100' },
  ],
  msg91: [
    { name: 'authKey', secret: true },
    { name: 'templateId', secret: false },
  ],
}

/**
 * Settings → Channels (PLAN.md §2I "Per-tenant credentials", review log #40): the salon's own WhatsApp number (review
 * log #54), email sender (Phase 18B), Telegram bot, Viber bot and Twilio account, for reminders and the Inbox. The token is checked with the provider when saved, and never shown
 * again.
 */
export default function ChannelsPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: KEY, queryFn: () => api<Channels>('/channels'), enabled: canEdit })
  const [removing, setRemoving] = useState<OwnChannel | null>(null)
  if (!canEdit) return <Alert>{t('settings.readOnly')}</Alert>
  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  return (
    <>
      {q.data.fake ? <Alert>{t('settings.channels.fake')}</Alert> : null}
      <WhatsAppChannel />
      <EmailSenderCard />
      {q.data.data.map((c, i) => (
        <Card key={c.channel} className="st-card" d={120 + i * 60}>
          <CardHead title={t(`settings.channels.${c.channel}.title`)} sub={t(`settings.channels.${c.channel}.sub`)} />
          {c.connected ? (
            <ul className="st-list" aria-label={t(`settings.channels.${c.channel}.title`)}>
              <li className="st-row" data-testid={`channel-${c.channel}`}>
                <span className="st-row-ic">
                  <Icon name={ICON[c.channel]} size={18} />
                </span>
                <div>
                  <strong>{c.hint}</strong>
                  <small>{c.connectedAt ? t('settings.channels.connectedOn', { date: new Date(c.connectedAt).toLocaleDateString() }) : null}</small>
                </div>
                <Chip tone="green">{t('settings.channels.connected')}</Chip>
                <div className="st-actions">
                  <button type="button" className="btn ghost sm" onClick={() => setRemoving(c.channel)}>
                    {t('settings.channels.disconnect')}
                  </button>
                </div>
              </li>
            </ul>
          ) : null}
          {c.channel === 'sms' && c.connected && c.inboundUrl ? <InboundUrl url={c.inboundUrl} /> : null}
          <ConnectForm channel={c.channel} connected={c.connected} current={c.provider} />
          {c.channel === 'sms' && c.connected ? <TestText /> : null}
        </Card>
      ))}
      <VoiceTwilioCard />
      {removing ? (
        <Confirm
          title={t('settings.channels.disconnectTitle', { name: t(`settings.channels.${removing}.title`) })}
          body={t('settings.channels.disconnectBody')}
          action={t('settings.channels.disconnect')}
          run={() => api<Channels>(`/channels/${removing}`, { method: 'DELETE' })}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </>
  )
}

function ConnectForm({ channel, connected, current }: { channel: OwnChannel; connected: boolean; current: SmsProvider | null }) {
  const { t } = useTranslation()
  const [provider, setProvider] = useState<SmsProvider>(current ?? 'twilio')
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [v, setV] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<Channels>(`/channels/${channel}`, { method: 'PUT', body }),
    onSuccess: (saved) => qc.setQueryData(KEY, saved),
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = channelConnectSchema.safeParse({ channel, ...(channel === 'sms' ? { provider } : {}), ...v })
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
  const label = t(connected ? 'settings.channels.replace' : 'settings.channels.connect', { name: t(`settings.channels.${channel}.title`) })
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={label}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {save.isSuccess ? <Alert tone="success">{t('settings.channels.saved')}</Alert> : null}
      {channel === 'sms' ? (
        <div className="field">
          <span className="field-label">{t('settings.channels.sms.provider')}</span>
          <Segmented
            label={t('settings.channels.sms.provider')}
            value={provider}
            onChange={(p: SmsProvider) => {
              setProvider(p)
              setV({})
              setErrors({})
            }}
            items={SMS_PROVIDERS.map((p) => ({ value: p, label: t(`settings.channels.sms.providers.${p}`) }))}
          />
        </div>
      ) : null}
      <small className="field-hint">{t(channel === 'sms' ? `settings.channels.sms.how_${provider}` : `settings.channels.${channel}.how`)}</small>
      {FIELDS[channel === 'sms' ? provider : channel].map((f) => (
        <TextField
          key={f.name}
          label={t(`settings.channels.${channel}.${f.name}`)}
          name={f.name}
          type={f.secret ? 'password' : 'text'}
          autoComplete="off"
          placeholder={f.placeholder}
          value={v[f.name] ?? ''}
          onChange={(e: { target: { value: string } }) => setV({ ...v, [f.name]: e.target.value })}
          error={errors[f.name]}
        />
      ))}
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={save.isPending}>
          <Icon name="check" size={16} stroke={2.4} /> {label}
        </button>
      </div>
    </form>
  )
}

/** One text through the salon's Twilio account, to see the keys and the number work. */
function TestText() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [to, setTo] = useState('')
  const [error, setError] = useState<string | undefined>()
  const send = useMutation({ mutationFn: (body: { to: string }) => api<{ sent: boolean }>('/channels/sms/test', { body }) })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = channelTestSchema.safeParse({ to })
    if (!p.success) return setError(zodFields(p.error.issues).to)
    setError(undefined)
    try {
      await send.mutateAsync(p.data)
    } catch (err) {
      setError(apiFields(err).to ?? errorText(err))
    }
  }
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.channels.test')}>
      {send.isSuccess ? <Alert tone="success">{t('settings.channels.testSent', { to })}</Alert> : null}
      <TextField label={t('settings.channels.testTo')} name="to" type="tel" autoComplete="off" placeholder="+14165550100" value={to} onChange={(e: { target: { value: string } }) => setTo(e.target.value)} error={error} />
      <div className="st-actions">
        <button type="submit" className="btn ghost" disabled={send.isPending}>
          <Icon name="send" size={16} /> {t('settings.channels.test')}
        </button>
      </div>
    </form>
  )
}

/** Where Twilio sends the salon's incoming texts (review log #49): copied into the number's "A message comes in". */
function InboundUrl({ url }: { url: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  return (
    <div className="field">
      <span className="field-label">{t('settings.channels.sms.inbound')}</span>
      <div className="st-actions">
        <code data-testid="sms-inbound-url">{url}</code>
        <button type="button" className="btn ghost sm" onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => undefined)}>
          <Icon name="copy" size={14} /> {copied ? t('settings.channels.sms.copied') : t('settings.channels.sms.copy')}
        </button>
      </div>
      <small className="field-hint">{t('settings.channels.sms.inboundHint')}</small>
    </div>
  )
}
