import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { e164Schema, voiceConnectSchema, voiceTestCallSchema } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { AGENTS_KEY, type AgentSummary, NUMBERS_KEY } from '../ai/data'
import { Confirm, Pick } from './common'

interface OwnNumber {
  id: string
  e164: string
  mode: string
  status: string
  createdAt: string
  agent: { id: string; name: string } | null
}
interface VoiceState {
  fake: boolean
  connected: boolean
  /** The Account SID, shortened (AC…1234). The Auth Token is never sent back. */
  account: string | null
  name: string | null
  connectedAt: string | null
  /** Texts go through Twilio: its keys can be used for calls too (copied on the server). */
  canReuseSms: boolean
  sameAsSms: boolean
  /** Set on each number in Twilio: "A call comes in", Webhook, HTTP POST. */
  webhookUrl: string
  /** The signed-in person's phone from their profile: the test call's default. */
  myPhone: string | null
  numbers: OwnNumber[]
}
const KEY = ['settings', 'channels', 'voice'] as const

/**
 * Settings → Channels → Phone calls (Phase 18A): the salon's own Twilio account for AI phone calls, the numbers added
 * from it (each checked in that account; the webhook URL to set on them), and a test call that rings the owner's phone.
 * Numbers the platform set up keep using the platform's account.
 */
export default function VoiceTwilioCard() {
  const { t } = useTranslation()
  const q = useQuery({ queryKey: KEY, queryFn: () => api<VoiceState>('/channels/voice') })
  const [removing, setRemoving] = useState<'account' | OwnNumber | null>(null)
  const qc = useQueryClient()
  if (!q.data) return null
  const s = q.data
  return (
    <Card className="st-card" d={300}>
      <CardHead title={t('settings.channels.voice.title')} sub={t('settings.channels.voice.sub')} />
      {s.connected ? (
        <ul className="st-list" aria-label={t('settings.channels.voice.title')}>
          <li className="st-row" data-testid="channel-voice">
            <span className="st-row-ic">
              <Icon name="phone" size={18} />
            </span>
            <div>
              <strong>{s.name ? `${s.name} (${s.account})` : s.account}</strong>
              <small>
                {s.connectedAt ? t('settings.channels.connectedOn', { date: new Date(s.connectedAt).toLocaleDateString() }) : null}
                {s.sameAsSms ? ` · ${t('settings.channels.voice.sameAsSms')}` : null}
              </small>
            </div>
            <Chip tone="green">{t('settings.channels.connected')}</Chip>
            <div className="st-actions">
              <button type="button" className="btn ghost sm" onClick={() => setRemoving('account')}>
                {t('settings.channels.disconnect')}
              </button>
            </div>
          </li>
        </ul>
      ) : null}
      <ConnectVoice state={s} />
      {s.connected ? (
        <>
          <WebhookUrl url={s.webhookUrl} />
          <OwnNumbers numbers={s.numbers} onRemove={(n) => setRemoving(n)} />
          <AddNumber />
          {s.numbers.some((n) => n.status === 'active') ? <TestCall state={s} /> : null}
        </>
      ) : null}
      {removing === 'account' ? (
        <Confirm
          title={t('settings.channels.disconnectTitle', { name: t('settings.channels.voice.title') })}
          body={t('settings.channels.voice.disconnectBody')}
          action={t('settings.channels.disconnect')}
          run={() => api('/channels/voice', { method: 'DELETE' })}
          onClose={() => setRemoving(null)}
        />
      ) : removing ? (
        <Confirm
          title={t('settings.channels.voice.removeTitle', { number: removing.e164 })}
          body={t('settings.channels.voice.removeBody')}
          action={t('settings.channels.voice.remove')}
          run={() => api(`/phone-numbers/${removing.id}`, { method: 'DELETE' }).then(() => qc.invalidateQueries({ queryKey: NUMBERS_KEY }))}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  )
}

/** The account's keys, or the texting account's (copied on the server: the token never comes to the browser). */
function ConnectVoice({ state }: { state: VoiceState }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [v, setV] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<VoiceState>('/channels/voice', { method: 'PUT', body }),
    onSuccess: (saved) => qc.setQueryData(KEY, saved),
  })
  const run = async (body: Record<string, unknown>) => {
    const p = voiceConnectSchema.safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setV({})
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    void run({ accountSid: v.accountSid ?? '', authToken: v.authToken ?? '' })
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const label = t(state.connected ? 'settings.channels.replace' : 'settings.channels.connect', { name: t('settings.channels.voice.title') })
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={label}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {save.isSuccess ? <Alert tone="success">{t('settings.channels.saved')}</Alert> : null}
      {state.canReuseSms && !state.sameAsSms ? (
        <div className="st-actions">
          <button type="button" className="btn soft" disabled={save.isPending} onClick={() => void run({ reuseSms: true })}>
            <Icon name="link" size={16} /> {t('settings.channels.voice.reuseSms')}
          </button>
        </div>
      ) : null}
      <small className="field-hint">{t('settings.channels.voice.how')}</small>
      <TextField
        label={t('settings.channels.voice.accountSid')}
        name="accountSid"
        autoComplete="off"
        placeholder="AC…"
        value={v.accountSid ?? ''}
        onChange={(e: { target: { value: string } }) => setV({ ...v, accountSid: e.target.value })}
        error={errors.accountSid}
      />
      <TextField
        label={t('settings.channels.voice.authToken')}
        name="authToken"
        type="password"
        autoComplete="off"
        value={v.authToken ?? ''}
        onChange={(e: { target: { value: string } }) => setV({ ...v, authToken: e.target.value })}
        error={errors.authToken}
      />
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={save.isPending}>
          <Icon name="check" size={16} stroke={2.4} /> {label}
        </button>
      </div>
    </form>
  )
}

