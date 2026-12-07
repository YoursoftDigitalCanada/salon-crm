// The client's own booking, from the link in their confirmation (PLAN.md §D "Self-service manage link: reschedule /
// cancel within the policy window"). Pronto has no such page: the layout follows the booking flow's cards.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams, useSearchParams } from 'react-router'
import { googleCalendarUrl } from '@salon/domain'
import { api, API_URL, ApiError, type Deposit, type Managed, NetworkError, type Slots } from '../lib/api'
import { addDays, clock, dayParts, formatLocale, longDate, money, time, todayIn } from '../lib/format'
import { Frame } from './Frame'

const DAYS_SHOWN = 14

export function ManagePage() {
  const { t, i18n } = useTranslation()
  const lang = formatLocale(i18n.language)
  const { ref = '' } = useParams()
  const [params] = useSearchParams()
  // Back from the deposit checkout, the link has no key: the booking page left it in this tab's storage.
  const token = params.get('token') ?? storedKey(ref)
  const backFromPay = params.get('paid')
  const [b, setB] = useState<Managed | null>(null)
  const [state, setState] = useState<'loading' | 'missing' | 'failed' | 'ready'>(token ? 'loading' : 'missing')
  const [mode, setMode] = useState<'view' | 'cancel' | 'move'>('view')
  const [reason, setReason] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [day, setDay] = useState('')
  const [firstShown, setFirstShown] = useState('')
  const [found, setFound] = useState<{ key: string; slots: Slots } | null>(null)
  const [done, setDone] = useState<'cancelled' | 'moved' | null>(null)
  const [reload, setReload] = useState(0)

  const path = `/public/bookings/${encodeURIComponent(ref)}?token=${encodeURIComponent(token)}`
  const say = useCallback(
    (e: unknown) => {
      if (e instanceof NetworkError) return setMessage(t('errors.network'))
      if (e instanceof ApiError && e.status === 429) return setMessage(t('errors.tooMany', { minutes: Math.max(1, Math.ceil((e.retryAfterS ?? 60) / 60)) }))
      if (e instanceof ApiError && e.status < 500) return setMessage(e.message)
      setMessage(t('errors.server'))
    },
    [t, setMessage],
  )

  // Back from paying, the provider's webhook may still be on its way: look again for a little while.
  const [polls, setPolls] = useState(0)
  useEffect(() => {
    if (backFromPay !== '1' || b?.deposit?.status !== 'pending' || polls >= 15) return
    const id = setTimeout(() => {
      api<Managed>(path)
        .then((r) => setB(r))
        .catch(() => undefined)
        .finally(() => setPolls((n) => n + 1))
    }, 2000)
    return () => clearTimeout(id)
  }, [backFromPay, b, polls, path])

  useEffect(() => {
    if (!token) return
    let live = true
    api<Managed>(path)
      .then((r) => {
        if (!live) return
        // Opened from the widget on the salon's website to pay (?pay=1): keep the key in this tab for the way back, then
        // straight on to the provider's checkout (the address the server gave, never one from the link).
        if (params.get('pay') === '1' && r.deposit?.status === 'pending' && r.deposit.payUrl) {
          try {
            sessionStorage.setItem(`bk-manage:${r.ref}`, token)
          } catch {
            /* private mode: the emailed link still works */
          }
          window.location.replace(r.deposit.payUrl)
          return
        }
        setB(r)
        setState('ready')
        document.title = t('manage.metaTitle', { salon: r.salon.name })
      })
      .catch((e: unknown) => live && setState(e instanceof ApiError && (e.status === 404 || e.status === 400) ? 'missing' : 'failed'))
    return () => {
      live = false
    }
  }, [path, token, t, params])

  const tz = b?.branch.timezone ?? 'UTC'
  const today = todayIn(tz)
  const shownFrom = firstShown || today
  const slots = found && b && found.key === `${day}|${reload}|${b.startsAt}` ? found.slots : null
  const days = useMemo(() => Array.from({ length: DAYS_SHOWN }, (_, i) => addDays(shownFrom, i)), [shownFrom])

  useEffect(() => {
    if (mode !== 'move' || !day || !b) return
    let live = true
    const key = `${day}|${reload}|${b.startsAt}`
    const q = new URLSearchParams({ serviceIds: [...new Set(b.items.map((i) => i.serviceId))].join(','), date: day, staffId: b.staffId ?? 'any', branchId: b.branch.id })
    api<Slots>(`/public/${encodeURIComponent(b.salon.slug)}/availability?${q}`)
      .then((r) => live && setFound({ key, slots: r }))
      .catch((e: unknown) => live && say(e))
    return () => {
      live = false
    }
  }, [mode, day, b, say, reload])

  if (state === 'loading')
    return (
      <Frame>
        <div className="bk-card bk-center bk-loading" aria-busy="true">
          {t('common.loading')}
        </div>
      </Frame>
    )
  if (state !== 'ready' || !b)
    return (
      <Frame>
        <div className="bk-card bk-center" data-testid={state === 'missing' ? 'manage-missing' : 'manage-failed'}>
          <h1 className="bk-h1">{state === 'missing' ? t('manage.missingTitle') : t('errors.title')}</h1>
          <p className="muted">{state === 'missing' ? t('manage.missingBody') : t('errors.network')}</p>
        </div>
      </Frame>
    )

  const change = async (body: Record<string, unknown>, after: 'cancelled' | 'moved') => {
    setSaving(true)
    setMessage(null)
    try {
      const r = await api<Managed>(path, { method: 'PATCH', body })
      setB(r)
      setMode('view')
      setDone(after)
    } catch (e) {
      say(e)
      // Someone took that time meanwhile: show the day's times afresh.
      if (e instanceof ApiError && e.code === 'SLOT_TAKEN') setReload((n) => n + 1)
    } finally {
      setSaving(false)
    }
  }

  const services = b.items.map((i) => i.serviceName).join(' + ')
  const staff = [...new Set(b.items.map((i) => i.staffName))].join(', ')
  const token64 = encodeURIComponent(token)
  const live = b.status === 'pending' || b.status === 'confirmed'
  return (
    <Frame>
      <header className="bk-head">
        <div>
          <h1 className="bk-h1" data-testid="manage-salon">
            {b.salon.name}
          </h1>
          <p className="muted bk-addr">{[b.branch.name, b.branch.address].filter(Boolean).join(' · ')}</p>
        </div>
      </header>

      {done && (
        <div className="bk-note" role="status" data-testid="manage-done">
          {done === 'cancelled' ? t('manage.cancelledNote') : t('manage.movedNote')}
        </div>
      )}

      <section className="bk-card" data-testid="manage-card">
        <span className={`bk-status s-${b.status}`} data-testid="manage-status">
          {b.deposit?.status === 'pending' && b.status === 'pending' ? t('manage.status.awaitingDeposit') : t(`manage.status.${b.status}`, { defaultValue: b.status })}
        </span>
        <h2 className="bk-h2">{b.firstName ? t('manage.hello', { name: b.firstName }) : t('manage.heading')}</h2>
        <dl className="bk-dl">
          <dt>{t('manage.what')}</dt>
          <dd data-testid="manage-what">{services}</dd>
          <dt>{t('manage.when')}</dt>
          <dd data-testid="manage-when">
            {longDate(b.startsAt, tz, lang)}, {time(b.startsAt, tz, lang)}–{time(b.endsAt, tz, lang)}
          </dd>
          <dt>{t('manage.who')}</dt>
          <dd>{staff}</dd>
          <dt>{t('manage.price')}</dt>
          <dd>{money(b.total, b.salon.currency, lang)}</dd>
          <dt>{t('done.ref')}</dt>
          <dd>
            <strong>{b.ref}</strong>
          </dd>
          {b.branch.phone && (
            <>
              <dt>{t('manage.phone')}</dt>
              <dd>
                <a href={`tel:${b.branch.phone}`}>{b.branch.phone}</a>
              </dd>
            </>
          )}
        </dl>

        {b.deposit && <DepositNote d={b.deposit} back={backFromPay} tz={tz} lang={lang} />}

        {message && (
          <div className="bk-alert" role="alert" data-testid="error">
            {message}
          </div>
        )}

        {mode === 'view' && live && (
          <div className="bk-stack">
            {b.canReschedule ? (
              <button
                className="btn accent block"
                data-testid="move"
                onClick={() => {
                  setMessage(null)
                  setDone(null)
                  setMode('move')
                  setDay(today)
                }}
              >
                {t('manage.move')}
              </button>
            ) : null}
            {b.canCancel ? (
              <button
                className="btn outline block"
                data-testid="cancel"
                onClick={() => {
                  setMessage(null)
                  setDone(null)
                  setMode('cancel')
                }}
              >
                {t('manage.cancel')}
              </button>
            ) : null}
            {(!b.canCancel || !b.canReschedule) && (
              <p className="muted bk-small" data-testid="too-late">
                {!b.canCancel && !b.canReschedule ? t('manage.tooLateBoth') : !b.canReschedule ? t('manage.tooLateMove') : t('manage.tooLateCancel')}
              </p>
            )}
            {b.canCancel && <p className="muted bk-small">{t('manage.until', { when: `${longDate(b.cancelBefore, tz, lang)}, ${time(b.cancelBefore, tz, lang)}` })}</p>}
            <a
              className="btn ghost block"
              target="_blank"
              rel="noopener noreferrer"
              href={googleCalendarUrl({
                businessName: b.salon.name,
                serviceName: services,
                staffName: staff,
                startsAt: Date.parse(b.startsAt),
                endsAt: Date.parse(b.endsAt),
                timezone: tz,
                address: b.branch.address,
                reference: b.ref,
              })}
            >
              {t('done.google')}
            </a>
            <a className="btn ghost block" href={`${API_URL}/public/${encodeURIComponent(b.salon.slug)}/ics/${b.ref}?token=${token64}`} data-testid="manage-ics">
              {t('done.ics')}
            </a>
          </div>
        )}
        {mode === 'view' && !live && (
          <div className="bk-stack">
            {b.status === 'completed' && (
              <a className="btn accent block" href={`/review/${encodeURIComponent(b.salon.slug)}/${b.ref}?token=${token64}`} data-testid="rate-visit">
                {t('manage.rate')}
              </a>
            )}
            <a className={`btn ${b.status === 'completed' ? 'outline' : 'accent'} block`} href={`/b/${b.salon.slug}`} data-testid="book-again">
              {t('manage.bookAgain')}
            </a>
          </div>
        )}

        {mode === 'cancel' && (
          <form
            className="bk-stack"
            onSubmit={(e) => {
              e.preventDefault()
              void change({ action: 'cancel', reason }, 'cancelled')
            }}
          >
            <p>{t('manage.cancelSure')}</p>
            <label className="field">
              <span className="field-label">
                {t('manage.reason')}
                <span className="muted"> · {t('common.optional')}</span>
              </span>
              <textarea className="input bk-textarea" rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} name="reason" />
            </label>
            <button className="btn danger block" type="submit" disabled={saving} data-testid="cancel-confirm">
              {t('manage.cancelConfirm')}
            </button>
            <button className="btn ghost block" type="button" onClick={() => setMode('view')}>
              {t('manage.keep')}
            </button>
          </form>
        )}

        {mode === 'move' && (
          <div className="bk-stack">
            <p className="muted">{t('manage.pickNew')}</p>
            <div className="bk-days-nav">
              <button className="icon-btn" aria-label={t('time.earlier')} disabled={shownFrom <= today} onClick={() => setFirstShown(addDays(shownFrom, -DAYS_SHOWN) < today ? today : addDays(shownFrom, -DAYS_SHOWN))}>
                ‹
              </button>
              <div className="bk-days" role="listbox" aria-label={t('time.date')}>
                {days.map((d) => {
                  const p = dayParts(d, lang)
                  return (
                    <button key={d} role="option" aria-selected={d === day} className={`bk-day${d === day ? ' on' : ''}`} data-testid="day" data-day={d} onClick={() => setDay(d)}>
                      <span className="bk-day-w">{p.weekday}</span>
                      <span className="bk-day-n">{p.day}</span>
                      <span className="bk-day-m">{p.month}</span>
                    </button>
                  )
                })}
              </div>
              <button className="icon-btn" aria-label={t('time.later')} onClick={() => setFirstShown(addDays(shownFrom, DAYS_SHOWN))}>
                ›
              </button>
            </div>
            {!slots ? (
              <p className="muted bk-loading">{t('time.loading')}</p>
            ) : slots.slots.length ? (
              <div className="bk-slots" data-testid="slots">
                {slots.slots.map((s) => (
                  <button key={s.startsAt} className="bk-slot" data-testid="slot" disabled={saving} onClick={() => void change({ action: 'reschedule', startsAt: s.startsAt }, 'moved')}>
                    {clock(s.time, lang)}
                  </button>
                ))}
              </div>
            ) : (
              <p className="muted" data-testid="no-slots">
                {t(`time.none.${slots.reason ?? 'full'}`)}
              </p>
            )}
            <button className="btn ghost block" onClick={() => setMode('view')}>
              {t('manage.keep')}
            </button>
          </div>
        )}
      </section>
    </Frame>
  )
}

