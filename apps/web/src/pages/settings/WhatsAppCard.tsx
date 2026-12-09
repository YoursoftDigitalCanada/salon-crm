import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { WaAccountView, WaAiView, WaAppSync, WaFlowView, WaOwnAppInput, WaOwnAppWebhook, WaSignupInput } from '@salon/shared'
import { Alert, apiFields, PasswordField, TextField, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Toggle } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from './common'

const KEY = ['settings', 'whatsapp'] as const
const FLOW_KEY = ['settings', 'whatsapp', 'booking-flow'] as const
const AI_KEY = ['settings', 'whatsapp', 'ai'] as const
// Under 'settings': a sync or an order (settings.changed) refreshes it.
const CATALOG_KEY = ['settings', 'whatsapp', 'catalog'] as const

interface WaCatalog {
  catalogId: string | null
  syncedAt: string | null
  items: number
  problems: { retailerId: string; name: string; kind: 'photo' | 'meta'; message: string | null }[]
  orders: { id: string; at: string; client: { id: string; name: string } | null; status: 'received' | 'sale' | 'failed'; reason: string | null; saleId: string | null; total: string | null; lines: { quantity: number; name: string | null; retailerId: string }[] }[]
}

/**
 * Selling in WhatsApp (review log #72): the catalog the salon connected in WhatsApp Manager, filled with its retail
 * products and services; orders clients send from it become open sales at the till.
 */
