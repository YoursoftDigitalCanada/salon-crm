// Automations → Campaigns (PLAN.md §2I "Marketing campaigns: pick a segment → template → schedule → delivery/open stats",
// review log #47-48): the salon's campaigns with their numbers; one is written (from a template if it likes), aimed at
// a segment or every client, and sent now or at a time; who it reached, and who opened and clicked. Phase 13: an AI call
// campaign (channel voice) holds the call's purpose for the AI, and shows how its calls went (campaignView.ts).
import { type FormEvent, useState } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CAMPAIGN_CHANNELS, CAMPAIGN_LIMITS, CAMPAIGN_WORDS, type CampaignChannel, campaignSaveSchema, type CampaignStatus, campaignUnknownWords, TEMPLATE_LOCALES, type WaTemplateStatus } from '@salon/shared'
import { Alert, apiFields, useErrorText } from '../../auth/kit'
import { Card, Chip, CountUp, Empty, Icon, Menu, Modal, PageHead, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav, useSegments } from '../clients/data'
import { Confirm } from '../settings/common'
import { AutomationTabs } from './Tabs'
import { type CallCounts, type CallProgress, campaignErrorKey, campaignFields, campaignSkipped, campaignStatRows, canStopCalls } from './campaignView'
import '../../styles/pages/workflows.css'
import './messaging.css'

export interface Campaign {
  id: string
  name: string
  status: CampaignStatus
  channel: CampaignChannel
  segment: { id: string; name: string; deleted: boolean } | null
  toEveryone: boolean
  templateId: string | null
  subject: string | null
  body: string
  scheduledAt: string | null
  createdAt: string
  stats: {
    audience: number | null
    noContact: number
    noConsent: number
    recipients: number
    queued: number
    sent: number
    failed: number
    opened: number
    clicked: number
    startedAt: string | null
    finishedAt: string | null
    waiting: number
    error: 'segment_deleted' | 'channel_off' | 'template_off' | null
    /** Numbers on the do-not-call registry, not called (an AI call campaign). */
    dnd?: number
    /** An AI call campaign's calls, by how each went. */
    calls?: CallCounts
    /** Of those: still to call, being called now, cancelled. */
    callProgress?: CallProgress
  }
  /** A WhatsApp campaign's own template at Meta (review log #70); null: not sent for review yet. */
  whatsapp?: { name: string; status: WaTemplateStatus; rejectedReason: string | null; current: boolean } | null
}
interface Audience {
  total: number
  reachable: number
  consenting: number
  connected: boolean
  /** WhatsApp: Meta's limit on people a day the number may start a message to (null: none), and its use today. */
  whatsapp?: { tier: string | null; quality: string | null; dailyLimit: number | null; usedToday: number }
}
interface Recipient {
  id: string
  client: { id: string; name: string }
  recipient: string | null
  status: string
  error: string | null
  sentAt: string | null
  openedAt: string | null
  clickedAt: string | null
}
interface Template {
  event: string
  audience: 'client' | 'team'
  subject: string
  body: string
}

const KEY = ['campaigns'] as const
const CHANNEL_ICON: Record<CampaignChannel, string> = { email: 'mail', sms: 'chat', telegram: 'send', viber: 'phone', whatsapp: 'chat', voice: 'mic' }
/** A WhatsApp campaign goes out only once Meta approves its text (review log #70). */
const waReady = (c: Campaign) => c.channel !== 'whatsapp' || (c.whatsapp?.status === 'approved' && c.whatsapp.current)
/** Why some were left out, in words. */
function skippedWhy(t: TFunction, c: Campaign) {
  return c.channel === 'voice'
    ? t('campaigns.skippedWhyCall', { noConsent: c.stats.noConsent, noContact: c.stats.noContact, dnd: c.stats.dnd ?? 0, dialler: c.stats.calls?.skipped ?? 0 })
    : t('campaigns.skippedWhy', { noConsent: c.stats.noConsent, noContact: c.stats.noContact })
}
const STATUS_TONE: Record<CampaignStatus, string> = { draft: '', scheduled: 'amber', sending: 'accent', sent: 'green' }
const pct = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0)

