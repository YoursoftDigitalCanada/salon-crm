import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { WaAccountView, WaAiView, WaFlowView, WaSignupInput } from '@salon/shared'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Toggle } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from './common'

const KEY = ['settings', 'whatsapp'] as const
const FLOW_KEY = ['settings', 'whatsapp', 'booking-flow'] as const
const AI_KEY = ['settings', 'whatsapp', 'ai'] as const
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
function AiRepliesRow() {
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
 * which arrive separately; null when the salon closes it before the end.
 */
function metaSignup(fb: FB, configId: string): Promise<WaSignupInput | null> {
  return new Promise((resolve) => {
    let code: string | null | undefined
    let ids: { wabaId: string; phoneNumberId: string } | null | undefined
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
        ids = data.event?.startsWith('FINISH') && data.data?.waba_id && data.data.phone_number_id ? { wabaId: data.data.waba_id, phoneNumberId: data.data.phone_number_id } : null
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
      { config_id: configId, response_type: 'code', override_default_response_type: true, extras: { setup: {} } },
    )
  })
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
  // The number's quality and Meta's messaging limit, read again now (review log #70).
  const check = useMutation({ mutationFn: () => api<WaAccountView>('/whatsapp/account/check', { method: 'POST' }), onSuccess: (v) => qc.setQueryData(KEY, v) })
  const mounted = useRef(true)
  useEffect(() => () => void (mounted.current = false), [])
  const connect = useMutation({
    mutationFn: async () => {
      setCancelled(false)
      const v = q.data!
      let body: WaSignupInput | null
      if (v.fake) body = await api<WaSignupInput>('/dev/whatsapp/signup', { method: 'POST', body: {} })
      else body = await metaSignup(await loadSdk(v.signup!.appId, v.signup!.graphVersion), v.signup!.configId)
      if (!body) {
        if (mounted.current) setCancelled(true)
        return null
      }
      return api<WaAccountView>('/whatsapp/embedded-signup', { method: 'POST', body: { code: body.code, wabaId: body.wabaId, phoneNumberId: body.phoneNumberId } })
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
          <CostsRow />
          <BookingFlowRow />
          <AiRepliesRow />
        </ul>
      ) : null}
      {v && !v.available ? <Alert>{t('settings.channels.whatsapp.notSetUp')}</Alert> : null}
      {v?.available ? (
        <div className="form st-fields">
          {connect.isError ? <Alert tone="error">{sdkFailed ? t('settings.channels.whatsapp.sdkFailed') : errorText(connect.error)}</Alert> : null}
          {cancelled ? <Alert>{t('settings.channels.whatsapp.cancelled')}</Alert> : null}
          {connect.isSuccess && connect.data ? <Alert tone="success">{t('settings.channels.saved')}</Alert> : null}
          <small className="field-hint">{t('settings.channels.whatsapp.how')}</small>
          <div className="st-actions">
            <button type="button" className="btn accent" disabled={connect.isPending} onClick={() => connect.mutate()}>
              <Icon name="chat" size={16} /> {t(acct ? 'settings.channels.whatsapp.replace' : 'settings.channels.whatsapp.connect')}
            </button>
          </div>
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