function CatalogRow() {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: CATALOG_KEY, queryFn: () => api<WaCatalog>('/whatsapp/catalog') })
  const [id, setId] = useState('')
  const done = (v: WaCatalog) => qc.setQueryData(CATALOG_KEY, v)
  const save = useMutation({ mutationFn: () => api<WaCatalog>('/whatsapp/catalog', { method: 'PUT', body: { catalogId: id.trim() } }), onSuccess: done })
  const sync = useMutation({ mutationFn: () => api<WaCatalog>('/whatsapp/catalog/sync', { method: 'POST' }), onSuccess: done })
  const remove = useMutation({ mutationFn: () => api<WaCatalog>('/whatsapp/catalog', { method: 'DELETE' }), onSuccess: done })
  const v = q.data
  if (!v) return null
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
  const err = save.error ?? sync.error ?? remove.error
  const fieldError = save.error ? apiFields(save.error).catalogId : undefined
  const photo = v.problems.filter((p) => p.kind === 'photo').map((p) => p.name)
  const refused = v.problems.filter((p) => p.kind === 'meta')
  return (
    <li className="st-row" data-testid="wa-catalog">
      <span className="st-row-ic">
        <Icon name="tag" size={18} />
      </span>
      <div>
        <strong>{t('settings.channels.whatsapp.catalog.title')}</strong>
        {v.catalogId ? (
          <>
            <small data-testid="wa-catalog-state">
              {t('settings.channels.whatsapp.catalog.state', { id: v.catalogId, count: v.items })}
              {v.syncedAt ? ` · ${t('settings.channels.whatsapp.catalog.synced', { when: when(v.syncedAt) })}` : ''}
            </small>
            {photo.length ? <small className="field-hint">{t('settings.channels.whatsapp.catalog.needPhoto', { items: photo.join(', ') })}</small> : null}
            {refused.map((p) => (
              <small key={p.retailerId} className="field-hint">
                {t('settings.channels.whatsapp.catalog.refused', { item: p.name, why: p.message ?? '' })}
              </small>
            ))}
            {v.orders.length ? (
              <ul className="wa-orders" data-testid="wa-orders" aria-label={t('settings.channels.whatsapp.catalog.orders')}>
                {v.orders.slice(0, 5).map((o) => (
                  <li key={o.id}>
                    <span>{o.client?.name ?? t('settings.channels.whatsapp.catalog.someone')}</span>
                    <span>{o.lines.map((l) => `${l.quantity} × ${l.name ?? l.retailerId}`).join(', ')}</span>
                    <Chip tone={o.status === 'sale' ? 'green' : o.status === 'failed' ? 'amber' : undefined}>
                      {o.status === 'sale' && o.total
                        ? t('settings.channels.whatsapp.catalog.sale', { total: o.total })
                        : t(`settings.channels.whatsapp.catalog.status.${o.status}`)}
                    </Chip>
                    <small>{when(o.at)}</small>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <form
            className="form"
            noValidate
            aria-label={t('settings.channels.whatsapp.catalog.title')}
            onSubmit={(e) => {
              e.preventDefault()
              save.mutate()
            }}
          >
            <small>{t('settings.channels.whatsapp.catalog.how')}</small>
            <TextField
              label={t('settings.channels.whatsapp.catalog.id')}
              name="catalogId"
              inputMode="numeric"
              autoComplete="off"
              value={id}
              onChange={(e: { target: { value: string } }) => setId(e.target.value)}
              error={fieldError}
            />
            <div className="st-actions">
              <button type="submit" className="btn sm" disabled={save.isPending || !id.trim()}>
                {t('settings.channels.whatsapp.catalog.connect')}
              </button>
            </div>
          </form>
        )}
        {err && !fieldError ? <Alert tone="error">{errorText(err)}</Alert> : null}
      </div>
      {v.catalogId ? (
        <div className="st-actions">
          <button type="button" className="btn outline sm" disabled={sync.isPending} onClick={() => sync.mutate()}>
            {t('settings.channels.whatsapp.catalog.sync')}
          </button>
          <button type="button" className="btn ghost sm" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {t('settings.channels.whatsapp.catalog.remove')}
          </button>
        </div>
      ) : null}
    </li>
  )
}

// Under 'settings': the hourly read of Meta's charges (settings.changed) refreshes it.
const COSTS_KEY = ['settings', 'whatsapp', 'costs'] as const

type CostCategory = 'marketing' | 'utility' | 'authentication' | 'service'
interface WaCosts {
  days: number
  currency: string | null
  syncedAt: string | null
  categories: { category: CostCategory; sent: number; charged: number; free: number; cost: number }[]
  totalCost: number
}

/**
 * What WhatsApp cost lately (review log #71): messages Meta charged and those it didn't, from each message's status,
 * and the money Meta reports charging, by category, in the account's currency. No rates of ours: Meta's numbers only.
 */
function CostsRow() {
  const { t, i18n } = useTranslation()
  const q = useQuery({ queryKey: COSTS_KEY, queryFn: () => api<WaCosts>('/whatsapp/costs?days=30') })
  const v = q.data
  if (!v) return null
  const charged = v.categories.reduce((n, c) => n + c.charged, 0)
  const free = v.categories.reduce((n, c) => n + c.free, 0)
  const money = (n: number) =>
    v.currency
      ? new Intl.NumberFormat(i18n.language, { style: 'currency', currency: v.currency, minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(n)
      : String(n)
  const parts = v.categories.filter((c) => c.cost > 0).map((c) => `${t(`settings.channels.whatsapp.costs.${c.category}`)} ${money(c.cost)}`)
  return (
    <li className="st-row slim" data-testid="wa-costs">
      <div>
        <strong>{t('settings.channels.whatsapp.costs.counts', { days: v.days, charged, free })}</strong>
        <small>
          {v.syncedAt
            ? [t('settings.channels.whatsapp.costs.charged', { amount: money(v.totalCost) }), ...parts].join(' · ')
            : t('settings.channels.whatsapp.costs.notYet')}
        </small>
      </div>
    </li>
  )
}

/**
 * Booking in WhatsApp (review log #60): clients who write "Hi" get the menu; Book opens this Flow, which books live
 * times. Until it's published, Book answers with the booking page's link.
 */
function BookingFlowRow() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: FLOW_KEY, queryFn: () => api<WaFlowView>('/whatsapp/flows/booking') })
  const setup = useMutation({
    mutationFn: () => api<WaFlowView>('/whatsapp/flows/booking', { method: 'POST' }),
    onSuccess: (v) => qc.setQueryData(FLOW_KEY, v),
  })
  const v = q.data
  const tone = v?.status === 'published' ? 'green' : v?.status === 'draft' ? 'amber' : 'muted'
  return (
    <li className="st-row" data-testid="whatsapp-booking-flow">
      <span className="st-row-ic">
        <Icon name="calendar" size={18} />
      </span>
      <div>
        <strong>{t('settings.channels.whatsapp.flow.title')}</strong>
        <small>{t(`settings.channels.whatsapp.flow.${v?.status ?? 'none'}`)}</small>
        {v?.errors.length ? <small className="field-hint">{v.errors.join(' · ')}</small> : null}
        {q.error || setup.error ? <Alert tone="error">{errorText(q.error ?? setup.error)}</Alert> : null}
      </div>
      {v ? <Chip tone={tone}>{t(`settings.channels.whatsapp.flow.chip.${v.status}`)}</Chip> : null}
      <div className="st-actions">
        <button type="button" className="btn ghost sm" disabled={!v || setup.isPending} onClick={() => setup.mutate()}>
          {t(v?.status === 'none' ? 'settings.channels.whatsapp.flow.setUp' : 'settings.channels.whatsapp.flow.redo')}
        </button>
      </div>
    </li>
  )
}

/**
 * AI replies (review log #62): when on, the bot answers what clients write in words, books from the chat with live
 * times, and hands the chat to the team in the Inbox when it should. Off until the salon turns it on.
 */
export function AiRepliesRow() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: AI_KEY, queryFn: () => api<WaAiView>('/whatsapp/ai') })
  const set = useMutation({
    mutationFn: (enabled: boolean) => api<WaAiView>('/whatsapp/ai', { method: 'PUT', body: { enabled } }),
    onSuccess: (v) => qc.setQueryData(AI_KEY, v),
  })
  const v = q.data
  return (
    <li className="st-row" data-testid="whatsapp-ai">
      <span className="st-row-ic">
        <Icon name="sparkle" size={18} />
      </span>
      <div>
        <strong>{t('settings.channels.whatsapp.ai.title')}</strong>
        <small>{t(v && !v.available ? 'settings.channels.whatsapp.ai.unavailable' : 'settings.channels.whatsapp.ai.hint')}</small>
        {q.error || set.error ? <Alert tone="error">{errorText(q.error ?? set.error)}</Alert> : null}
      </div>
      {v ? <Chip tone={v.enabled ? 'green' : 'muted'}>{t(v.enabled ? 'settings.channels.whatsapp.ai.on' : 'settings.channels.whatsapp.ai.off')}</Chip> : null}
      <div className="st-actions">
        {v?.available ? <Toggle on={v.enabled} label={t('settings.channels.whatsapp.ai.title')} onChange={(on) => set.mutate(on)} /> : null}
      </div>
    </li>
  )
}

