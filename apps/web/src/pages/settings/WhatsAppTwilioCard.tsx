import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type WaAccountView, type WaProvider, type WaTwilioContentItem, waTwilioConnectSchema, waTwilioContentSchema, waTwilioTestSchema, type WaTwilioView } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Segmented, Toggle } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from './common'
import WhatsAppCard, { AiRepliesRow } from './WhatsAppCard'

// Under 'settings': a connect or disconnect anywhere (settings.changed) refreshes it.
const KEY = ['settings', 'whatsapp', 'twilio'] as const

/**
 * Settings → Channels → WhatsApp (Phase 18E): who sends the salon's WhatsApp, Meta (its own number, through Embedded
 * Signup or the salon's own Meta app, both on the Meta card) or the salon's own Twilio account. One at a time: while
 * one is connected the choice is locked until it is disconnected.
 */
export default function WhatsAppChannel() {
  const { t } = useTranslation()
  const q = useQuery({ queryKey: KEY, queryFn: () => api<WaTwilioView>('/whatsapp/twilio') })
  // The Meta card's own query (same key, same cache): a number it just connected locks the choice at once.
  const meta = useQuery({ queryKey: ['settings', 'whatsapp'], queryFn: () => api<WaAccountView>('/whatsapp/account') })
  const [choice, setChoice] = useState<WaProvider>('meta')
  const v = q.data
  const locked: WaProvider | null = v?.connected ? 'twilio' : meta.data?.account || v?.metaConnected ? 'meta' : null
  const provider = locked ?? choice
  return (
    <>
      <Card className="st-card" d={40}>
        <CardHead title={t('settings.channels.whatsapp.provider.title')} sub={t('settings.channels.whatsapp.provider.sub')} />
        <div className="form st-fields" data-testid="wa-provider">
          {locked ? (
            <small className="field-hint" data-testid="wa-provider-locked">
              {t(`settings.channels.whatsapp.provider.locked_${locked}`)}
            </small>
          ) : (
            <Segmented
              label={t('settings.channels.whatsapp.provider.title')}
              value={provider}
              onChange={(p: WaProvider) => setChoice(p)}
              items={(['meta', 'twilio'] as const).map((p) => ({ value: p, label: t(`settings.channels.whatsapp.provider.${p}`) }))}
            />
          )}
        </div>
      </Card>
      {provider === 'meta' ? <WhatsAppCard /> : v ? <TwilioCard v={v} /> : null}
    </>
  )
}