/** "2026-12-08T14:30" (a datetime-local input's value) for a moment, in this browser's time. */
const localInput = (ms: number) => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

/** `fresh`: read again whenever it's shown (the send dialog: a number or agent set up meanwhile counts at once). */
function useAudience(segmentId: string, channel: CampaignChannel, fresh = false) {
  return useQuery({
    ...(fresh ? { refetchOnMount: 'always' as const } : {}),
    queryKey: [...KEY, 'audience', segmentId, channel],
    queryFn: () => api<Audience>(`/campaigns/audience?channel=${channel}${segmentId ? `&segmentId=${segmentId}` : ''}`),
    placeholderData: keepPreviousData,
  })
}

/* ---------------- page ---------------- */
export function CampaignsPage() {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: KEY, queryFn: () => api<{ data: Campaign[] }>('/campaigns').then((r) => r.data) })
  const [editing, setEditing] = useState<Campaign | 'new' | null>(null)
  const [sending, setSending] = useState<Campaign | null>(null)
  const [deleting, setDeleting] = useState<Campaign | null>(null)
  const [stopping, setStopping] = useState<Campaign | null>(null)
  const [results, setResults] = useState<Campaign | null>(null)
  const rows = list.data ?? []
  const when = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' })

  const unschedule = useMutation({
    mutationFn: (c: Campaign) => api<Campaign>(`/campaigns/${c.id}/unschedule`, { method: 'POST' }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t('campaigns.unscheduled', { name: c.name }), icon: 'pause' })
    },
    onError: (err) => toast({ title: errorText(err), icon: 'info', tone: 'danger' }),
  })

  const skippedText = (c: Campaign) => skippedWhy(t, c)
  const sent = rows.reduce((n, c) => n + c.stats.sent, 0)
  const emails = rows.filter((c) => c.channel === 'email')
  const emailSent = emails.reduce((n, c) => n + c.stats.sent, 0)
  const opened = emails.reduce((n, c) => n + c.stats.opened, 0)
  const clicked = rows.reduce((n, c) => n + c.stats.clicked, 0)

  const statusText = (c: Campaign) =>
    c.status === 'scheduled' && c.scheduledAt
      ? t('campaigns.scheduledFor', { when: when.format(new Date(c.scheduledAt)) })
      : c.status === 'sent' && c.stats.finishedAt
        ? t('campaigns.sentOn', { when: when.format(new Date(c.stats.finishedAt)) })
        : t(`campaigns.status.${c.status}`)

  return (
    <div className="wf-page">
      <PageHead title={t('messaging.title')} sub={t('campaigns.sub')}>
        <button type="button" className="btn accent" onClick={() => setEditing('new')}>
          <Icon name="plus" size={17} stroke={2.4} /> {t('campaigns.create')}
        </button>
      </PageHead>
      <AutomationTabs current="campaigns" />
      {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}

      <section className="wf-kpis">
        <Card className="wk" d={80}>
          <span className="wk-ic">
            <Icon name="send" size={18} />
          </span>
          <small>{t('campaigns.kpi.sent')}</small>
          <strong data-testid="cp-sent">
            <CountUp value={sent} />
          </strong>
        </Card>
        <Card className="wk" d={160}>
          <span className="wk-ic green">
            <Icon name="mail" size={18} />
          </span>
          <small>{t('campaigns.kpi.openRate')}</small>
          <strong>
            <CountUp value={pct(opened, emailSent)} />
            <em>%</em>
          </strong>
        </Card>
        <Card className="wk" d={240}>
          <span className="wk-ic amber">
            <Icon name="link" size={18} />
          </span>
          <small>{t('campaigns.kpi.clicks')}</small>
          <strong>
            <CountUp value={clicked} />
          </strong>
        </Card>
      </section>

      {list.data && !rows.length ? (
        <Card className="wf-empty" d={300}>
          <Empty
            icon="send"
            title={t('campaigns.empty')}
            body={t('campaigns.emptyBody')}
            action={
              <button type="button" className="btn accent sm" onClick={() => setEditing('new')}>
                {t('campaigns.create')}
              </button>
            }
          />
        </Card>
      ) : (
        <div className="cp-list">
          {rows.map((c, i) => {
            const open = c.status === 'draft' || c.status === 'scheduled'
            const done = c.status === 'sent' || c.status === 'sending'
            return (
              <Card key={c.id} className="cp" d={300 + i * 50} aria-label={c.name}>
                <header className="wf-head">
                  <span className="wf-ic">
                    <Icon name={CHANNEL_ICON[c.channel]} size={19} />
                  </span>
                  <div className="wf-title">
                    <h4>{c.name}</h4>
                    <span className="wf-sub">
                      <Chip tone={STATUS_TONE[c.status]} className="sm" dot>
                        {statusText(c)}
                      </Chip>
                      <span>
                        {t(`messaging.channels.${c.channel}`)} · {c.segment ? c.segment.name : c.toEveryone ? t('campaigns.everyone') : t('campaigns.noSegment')}
                      </span>
                    </span>
                  </div>
                  <Menu
                    label={t('campaigns.actionsFor', { name: c.name })}
                    align="end"
                    items={[
                      ...(open ? [{ label: t('campaigns.edit'), icon: 'edit', run: () => setEditing(c) }] : []),
                      ...(open && waReady(c) ? [{ label: t('campaigns.send'), icon: 'send', run: () => setSending(c) }] : []),
                      ...(c.status === 'scheduled' ? [{ label: t('campaigns.unschedule'), icon: 'pause', run: () => unschedule.mutate(c) }] : []),
                      ...(done ? [{ label: t('campaigns.results'), icon: 'list', run: () => setResults(c) }] : []),
                      ...(canStopCalls(c) ? [{ label: t('campaigns.stopCalls'), icon: 'pause', run: () => setStopping(c) }] : []),
                      ...(c.status !== 'sending' ? (['divider', { label: t('campaigns.delete'), icon: 'trash', tone: 'danger', run: () => setDeleting(c) }] as const) : []),
                    ]}
                  />
                </header>
                {c.stats.error ? <Alert tone="error">{t(`campaigns.error.${campaignErrorKey(c.channel, c.stats)}`)}</Alert> : null}
                {c.status === 'sending' && c.stats.waiting ? <Alert tone="info">{t('campaigns.wa.waiting', { count: c.stats.waiting })}</Alert> : null}
                {open && c.channel === 'whatsapp' ? <WaTemplateLine c={c} /> : null}
                {done ? (
                  <dl className="cp-stats" data-testid="cp-stats">
                    {campaignStatRows(c.channel, c.stats).map((r) => (
                      <div key={r.key} data-stat={r.key}>
                        <dt>{t(`campaigns.stat.${r.key}`)}</dt>
                        <dd title={r.key === 'skipped' ? skippedText(c) : undefined}>
                          {r.value}
                          {r.of !== undefined ? <small> {pct(r.value, r.of)}%</small> : null}
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="cp-body">{c.body}</p>
                )}
                <footer className="wf-foot">
                  <span className="grow" />
                  {open ? (
                    <button type="button" className="btn sm accent" disabled={!waReady(c)} onClick={() => setSending(c)}>
                      <Icon name="send" size={14} /> {t('campaigns.send')}
                    </button>
                  ) : (
                    <>
                      {canStopCalls(c) ? (
                        <button type="button" className="btn sm ghost" onClick={() => setStopping(c)}>
                          <Icon name="pause" size={14} /> {t('campaigns.stopCalls')}
                        </button>
                      ) : null}
                      <button type="button" className="btn sm outline" onClick={() => setResults(c)}>
                        <Icon name="list" size={14} /> {t('campaigns.results')}
                      </button>
                    </>
                  )}
                </footer>
              </Card>
            )
          })}
        </div>
      )}

      {editing ? <Editor key={editing === 'new' ? 'new' : editing.id} init={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      {sending ? <SendDialog c={sending} onClose={() => setSending(null)} /> : null}
      {results ? <Results c={rows.find((x) => x.id === results.id) ?? results} onClose={() => setResults(null)} /> : null}
      {stopping ? (
        <Confirm
          title={t('campaigns.stopTitle', { name: stopping.name })}
          body={t('campaigns.stopBody')}
          action={t('campaigns.stopCalls')}
          run={() =>
            api<{ stopped: number }>(`/campaigns/${stopping.id}/stop`, { method: 'POST' }).then((r) => {
              toast({ title: t('campaigns.stopped', { count: r.stopped }), icon: 'pause' })
              return qc.invalidateQueries({ queryKey: KEY })
            })
          }
          onClose={() => setStopping(null)}
        />
      ) : null}
      {deleting ? (
        <Confirm
          title={t('campaigns.deleteTitle', { name: deleting.name })}
          body={t(deleting.status === 'sent' ? 'campaigns.deleteSentBody' : 'campaigns.deleteBody')}
          action={t('campaigns.delete')}
          run={() => api(`/campaigns/${deleting.id}`, { method: 'DELETE' }).then(() => qc.invalidateQueries({ queryKey: KEY }))}
          onClose={() => setDeleting(null)}
        />
      ) : null}
    </div>
  )
}

/* ---------------- who it reaches ---------------- */
function AudienceLine({ segmentId, channel }: { segmentId: string; channel: CampaignChannel }) {
  const { t } = useTranslation()
  const a = useAudience(segmentId, channel)
  if (!a.data) return null
  if (!a.data.connected) return <Alert tone="error">{channel === 'voice' ? t('campaigns.voiceNotConnected') : t('campaigns.notConnected', { channel: t(`messaging.channels.${channel}`) })}</Alert>
  return (
    <p className="cp-audience" data-testid="cp-audience">
      <Icon name="users" size={15} /> {t('campaigns.reaches', { count: a.data.consenting, total: a.data.total })}
      {a.data.total > a.data.consenting ? <small> {t('campaigns.reachesWhy', { noContact: a.data.total - a.data.reachable, noConsent: a.data.reachable - a.data.consenting })}</small> : null}
      {a.data.whatsapp ? (
        <small className="cp-wa-limit" data-testid="cp-wa-limit">
          {' '}
          {a.data.whatsapp.dailyLimit === null
            ? t('campaigns.wa.noLimit', { used: a.data.whatsapp.usedToday })
            : t('campaigns.wa.limit', { limit: a.data.whatsapp.dailyLimit, used: a.data.whatsapp.usedToday })}
          {a.data.whatsapp.quality ? ` ${t('campaigns.wa.quality', { quality: a.data.whatsapp.quality })}` : ''}
        </small>
      ) : null}
    </p>
  )
}

/* ---------------- a WhatsApp campaign's template at Meta (review log #70) ---------------- */
function WaTemplateLine({ c }: { c: Campaign }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [error, setError] = useState<string | null>(null)
  const submit = useMutation({
    mutationFn: () => api<Campaign>(`/campaigns/${c.id}/whatsapp`, { method: 'POST' }),
    onSuccess: () => {
      setError(null)
      void qc.invalidateQueries({ queryKey: KEY })
    },
    onError: (err) => setError(errorText(err)),
  })
  const w = c.whatsapp && c.whatsapp.current ? c.whatsapp : null
  const state = w?.status ?? 'none'
  const canSubmit = state !== 'pending' && state !== 'approved'
  return (
    <div className="cp-wa" data-testid="cp-wa">
      <Chip tone={state === 'approved' ? 'green' : state === 'pending' ? 'amber' : state === 'rejected' || state === 'paused' ? 'red' : undefined} className="sm" dot>
        {t(`messaging.wa.status.${state}`)}
      </Chip>
      <small>{state === 'rejected' && w?.rejectedReason ? t('campaigns.wa.rejected', { reason: w.rejectedReason }) : t(`campaigns.wa.hint.${state === 'approved' ? 'approved' : state === 'pending' ? 'pending' : 'none'}`)}</small>
      {canSubmit ? (
        <button type="button" className="btn sm outline" disabled={submit.isPending} onClick={() => submit.mutate()}>
          {t('campaigns.wa.submit')}
        </button>
      ) : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
    </div>
  )
}

/* ---------------- editor ---------------- */
function Editor({ init, onClose }: { init: Campaign | null; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const segments = useSegments()
  const [name, setName] = useState(init?.name ?? '')
  const [segmentId, setSegmentId] = useState(init?.segment && !init.segment.deleted ? init.segment.id : '')
  const [channel, setChannel] = useState<CampaignChannel>(init?.channel ?? 'email')
  const [subject, setSubject] = useState(init?.subject ?? '')
  const [body, setBody] = useState(init?.body ?? '')
  const templateId = init?.templateId ?? null
  const [errors, setErrors] = useState<Record<string, string>>({})
  const locale = (TEMPLATE_LOCALES as readonly string[]).includes(i18n.resolvedLanguage ?? '') ? i18n.resolvedLanguage! : 'en'
  const fields = campaignFields(channel)
  const templates = useQuery({
    enabled: fields.templates,
    queryKey: ['settings', 'templates', channel, locale],
    // WhatsApp campaigns start from the text messages' words (WhatsApp templates are per event, at Meta).
    queryFn: () => api<{ data: Template[] }>(`/messaging/templates?channel=${channel === 'whatsapp' ? 'sms' : channel}&locale=${locale}`).then((r) => r.data),
  })
  // Only the client templates whose words a campaign can fill (a reminder's {{time}} has no visit here).
  const usable = (fields.templates ? (templates.data ?? []) : []).filter((x) => x.audience === 'client' && !campaignUnknownWords(`${channel === 'email' ? x.subject : ''} ${x.body}`).length)

  const draft = { name, segmentId: segmentId || null, channel, subject: channel === 'email' ? subject : null, body, templateId }
  const save = useMutation({
    mutationFn: (b: unknown) => (init ? api<Campaign>(`/campaigns/${init.id}`, { method: 'PUT', body: b }) : api<Campaign>('/campaigns', { body: b })),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t(init ? 'campaigns.saved' : 'campaigns.created', { name: c.name }), icon: 'check' })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = campaignSaveSchema.safeParse(draft)
    if (!p.success) {
      const out: Record<string, string> = {}
      for (const i of p.error.issues) out[i.path.join('.')] ??= i.message
      return setErrors(out)
    }
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const max = fields.max
  const err = (k: string) => errors[k]
  const applyTemplate = (event: string) => {
    const x = usable.find((y) => y.event === event)
    if (!x) return
    if (channel === 'email') setSubject(x.subject)
    setBody(x.body)
    setErrors({})
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={init ? init.name : t('campaigns.create')}
      sub={t('campaigns.editorSub')}
      icon="send"
      width={680}
      className="wf-builder"
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="cp-form" className="btn accent" disabled={save.isPending}>
            <Icon name="check" size={16} stroke={2.2} /> {t('campaigns.save')}
          </button>
        </>
      }
    >
      <form id="cp-form" className="form" onSubmit={submit} noValidate aria-label={t('campaigns.editor')}>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <div className="field">
          <label className="field-label" htmlFor="cp-name">
            {t('campaigns.name')}
          </label>
          <input id="cp-name" className={`input${err('name') ? ' invalid' : ''}`} value={name} maxLength={CAMPAIGN_LIMITS.name} onChange={(e) => setName(e.target.value)} aria-invalid={err('name') ? true : undefined} />
          {err('name') ? <small className="field-error">{err('name')}</small> : null}
        </div>

        <div className="field">
          <label className="field-label" htmlFor="cp-segment">
            {t('campaigns.audience')}
          </label>
          <select id="cp-segment" className={`input${err('segmentId') ? ' invalid' : ''}`} value={segmentId} onChange={(e) => setSegmentId(e.target.value)}>
            <option value="">{t('campaigns.everyone')}</option>
            {(segments.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          {err('segmentId') ? <small className="field-error">{err('segmentId')}</small> : null}
        </div>

        <div className="field">
          <span className="field-label">{t('campaigns.channel')}</span>
          <Segmented
            label={t('campaigns.channel')}
            value={channel}
            onChange={(v: CampaignChannel) => {
              setChannel(v)
              setErrors({})
            }}
            items={CAMPAIGN_CHANNELS.map((v) => ({ value: v, label: t(`messaging.channels.${v}`) }))}
          />
          <AudienceLine segmentId={segmentId} channel={channel} />
        </div>

        {usable.length ? (
          <div className="field">
            <label className="field-label" htmlFor="cp-template">
              {t('campaigns.fromTemplate')}
            </label>
            <select id="cp-template" className="input" value="" onChange={(e) => applyTemplate(e.target.value)}>
              <option value="">{t('campaigns.chooseTemplate')}</option>
              {usable.map((x) => (
                <option key={x.event} value={x.event}>
                  {t(`messaging.events.${x.event}`)}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        {fields.subject ? (
          <div className="field">
            <label className="field-label" htmlFor="cp-subject">
              {t('campaigns.subject')}
            </label>
            <input id="cp-subject" className={`input${err('subject') ? ' invalid' : ''}`} value={subject} maxLength={CAMPAIGN_LIMITS.subject} onChange={(e) => setSubject(e.target.value)} aria-invalid={err('subject') ? true : undefined} />
            {err('subject') ? <small className="field-error">{err('subject')}</small> : null}
          </div>
        ) : null}

        <div className="field">
          <label className="field-label" htmlFor="cp-body">
            {t(fields.bodyLabel)}
          </label>
          <textarea id="cp-body" className={`input${err('body') ? ' invalid' : ''}`} rows={6} value={body} onChange={(e) => setBody(e.target.value)} aria-invalid={err('body') ? true : undefined} />
          <small className={`field-hint${body.length > max ? ' over' : ''}`}>
            {fields.words ? t('campaigns.words', { words: CAMPAIGN_WORDS.map((w) => `{{${w}}}`).join(' ') }) : t('campaigns.purposeHint')} · {body.length} / {max}
          </small>
          {err('body') ? <small className="field-error">{err('body')}</small> : null}
          <small className="field-hint">{t(fields.footer ? 'campaigns.footerNote' : 'campaigns.callNote')}</small>
        </div>
      </form>
    </Modal>
  )
}

/* ---------------- send now or later ---------------- */
function SendDialog({ c, onClose }: { c: Campaign; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [later, setLater] = useState(c.status === 'scheduled')
  const [at, setAt] = useState(() => localInput(c.scheduledAt ? Date.parse(c.scheduledAt) : Date.now() + 3_600_000))
  const [minAt] = useState(() => localInput(Date.now()))
  const [error, setError] = useState<string | null>(null)
  const a = useAudience(c.segment && !c.segment.deleted ? c.segment.id : '', c.channel, true)
  const send = useMutation({
    mutationFn: () => api<Campaign>(`/campaigns/${c.id}/send`, { body: { at: later ? new Date(at).toISOString() : null } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t(later ? 'campaigns.scheduled' : 'campaigns.sending', { name: r.name }), icon: 'send' })
      onClose()
    },
    onError: (err) => {
      const f = apiFields(err)
      setError(Object.values(f)[0] ?? errorText(err))
    },
  })
  const n = a.data?.consenting ?? 0
  return (
    <Modal
      open
      onClose={onClose}
      title={t('campaigns.sendTitle', { name: c.name })}
      icon="send"
      width={480}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={send.isPending || !a.data} onClick={() => send.mutate()}>
            <Icon name="send" size={16} /> {later ? t('campaigns.scheduleIt') : t('campaigns.sendNow', { count: n })}
          </button>
        </>
      }
    >
      <div className="form">
        {error ? <Alert tone="error">{error}</Alert> : null}
        <div className="wb-triggers" role="radiogroup" aria-label={t('campaigns.when')}>
          {[false, true].map((v) => (
            <button key={String(v)} type="button" role="radio" aria-checked={later === v} className={`wb-trigger${later === v ? ' on' : ''}`} onClick={() => setLater(v)}>
              <span>
                <Icon name={v ? 'clock' : 'send'} size={17} />
              </span>
              {t(v ? 'campaigns.later' : 'campaigns.now')}
            </button>
          ))}
        </div>
        {later ? (
          <div className="field">
            <label className="field-label" htmlFor="cp-at">
              {t('campaigns.at')}
            </label>
            <input id="cp-at" type="datetime-local" className="input" value={at} min={minAt} onChange={(e) => setAt(e.target.value)} />
            <small className="field-hint">{t('campaigns.atHint')}</small>
          </div>
        ) : null}
        <AudienceLine segmentId={c.segment && !c.segment.deleted ? c.segment.id : ''} channel={c.channel} />
      </div>
    </Modal>
  )
}

/* ---------------- who it reached ---------------- */
function Results({ c, onClose }: { c: Campaign; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const [page, setPage] = useState(1)
  const r = useQuery({
    queryKey: [...KEY, c.id, 'recipients', page],
    queryFn: () => api<{ data: Recipient[]; total: number; page: number }>(`/campaigns/${c.id}/recipients?page=${page}&limit=50`),
    placeholderData: keepPreviousData,
  })
  const when = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'short', timeStyle: 'short' })
  const pages = Math.max(1, Math.ceil((r.data?.total ?? 0) / 50))
  return (
    <Modal open onClose={onClose} title={c.name} sub={t('campaigns.resultsSub', { count: c.stats.recipients })} icon="list" width={760}>
      {r.error ? <Alert tone="error">{errorText(r.error)}</Alert> : null}
      {campaignSkipped(c.channel, c.stats) ? <p className="cp-audience">{skippedWhy(t, c)}</p> : null}
      {r.data && !r.data.data.length ? <Empty icon="send" title={t('campaigns.noRecipients')} /> : null}
      <ul className="cp-recipients">
        {(r.data?.data ?? []).map((x) => (
          <li key={x.id} data-testid="cp-recipient">
            <b>{x.client.name}</b>
            <span className="muted">{x.recipient}</span>
            <Chip tone={x.status === 'failed' || x.status === 'no_answer' ? 'red' : x.status === 'queued' || x.status === 'in_progress' ? 'amber' : x.status === 'skipped' || x.status === 'cancelled' ? undefined : 'green'} className="sm">
              {c.channel === 'voice' ? t(`campaigns.call.${x.status}`) : t(`messaging.statuses.${x.status}`)}
            </Chip>
            <span className="cp-marks">
              {x.openedAt ? <span title={when.format(new Date(x.openedAt))}>{t('campaigns.stat.opened')}</span> : null}
              {x.clickedAt ? <span title={when.format(new Date(x.clickedAt))}>{t('campaigns.stat.clicked')}</span> : null}
            </span>
            {x.error ? <small className="field-error">{x.error}</small> : null}
          </li>
        ))}
      </ul>
      {pages > 1 ? (
        <div className="cp-pages">
          <button type="button" className="btn sm ghost" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            {t('campaigns.prev')}
          </button>
          <span>
            {page} / {pages}
          </span>
          <button type="button" className="btn sm ghost" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
            {t('campaigns.next')}
          </button>
        </div>
      ) : null}
      {c.channel !== 'voice' ? <p className="field-hint">{t('campaigns.opensNote')}</p> : null}
    </Modal>
  )
}