/** Meta's JavaScript SDK, as the Embedded Signup docs load it (PLAN.md review log #54). */
interface FB {
  init(o: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void
  login(cb: (r: { authResponse?: { code?: string } | null }) => void, o: Record<string, unknown>): void
}
declare global {
  interface Window {
    FB?: FB
    fbAsyncInit?: () => void
  }
}

/**
 * A number shared with the WhatsApp Business app (review log #73): how far Meta's one-time copy of the app's contacts
 * and chats got, and asking again (within 24 hours) when Meta didn't take it. Disconnecting is done in the app.
 */
function AppSyncRow({ sync, onView }: { sync: WaAppSync; onView: (v: WaAccountView) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const retry = useMutation({ mutationFn: () => api<WaAccountView>('/whatsapp/account/app-sync', { method: 'POST' }), onSuccess: onView })
  const failed = sync.contacts.error ?? sync.history.error
  // When the card was opened: whether Meta still takes the request (24 hours from connecting).
  const [now] = useState(() => Date.now())
  const open = Date.parse(sync.until) > now
  const chats = sync.history.declined
    ? t('settings.channels.whatsapp.app.historyDeclined')
    : sync.history.progress !== null
      ? t('settings.channels.whatsapp.app.historyProgress', { progress: sync.history.progress, count: sync.copied.messages })
      : sync.history.requestId
        ? t('settings.channels.whatsapp.app.historyAsked')
        : t('settings.channels.whatsapp.app.notAsked')
  return (
    <li className="st-row" data-testid="wa-app-sync">
      <div>
        <strong>{t('settings.channels.whatsapp.app.title')}</strong>
        <small data-testid="wa-app-contacts">
          {sync.contacts.requestId ? t('settings.channels.whatsapp.app.contactsAsked', { count: sync.copied.contacts }) : t('settings.channels.whatsapp.app.notAsked')}
        </small>
        <small data-testid="wa-app-history">{chats}</small>
        {failed ? <small className="bad">{t('settings.channels.whatsapp.app.failed', { error: failed })}</small> : null}
        {retry.isError ? <Alert tone="error">{errorText(retry.error)}</Alert> : null}
        <small>{t('settings.channels.whatsapp.app.offboard')}</small>
      </div>
      {failed && open ? (
        <div className="st-actions">
          <button type="button" className="btn ghost sm" disabled={retry.isPending} onClick={() => retry.mutate()}>
            {t('settings.channels.whatsapp.app.retry')}
          </button>
        </div>
      ) : null}
    </li>
  )
}

let sdk: Promise<FB> | null = null
function loadSdk(appId: string, version: string): Promise<FB> {
  sdk ??= new Promise<FB>((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB!.init({ appId, autoLogAppEvents: true, xfbml: true, version })
      resolve(window.FB!)
    }
    const s = document.createElement('script')
    s.src = 'https://connect.facebook.net/en_US/sdk.js'
    s.async = true
    s.defer = true
    s.crossOrigin = 'anonymous'
    s.onerror = () => {
      sdk = null
      reject(new Error('sdk'))
    }
    document.body.appendChild(s)
  })
  return sdk
}

/**
 * Meta's popup: resolves with the code (login callback) and the new account's ids (the WA_EMBEDDED_SIGNUP message),
 * which arrive separately; null when the salon closes it before the end. `coexistence` (review log #73): the salon
 * connects the number it uses in the WhatsApp Business app (Meta's featureType "whatsapp_business_app_onboarding"); that
 * flow ends with FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING and the account's id only.
 */
function metaSignup(fb: FB, configId: string, coexistence: boolean): Promise<WaSignupInput | null> {
  return new Promise((resolve) => {
    let code: string | null | undefined
    let ids: { wabaId: string; phoneNumberId?: string; coexistence?: boolean } | null | undefined
    const done = () => {
      if (code === undefined || ids === undefined) return
      window.removeEventListener('message', onMessage)
      resolve(code && ids ? { code, ...ids } : null)
    }
    const onMessage = (event: MessageEvent) => {
      if (!event.origin.endsWith('facebook.com')) return
      try {
        const data = JSON.parse(String(event.data)) as { type?: string; event?: string; data?: { waba_id?: string; phone_number_id?: string } }
        if (data.type !== 'WA_EMBEDDED_SIGNUP') return
        if (data.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') ids = data.data?.waba_id ? { wabaId: data.data.waba_id, coexistence: true } : null
        else ids = data.event?.startsWith('FINISH') && data.data?.waba_id && data.data.phone_number_id ? { wabaId: data.data.waba_id, phoneNumberId: data.data.phone_number_id } : null
        done()
      } catch {
        /* not Meta's signup message */
      }
    }
    window.addEventListener('message', onMessage)
    fb.login(
      (r) => {
        code = r.authResponse?.code ?? null
        // Closed without finishing: no message will come.
        if (!code) ids ??= null
        done()
      },
      {
        config_id: configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: coexistence ? { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' } : { setup: {} },
      },
    )
  })
}

/** A value the owner pastes into Meta's dashboard, with a copy button. */
function CopyValue({ label, value, testId }: { label: string; value: string; testId: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <div className="st-actions">
        <code data-testid={testId}>{value}</code>
        <button type="button" className="btn ghost sm" aria-label={`${t('settings.channels.whatsapp.own.copy')}: ${label}`} onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => undefined)}>
          <Icon name="copy" size={14} /> {copied ? t('settings.channels.whatsapp.own.copied') : t('settings.channels.whatsapp.own.copy')}
        </button>
      </div>
    </div>
  )
}

/**
 * Phase 18C: connected with the salon's own Meta app. What to paste in that app's WhatsApp webhook settings: the
 * salon's own callback URL and verify token, and the fields to subscribe. Never the app secret or the token.
 */
function OwnAppWebhookRow({ hook }: { hook: WaOwnAppWebhook }) {
  const { t } = useTranslation()
  return (
    <li className="st-row" data-testid="wa-own-webhook">
      <span className="st-row-ic">
        <Icon name="link" size={18} />
      </span>
      <div>
        <strong>{t('settings.channels.whatsapp.own.webhookTitle')}</strong>
        <small>{t('settings.channels.whatsapp.own.webhookHow', { fields: hook.fields.join(', ') })}</small>
        <CopyValue label={t('settings.channels.whatsapp.own.callbackUrl')} value={hook.callbackUrl} testId="wa-own-callback" />
        <CopyValue label={t('settings.channels.whatsapp.own.verifyToken')} value={hook.verifyToken} testId="wa-own-verify-token" />
        <small className="field-hint">{t('settings.channels.whatsapp.own.appIdIs', { id: hook.appId })}</small>
      </div>
    </li>
  )
}

const EMPTY_OWN: WaOwnAppInput = { appId: '', appSecret: '', accessToken: '', wabaId: '', phoneNumberId: '', pin: '' }

/**
 * Phase 18C: connect with the salon's own Meta app instead of Meta's sign-up window: the app's id and secret, a System
 * User token and the account and number ids, each with where to find it in Meta's dashboard. Checked with Meta before
 * anything is kept; the secret and token are never shown again.
 */
function OwnAppForm({ onDone, onCancel }: { onDone: (v: WaAccountView) => void; onCancel: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [d, setD] = useState<WaOwnAppInput>(EMPTY_OWN)
  const save = useMutation({
    mutationFn: () => api<WaAccountView>('/whatsapp/own-app', { method: 'POST', body: { ...d, pin: d.pin?.trim() ? d.pin.trim() : undefined } }),
    onSuccess: onDone,
  })
  const fields = save.error ? apiFields(save.error) : {}
  const set = (k: keyof WaOwnAppInput) => (e: { target: { value: string } }) => setD((x) => ({ ...x, [k]: e.target.value }))
  const k = (s: string) => `settings.channels.whatsapp.own.${s}`
  const filled = d.appId.trim() && d.appSecret.trim() && d.accessToken.trim() && d.wabaId.trim() && d.phoneNumberId.trim()
  return (
    <form
      className="form"
      noValidate
      aria-label={t(k('title'))}
      data-testid="wa-own-form"
      onSubmit={(e) => {
        e.preventDefault()
        save.mutate()
      }}
    >
      <strong>{t(k('title'))}</strong>
      <small className="field-hint">{t(k('intro'))}</small>
      <TextField label={t(k('appId'))} name="appId" inputMode="numeric" autoComplete="off" value={d.appId} onChange={set('appId')} hint={t(k('appIdHint'))} error={fields.appId} />
      <PasswordField label={t(k('appSecret'))} name="appSecret" autoComplete="off" value={d.appSecret} onChange={set('appSecret')} hint={t(k('appSecretHint'))} error={fields.appSecret} />
      <PasswordField label={t(k('accessToken'))} name="accessToken" autoComplete="off" value={d.accessToken} onChange={set('accessToken')} hint={t(k('accessTokenHint'))} error={fields.accessToken} />
      <TextField label={t(k('wabaId'))} name="wabaId" inputMode="numeric" autoComplete="off" value={d.wabaId} onChange={set('wabaId')} hint={t(k('wabaIdHint'))} error={fields.wabaId} />
      <TextField label={t(k('phoneNumberId'))} name="phoneNumberId" inputMode="numeric" autoComplete="off" value={d.phoneNumberId} onChange={set('phoneNumberId')} hint={t(k('phoneNumberIdHint'))} error={fields.phoneNumberId} />
      <TextField label={t(k('pin'))} name="pin" inputMode="numeric" autoComplete="off" maxLength={6} value={d.pin ?? ''} onChange={set('pin')} hint={t(k('pinHint'))} error={fields.pin} />
      {save.error && !Object.keys(fields).length ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
      <div className="st-actions">
        <button type="submit" className="btn accent" disabled={save.isPending || !filled}>
          {t(k('submit'))}
        </button>
        <button type="button" className="btn ghost" disabled={save.isPending} onClick={onCancel}>
          {t(k('cancel'))}
        </button>
      </div>
    </form>
  )
}

/**
 * Settings → Channels → WhatsApp (Phase 11, PLAN.md review log #54): the salon connects its own WhatsApp number through
 * Meta's Embedded Signup. With the local stand-in (CHANNELS_MODE=fake) the button plays Meta's popup.
 */
export default function WhatsAppCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: KEY, queryFn: () => api<WaAccountView>('/whatsapp/account') })
  const [removing, setRemoving] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  // Phase 18C: the own-app form is open; it just connected.
  const [ownOpen, setOwnOpen] = useState(false)
  const [ownSaved, setOwnSaved] = useState(false)
  // The number's quality and Meta's messaging limit, read again now (review log #70).
  const check = useMutation({ mutationFn: () => api<WaAccountView>('/whatsapp/account/check', { method: 'POST' }), onSuccess: (v) => qc.setQueryData(KEY, v) })
  const mounted = useRef(true)
  useEffect(() => () => void (mounted.current = false), [])
  const connect = useMutation({
    mutationFn: async (coexistence: boolean) => {
      setCancelled(false)
      const v = q.data!
      let body: WaSignupInput | null
      if (v.fake) {
        // The stand-in's popup: Meta's coexistence event names the account only.
        const s = await api<WaSignupInput>('/dev/whatsapp/signup', { method: 'POST', body: coexistence ? { coexistence } : {} })
        body = coexistence ? { code: s.code, wabaId: s.wabaId, coexistence } : s
      } else body = await metaSignup(await loadSdk(v.signup!.appId, v.signup!.graphVersion), v.signup!.configId, coexistence)
      if (!body) {
        if (mounted.current) setCancelled(true)
        return null
      }
      return api<WaAccountView>('/whatsapp/embedded-signup', {
        method: 'POST',
        body: body.coexistence ? { code: body.code, wabaId: body.wabaId, coexistence: true, ...(body.phoneNumberId ? { phoneNumberId: body.phoneNumberId } : {}) } : { code: body.code, wabaId: body.wabaId, phoneNumberId: body.phoneNumberId },
      })
    },
    onSuccess: (saved) => {
      if (saved) qc.setQueryData(KEY, saved)
    },
  })
  const v = q.data
  const acct = v?.account
  const sdkFailed = connect.error instanceof Error && connect.error.message === 'sdk'
  return (
    <Card className="st-card" d={60}>
      <CardHead title={t('settings.channels.whatsapp.title')} sub={t('settings.channels.whatsapp.sub')} />
      {q.error ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {acct ? (
        <ul className="st-list" aria-label={t('settings.channels.whatsapp.title')}>
          <li className="st-row" data-testid="channel-whatsapp">
            <span className="st-row-ic">
              <Icon name="chat" size={18} />
            </span>
            <div>
              <strong>{acct.displayNumber}</strong>
              <small>{t('settings.channels.connectedOn', { date: new Date(acct.connectedAt).toLocaleDateString() })}</small>
            </div>
            {acct.coexistence ? <Chip>{t('settings.channels.whatsapp.app.shared')}</Chip> : null}
            {acct.ownApp ? <Chip>{t('settings.channels.whatsapp.own.chip')}</Chip> : null}
            <Chip tone="green">{t('settings.channels.connected')}</Chip>
            <div className="st-actions">
              <button type="button" className="btn ghost sm" disabled={check.isPending} onClick={() => check.mutate()}>
                {t('settings.channels.whatsapp.check')}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => setRemoving(true)}>
                {t('settings.channels.disconnect')}
              </button>
            </div>
          </li>
          <li className="st-row slim" data-testid="wa-health">
            <div>
              <strong>{acct.dailyLimit === null ? t('settings.channels.whatsapp.noLimit') : t('settings.channels.whatsapp.limit', { count: acct.dailyLimit })}</strong>
              <small>{t('settings.channels.whatsapp.limitHint')}</small>
            </div>
            {acct.qualityRating ? (
              <Chip tone={acct.qualityRating === 'GREEN' ? 'green' : acct.qualityRating === 'YELLOW' ? 'amber' : acct.qualityRating === 'RED' ? 'red' : undefined}>
                {t('settings.channels.whatsapp.quality', { quality: acct.qualityRating })}
              </Chip>
            ) : null}
          </li>
          {acct.ownApp ? <OwnAppWebhookRow hook={acct.ownApp} /> : null}
          {acct.appSync ? <AppSyncRow sync={acct.appSync} onView={(v2) => qc.setQueryData(KEY, v2)} /> : null}
          <CostsRow />
          <CatalogRow />
          <BookingFlowRow />
          <AiRepliesRow />
        </ul>
      ) : null}
      {v && !acct && v.appDisconnected ? (
        <Alert tone="error">
          {v.appDisconnected.reason ? t('settings.channels.whatsapp.app.ended', { reason: v.appDisconnected.reason }) : t('settings.channels.whatsapp.app.endedNoReason')}
        </Alert>
      ) : null}
      {v && !v.available && !ownOpen ? <Alert>{t('settings.channels.whatsapp.notSetUp')}</Alert> : null}
      {v ? (
        <div className="form st-fields">
          {ownOpen ? (
            <OwnAppForm
              onDone={(saved) => {
                qc.setQueryData(KEY, saved)
                setOwnOpen(false)
                setOwnSaved(true)
              }}
              onCancel={() => setOwnOpen(false)}
            />
          ) : (
            <>
              {connect.isError ? <Alert tone="error">{sdkFailed ? t('settings.channels.whatsapp.sdkFailed') : errorText(connect.error)}</Alert> : null}
              {cancelled ? <Alert>{t('settings.channels.whatsapp.cancelled')}</Alert> : null}
              {(connect.isSuccess && connect.data) || ownSaved ? <Alert tone="success">{t('settings.channels.saved')}</Alert> : null}
              {v.available ? (
                <>
                  <small className="field-hint">{t('settings.channels.whatsapp.how')}</small>
                  <small className="field-hint">{t('settings.channels.whatsapp.app.how')}</small>
                </>
              ) : null}
              <small className="field-hint">{t('settings.channels.whatsapp.own.how')}</small>
              <div className="st-actions">
                {v.available ? (
                  <>
                    <button type="button" className="btn accent" disabled={connect.isPending} onClick={() => connect.mutate(false)}>
                      <Icon name="chat" size={16} /> {t(acct ? 'settings.channels.whatsapp.replace' : 'settings.channels.whatsapp.connect')}
                    </button>
                    <button type="button" className="btn ghost" disabled={connect.isPending} onClick={() => connect.mutate(true)} data-testid="wa-connect-app">
                      <Icon name="chat" size={16} /> {t('settings.channels.whatsapp.app.connect')}
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className={v.available ? 'btn ghost' : 'btn accent'}
                  disabled={connect.isPending}
                  data-testid="wa-connect-own"
                  onClick={() => {
                    setOwnSaved(false)
                    setOwnOpen(true)
                  }}
                >
                  <Icon name="key" size={16} /> {t('settings.channels.whatsapp.own.choose')}
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}
      {removing ? (
        <Confirm
          title={t('settings.channels.disconnectTitle', { name: t('settings.channels.whatsapp.title') })}
          body={t('settings.channels.whatsapp.disconnectBody')}
          action={t('settings.channels.disconnect')}
          run={() => api<WaAccountView>('/whatsapp/account', { method: 'DELETE' })}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </Card>
  )
}