function TwilioCard({ v }: { v: WaTwilioView }) {
  const { t } = useTranslation()
  const [removing, setRemoving] = useState(false)
  return (
    <Card className="st-card" d={60}>
      <CardHead title={t('settings.channels.whatsapp.twilio.title')} sub={t('settings.channels.whatsapp.twilio.sub')} />
      {v.connected ? (
        <ul className="st-list" aria-label={t('settings.channels.whatsapp.twilio.title')}>
          <li className="st-row" data-testid="channel-whatsapp-twilio">
            <span className="st-row-ic">
              <Icon name="chat" size={18} />
            </span>
            <div>
              <strong>{v.from}</strong>
              <small>
                {v.account} · {v.connectedAt ? t('settings.channels.connectedOn', { date: new Date(v.connectedAt).toLocaleDateString() }) : null}
              </small>
            </div>
            <Chip tone="green">{t('settings.channels.connected')}</Chip>
            <div className="st-actions">
              <button type="button" className="btn ghost sm" onClick={() => setRemoving(true)}>
                {t('settings.channels.disconnect')}
              </button>
            </div>
          </li>
          <AiRepliesRow />
        </ul>
      ) : null}
      <InboundUrl url={v.inboundUrl} />
      <ConnectForm v={v} />
      {v.connected ? <ContentMap v={v} /> : null}
      {v.connected ? <TestMessage /> : null}
      <Alert>
        <span data-testid="wa-twilio-unsupported">{t('settings.channels.whatsapp.twilio.unsupported')}</span>
      </Alert>
      {removing ? (
        <Confirm
          title={t('settings.channels.disconnectTitle', { name: t('settings.channels.whatsapp.twilio.title') })}
          body={t('settings.channels.whatsapp.twilio.disconnectBody')}
          action={t('settings.channels.disconnect')}
          run={() => api<WaTwilioView>('/whatsapp/twilio', { method: 'DELETE' })}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </Card>
  )
}

/** The keys (or the texts' Twilio account, kept on the server) and the WhatsApp sender. */
function ConnectForm({ v }: { v: WaTwilioView }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [reuse, setReuse] = useState(v.smsTwilio && !v.connected)
  const [f, setF] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<WaTwilioView>('/whatsapp/twilio', { method: 'PUT', body }),
    onSuccess: (saved) => qc.setQueryData(KEY, saved),
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = waTwilioConnectSchema.safeParse(reuse ? { reuseSms: true, from: f.from ?? '' } : { accountSid: f.accountSid ?? '', authToken: f.authToken ?? '', from: f.from ?? '' })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setF({})
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const label = t(v.connected ? 'settings.channels.whatsapp.twilio.replace' : 'settings.channels.whatsapp.twilio.connect')
  const fields = [...(reuse ? [] : [{ name: 'accountSid', secret: false, placeholder: 'AC…' }, { name: 'authToken', secret: true }]), { name: 'from', secret: false, placeholder: '+14165550100' }]
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={label}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {save.isSuccess ? <Alert tone="success">{t('settings.channels.saved')}</Alert> : null}
      {v.metaConnected ? <Alert>{t('settings.channels.whatsapp.twilio.metaFirst')}</Alert> : null}
      <small className="field-hint">{t('settings.channels.whatsapp.twilio.how')}</small>
      {v.smsTwilio ? (
        <div className="st-actions" data-testid="wa-twilio-reuse">
          <Toggle on={reuse} label={t('settings.channels.whatsapp.twilio.reuse')} onChange={setReuse} />
          <span>{t('settings.channels.whatsapp.twilio.reuse')}</span>
        </div>
      ) : null}
      {errors.reuseSms ? <Alert tone="error">{errors.reuseSms}</Alert> : null}
      {fields.map((x) => (
        <TextField
          key={x.name}
          label={t(`settings.channels.whatsapp.twilio.${x.name}`)}
          name={x.name}
          type={x.secret ? 'password' : 'text'}
          autoComplete="off"
          placeholder={x.placeholder}
          value={f[x.name] ?? ''}
          onChange={(e: { target: { value: string } }) => setF({ ...f, [x.name]: e.target.value })}
          error={errors[x.name]}
        />
      ))}
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={save.isPending || v.metaConnected}>
          <Icon name="check" size={16} stroke={2.4} /> {label}
        </button>
      </div>
    </form>
  )
}

/** Each event's Content template (Twilio Console → Content Template Builder) and the words behind {{1}}, {{2}}…. */
function ContentMap({ v }: { v: WaTwilioView }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [rows, setRows] = useState<Record<string, { sid: string; words: string }>>(() =>
    Object.fromEntries(v.events.map((e) => [e.event, { sid: v.content[e.event]?.contentSid ?? '', words: (v.content[e.event]?.variables ?? []).join(', ') }])),
  )
  const [error, setError] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: (body: unknown) => api<WaTwilioView>('/whatsapp/twilio/content', { method: 'PUT', body }),
    onSuccess: (saved) => qc.setQueryData(KEY, saved),
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const content: Record<string, WaTwilioContentItem> = {}
    for (const [event, r] of Object.entries(rows))
      if (r.sid.trim())
        content[event] = {
          contentSid: r.sid.trim(),
          variables: r.words
            .split(',')
            .map((w) => w.trim())
            .filter(Boolean),
        }
    const p = waTwilioContentSchema.safeParse({ content })
    if (!p.success) return setError(p.error.issues[0]?.message ?? t('settings.channels.whatsapp.twilio.content.invalid'))
    setError(null)
    try {
      await save.mutateAsync(p.data)
    } catch (err) {
      setError(errorText(err))
    }
  }
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.channels.whatsapp.twilio.content.title')} data-testid="wa-twilio-content">
      <strong>{t('settings.channels.whatsapp.twilio.content.title')}</strong>
      <small className="field-hint">{t('settings.channels.whatsapp.twilio.content.how')}</small>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {save.isSuccess ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
      <table className="table">
        <thead>
          <tr>
            <th>{t('settings.channels.whatsapp.twilio.content.event')}</th>
            <th>{t('settings.channels.whatsapp.twilio.content.sid')}</th>
            <th>{t('settings.channels.whatsapp.twilio.content.variables')}</th>
          </tr>
        </thead>
        <tbody>
          {v.events.map((e) => (
            <tr key={e.event} data-testid={`wa-content-${e.event}`}>
              <td>{t(`messaging.events.${e.event}`, { defaultValue: e.event })}</td>
              <td>
                <input
                  className="input"
                  aria-label={t('settings.channels.whatsapp.twilio.content.sidFor', { name: t(`messaging.events.${e.event}`, { defaultValue: e.event }) })}
                  placeholder="HX…"
                  value={rows[e.event]?.sid ?? ''}
                  onChange={(x) => setRows({ ...rows, [e.event]: { ...rows[e.event]!, sid: x.target.value } })}
                />
              </td>
              <td>
                <input
                  className="input"
                  aria-label={t('settings.channels.whatsapp.twilio.content.variablesFor', { name: t(`messaging.events.${e.event}`, { defaultValue: e.event }) })}
                  placeholder={e.words.slice(0, 2).join(', ')}
                  title={e.words.join(', ')}
                  value={rows[e.event]?.words ?? ''}
                  onChange={(x) => setRows({ ...rows, [e.event]: { ...rows[e.event]!, words: x.target.value } })}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={save.isPending}>
          <Icon name="check" size={16} stroke={2.4} /> {t('settings.channels.whatsapp.twilio.content.save')}
        </button>
      </div>
    </form>
  )
}

/** One WhatsApp message through the salon's Twilio account, to a number the owner types. */
function TestMessage() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [to, setTo] = useState('')
  const [error, setError] = useState<string | undefined>()
  const send = useMutation({ mutationFn: (body: { to: string }) => api<{ sent: boolean }>('/whatsapp/twilio/test', { body }) })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = waTwilioTestSchema.safeParse({ to })
    if (!p.success) return setError(zodFields(p.error.issues).to)
    setError(undefined)
    try {
      await send.mutateAsync(p.data)
    } catch (err) {
      setError(apiFields(err).to ?? errorText(err))
    }
  }
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.channels.whatsapp.twilio.test')}>
      {send.isSuccess ? <Alert tone="success">{t('settings.channels.whatsapp.twilio.testSent', { to })}</Alert> : null}
      <small className="field-hint">{t('settings.channels.whatsapp.twilio.testHint')}</small>
      <TextField label={t('settings.channels.testTo')} name="to" type="tel" autoComplete="off" placeholder="+14165550100" value={to} onChange={(e: { target: { value: string } }) => setTo(e.target.value)} error={error} />
      <div className="st-actions">
        <button type="submit" className="btn ghost" disabled={send.isPending}>
          <Icon name="send" size={16} /> {t('settings.channels.whatsapp.twilio.test')}
        </button>
      </div>
    </form>
  )
}

/** Where Twilio posts incoming WhatsApp messages and status callbacks: pasted into the sender's settings in Twilio. */
function InboundUrl({ url }: { url: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  return (
    <div className="field">
      <span className="field-label">{t('settings.channels.whatsapp.twilio.inbound')}</span>
      <div className="st-actions">
        <code data-testid="wa-twilio-inbound-url">{url}</code>
        <button type="button" className="btn ghost sm" onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => undefined)}>
          <Icon name="copy" size={14} /> {copied ? t('settings.channels.sms.copied') : t('settings.channels.sms.copy')}
        </button>
      </div>
      <small className="field-hint">{t('settings.channels.whatsapp.twilio.inboundHint')}</small>
    </div>
  )
}