function storedKey(ref: string): string {
  try {
    return sessionStorage.getItem(`bk-manage:${ref.toUpperCase()}`) ?? sessionStorage.getItem(`bk-manage:${ref}`) ?? ''
  } catch {
    return ''
  }
}

/** Where the booking's deposit stands: due (with the pay button), being confirmed, paid, released, refunded. */
function DepositNote({ d, back, tz, lang }: { d: Deposit; back: string | null; tz: string; lang: string }) {
  const { t } = useTranslation()
  const amount = money(d.amount, d.currency, lang)
  if (d.status === 'pending')
    return (
      <div className="bk-deposit" data-testid="deposit" data-status={back === '1' ? 'confirming' : 'pending'}>
        {back === '1' ? (
          <p role="status">{t('deposit.confirming')}</p>
        ) : (
          <>
            <p>{back === '0' ? t('deposit.notPaid', { time: time(d.dueAt ?? '', tz, lang) }) : t('deposit.heldUntil', { amount, time: time(d.dueAt ?? '', tz, lang) })}</p>
            {d.payUrl && (
              <a className="btn accent block" href={d.payUrl} data-testid="pay-deposit">
                {t('deposit.pay')}
              </a>
            )}
          </>
        )}
      </div>
    )
  const text =
    d.status === 'paid'
      ? t('deposit.paid', { amount })
      : d.status === 'refunded'
        ? t('deposit.refunded', { amount })
        : d.status === 'refund_failed'
          ? t('deposit.refundFailed', { amount })
          : t('deposit.expired')
  return (
    <p className="bk-deposit muted" data-testid="deposit" data-status={d.status}>
      {text}
    </p>
  )
}