/** Where Twilio sends calls to the salon's numbers: set on each number ("A call comes in", Webhook, HTTP POST). */
function WebhookUrl({ url }: { url: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  return (
    <div className="field">
      <span className="field-label">{t('settings.channels.voice.webhook')}</span>
      <div className="st-actions">
        <code data-testid="voice-webhook-url">{url}</code>
        <button type="button" className="btn ghost sm" onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => undefined)}>
          <Icon name="copy" size={14} /> {copied ? t('settings.channels.sms.copied') : t('settings.channels.sms.copy')}
        </button>
      </div>
      <small className="field-hint">{t('settings.channels.voice.webhookHint')}</small>
    </div>
  )
}

function OwnNumbers({ numbers, onRemove }: { numbers: OwnNumber[]; onRemove: (n: OwnNumber) => void }) {
  const { t } = useTranslation()
  if (!numbers.length) return <small className="field-hint">{t('settings.channels.voice.noNumbers')}</small>
  return (
    <ul className="st-list" aria-label={t('settings.channels.voice.numbers')}>
      {numbers.map((n) => (
        <li key={n.id} className="st-row" data-testid="voice-number">
          <span className="st-row-ic">
            <Icon name="phone" size={18} />
          </span>
          <div>
            <strong>{n.e164}</strong>
            <small>{n.agent ? n.agent.name : t('ai.numbers.noAgent')}</small>
          </div>
          <Chip tone={n.status === 'active' ? 'green' : 'muted'}>{t(`settings.channels.voice.status.${n.status === 'active' ? 'active' : 'inactive'}`)}</Chip>
          <div className="st-actions">
            <button type="button" className="btn ghost sm" onClick={() => onRemove(n)}>
              {t('settings.channels.voice.remove')}
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}

/** One of the account's numbers, checked in Twilio; answered by the AI receptionist picked here (the AI → Numbers page sets the rest). */
function AddNumber() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const agents = useQuery({ queryKey: AGENTS_KEY, queryFn: () => api<{ data: AgentSummary[] }>('/agents').then((r) => r.data) })
  const [e164, setE164] = useState('')
  const [agentId, setAgentId] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const add = useMutation({
    mutationFn: (body: unknown) => api('/phone-numbers', { method: 'POST', body }),
    onSuccess: () => {
      setE164('')
      void qc.invalidateQueries({ queryKey: KEY })
      void qc.invalidateQueries({ queryKey: NUMBERS_KEY })
      void qc.invalidateQueries({ queryKey: AGENTS_KEY })
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const live = (agents.data ?? []).filter((a) => a.status === 'live')
  const chosen = agentId || live[0]?.id || ''
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (!e164Schema.safeParse(e164.trim()).success) return setErrors({ e164: t('settings.channels.voice.numberFormat') })
    if (!chosen) return setErrors({ agentId: t('ai.numbers.agentNeeded') })
    setErrors({})
    add.mutate({ e164: e164.trim(), agentId: chosen })
  }
  const failure = add.error && !Object.keys(apiFields(add.error)).length ? errorText(add.error) : null
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.channels.voice.add')}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {add.isSuccess ? <Alert tone="success">{t('settings.channels.voice.added')}</Alert> : null}
      <TextField
        label={t('settings.channels.voice.number')}
        name="e164"
        type="tel"
        autoComplete="off"
        placeholder="+14165550100"
        value={e164}
        onChange={(e: { target: { value: string } }) => setE164(e.target.value)}
        error={errors.e164}
        hint={t('settings.channels.voice.numberHint')}
      />
      <Pick label={t('ai.numbers.col.agent')} value={chosen} onChange={setAgentId} error={errors.agentId}>
        {live.length ? null : <option value="">{t('ai.numbers.noAgent')}</option>}
        {live.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </Pick>
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={add.isPending}>
          <Icon name="plus" size={16} /> {t('settings.channels.voice.add')}
        </button>
      </div>
    </form>
  )
}

/** The AI receptionist rings the owner's own phone from one of these numbers, through the salon's own account. */
function TestCall({ state }: { state: VoiceState }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const active = state.numbers.filter((n) => n.status === 'active')
  const [to, setTo] = useState(state.myPhone ?? '')
  const [numberId, setNumberId] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const from = numberId || active[0]?.id || ''
  const ring = useMutation({ mutationFn: (body: unknown) => api<{ callId: string; from: string; to: string }>('/channels/voice/test-call', { body }) })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = voiceTestCallSchema.safeParse({ to: to.trim(), numberId: from })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await ring.mutateAsync(p.data)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = ring.error && !Object.keys(apiFields(ring.error)).length ? errorText(ring.error) : null
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.channels.voice.testCall')}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {ring.isSuccess ? <Alert tone="success">{t('settings.channels.voice.testCalling', { to: ring.data.to, from: ring.data.from })}</Alert> : null}
      <TextField
        label={t('settings.channels.voice.testTo')}
        name="to"
        type="tel"
        autoComplete="off"
        placeholder="+14165550100"
        value={to}
        onChange={(e: { target: { value: string } }) => setTo(e.target.value)}
        error={errors.to}
      />
      <Pick label={t('settings.channels.voice.testFrom')} value={from} onChange={setNumberId} error={errors.numberId}>
        {active.map((n) => (
          <option key={n.id} value={n.id}>
            {n.e164}
          </option>
        ))}
      </Pick>
      <small className="field-hint">{t('settings.channels.voice.testHint')}</small>
      <div className="st-actions">
        <button type="submit" className="btn ghost" disabled={ring.isPending}>
          <Icon name="phone" size={16} /> {t('settings.channels.voice.testCall')}
        </button>
      </div>
    </form>
  )
}
