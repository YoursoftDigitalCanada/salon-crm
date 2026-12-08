// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// The booking flow (PLAN.md §D "Choose service(s) → staff (or 'any') → date → slot → details → confirm"): Pronto's
// `app/book/[slug]/booking-form.tsx` steps (service → specialist → date & time → contact → done), its "anyone" choice,
// its "this time was just booked" return to the times, and its done screen with Add to Google Calendar. Ours books
// several services at once, asks for a texted code when the salon wants one, and offers the waitlist when no time suits.
import { useEffect, useMemo, useState } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { depositCents, fromCents, googleCalendarUrl } from '@salon/domain'
import { api, API_URL, ApiError, type Booked, NetworkError, newKey, type Salon, type Slots } from '../lib/api'
import { addDays, clock, dayParts, formatLocale, longDate, money, time, todayIn } from '../lib/format'
import { embedded, tellParent } from '../lib/embed'
import { Captcha } from '../lib/captcha'
import { captchaOf } from '../lib/captcha-config'
import { type ContactValues, emptyContact } from '../lib/contact'
import { ContactFields } from './Contact'
import { Frame } from './Frame'
import { SalonInfo } from './SalonInfo'

type Step = 'services' | 'staff' | 'time' | 'details' | 'done' | 'waitlist' | 'waitlisted'
const DAYS_SHOWN = 14
const MAX_SERVICES = 5

/** What went wrong, in words for the client (the API's message is already plain). */
function problem(err: unknown, t: TFunction): string {
  if (err instanceof NetworkError) return t('errors.network')
  if (err instanceof ApiError) {
    if (err.status === 429) return t('errors.tooMany', { minutes: Math.max(1, Math.ceil((err.retryAfterS ?? 60) / 60)) })
    if (err.status >= 500) return t('errors.server')
    return err.message
  }
  return t('errors.server')
}

/**
 * Inside a salon's website the checkout opens in a new tab, which can't see this frame's storage: it goes through the
 * booking's manage page (?pay=1), which keeps the key in the new tab for the way back and then opens the checkout.
 */
const payInTab = (manageUrl: string) => {
  const u = new URL(manageUrl)
  u.searchParams.set('pay', '1')
  return u.toString()
}

export function BookPage({ slug }: { slug: string }) {
  const { t, i18n } = useTranslation()
  const lang = formatLocale(i18n.language)
  const [data, setData] = useState<Salon | null>(null)
  const [loadError, setLoadError] = useState<'missing' | 'failed' | null>(null)
  const [branchId, setBranchId] = useState<string>('')
  const [step, setStep] = useState<Step>('services')
  const [chosen, setChosen] = useState<string[]>([])
  const [staffId, setStaffId] = useState<string>('any')
  const [day, setDay] = useState<string>('')
  const [pick, setPick] = useState<Slots['slots'][number] | null>(null)
  const [taken, setTaken] = useState(false)
  const [contact, setContact] = useState<ContactValues>(emptyContact)
  const [errors, setErrors] = useState<Record<string, string[]>>({})
  const [message, setMessage] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [key, setKey] = useState(newKey)
  const [code, setCode] = useState('')
  const [codeSent, setCodeSent] = useState(false)
  const [captcha, setCaptcha] = useState<string | undefined>()
  const [captchaReset, setCaptchaReset] = useState(0)
  const [booked, setBooked] = useState<Booked | null>(null)
  const [wait, setWait] = useState({ days: 7, timePref: 'any' })

  useEffect(() => {
    let live = true
    api<Salon>(`/public/${encodeURIComponent(slug)}`)
      .then((d) => {
        if (!live) return
        setData(d)
        setBranchId(d.branches[0]?.id ?? '')
        document.title = t('meta.title', { salon: d.salon.name })
      })
      .catch((e: unknown) => live && setLoadError(e instanceof ApiError && e.status === 404 ? 'missing' : 'failed'))
    return () => {
      live = false
    }
  }, [slug, t])

  const branch = data?.branches.find((b) => b.id === branchId) ?? data?.branches[0]
  const tz = branch?.timezone ?? data?.salon.timezone ?? 'UTC'
  const services = useMemo(() => data?.services.filter((s) => s.staff.length > 0) ?? [], [data])
  const picked = useMemo(() => chosen.map((id) => services.find((s) => s.id === id)!).filter(Boolean), [chosen, services])
  /** Stylists at this branch who do everything chosen. */
  const able = (data?.staff ?? []).filter(
    (st) => (!st.branchId || st.branchId === branch?.id) && picked.length > 0 && picked.every((s) => s.staff.some((o) => o.id === st.id)),
  )
  const stylist = data?.staff.find((s) => s.id === staffId) ?? null
  const priceOf = (s: Salon['services'][number]) => {
    const own = stylist ? s.staff.find((o) => o.id === stylist.id) : null
    if (own) return { price: Number(own.price), from: s.priceType === 'from', minutes: own.durationMin }
    const prices = s.staff.map((o) => Number(o.price))
    const lo = Math.min(...prices)
    return { price: lo, from: s.priceType === 'from' || Math.max(...prices) > lo, minutes: s.durationMin }
  }
  const totals = picked.reduce(
    (n, s) => {
      const p = priceOf(s)
      return { price: n.price + p.price, from: n.from || p.from, minutes: n.minutes + p.minutes }
    },
    { price: 0, from: false, minutes: 0 },
  )
  // What the client pays online now (PLAN.md §0 "Booking deposits"); the server works out the real amount.
  const depositDue =
    data?.booking.deposits && picked.length
      ? depositCents(
          picked.map((s) => ({ price: priceOf(s).price, override: s.deposit })),
          { mode: data.booking.depositMode, value: data.booking.depositValue },
        )
      : 0

  const today = todayIn(tz)
  const lastDay = addDays(today, Math.max(0, (data?.booking.maxAdvanceDays ?? 60) - 1))
  const [firstShown, setFirstShown] = useState<string>('')
  const shownFrom = firstShown || today
  const days = useMemo(() => Array.from({ length: DAYS_SHOWN }, (_, i) => addDays(shownFrom, i)).filter((d) => d <= lastDay), [shownFrom, lastDay])
  const closedWeekdays = new Set(branch?.hours.filter((h) => h.isClosed).map((h) => h.weekday) ?? [])

  // The day's free times, fetched for what's chosen; a key per question, so an old answer never shows for a new one.
  const [reload, setReload] = useState(0)
  const [found, setFound] = useState<{ key: string; slots: Slots } | null>(null)
  const slotKey = `${chosen.join(',')}|${staffId}|${branch?.id ?? ''}|${day}|${reload}`
  useEffect(() => {
    if (step !== 'time' || !day || !chosen.length) return
    let live = true
    const q = new URLSearchParams({ serviceIds: chosen.join(','), date: day, staffId })
    if (branch) q.set('branchId', branch.id)
    api<Slots>(`/public/${encodeURIComponent(slug)}/availability?${q}`)
      .then((r) => live && setFound({ key: slotKey, slots: r }))
      .catch((e: unknown) => live && setMessage(problem(e, t)))
    return () => {
      live = false
    }
  }, [step, day, chosen, staffId, branch, slug, t, slotKey])
  const slots = found?.key === slotKey ? found.slots : null
  const slotsLoading = step === 'time' && Boolean(day) && !slots

  if (loadError)
    return (
      <Frame>
        <div className="bk-card bk-center" data-testid={loadError === 'missing' ? 'salon-missing' : 'salon-failed'}>
          <h1 className="bk-h1">{loadError === 'missing' ? t('salon.missingTitle') : t('errors.title')}</h1>
          <p className="muted">{loadError === 'missing' ? t('salon.missingBody') : t('errors.network')}</p>
        </div>
      </Frame>
    )
  if (!data || !branch)
    return (
      <Frame>
        <div className="bk-card bk-center bk-loading" aria-busy="true">
          {t('common.loading')}
        </div>
      </Frame>
    )

  const toggle = (id: string) => {
    setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : c.length >= MAX_SERVICES ? c : [...c, id]))
    setStaffId('any')
  }
  const goStaff = () => {
    setMessage(null)
    // Pronto skips the specialist step when there's no choice to make.
    if (able.length === 1) {
      setStaffId(able[0]!.id)
      goTime()
    } else setStep('staff')
  }
  const goTime = () => {
    setTaken(false)
    setDay((d) => d || today)
    setStep('time')
  }
  const back = (to: Step) => () => {
    setMessage(null)
    setErrors({})
    setStep(to)
  }
  const fieldsFrom = (e: unknown) => {
    if (e instanceof ApiError && e.status === 400 && Object.keys(e.fields).length) {
      setErrors(e.fields)
      setMessage(e.message)
      return true
    }
    return false
  }

  const sendCode = async () => {
    setErrors({})
    setMessage(null)
    try {
      await api(`/public/${encodeURIComponent(slug)}/otp`, { method: 'POST', body: { phone: contact.phone, captchaToken: captcha } })
      setCodeSent(true)
    } catch (e) {
      if (!fieldsFrom(e)) setMessage(problem(e, t))
    } finally {
      // A token is good once: sending the code spent it (the booking is then checked by the code, not a second token).
      setCaptchaReset((n) => n + 1)
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!pick || saving) return
    setSaving(true)
    setErrors({})
    setMessage(null)
    try {
      const r = await api<Booked>(`/public/${encodeURIComponent(slug)}/bookings`, {
        method: 'POST',
        idempotencyKey: key,
        body: {
          branchId: branch.id,
          serviceIds: chosen,
          staffId,
          startsAt: pick.startsAt,
          firstName: contact.firstName,
          lastName: contact.lastName || undefined,
          phone: contact.phone,
          email: contact.email,
          notes: contact.notes,
          optInMarketing: contact.optInMarketing,
          optInWhatsapp: contact.optInWhatsapp,
          otpCode: code || undefined,
          captchaToken: captcha,
          via: embedded ? 'widget' : undefined,
        },
      })
      setBooked(r)
      setStep('done')
      tellParent({ type: 'salon-booking:booked' })
      // Inside a salon's website the checkout opens in a new tab from the button below: providers refuse to run in a frame.
      if (r.deposit?.payUrl && !embedded) {
        // Off to the provider's checkout; it comes back to the manage page, which finds the key here.
        try {
          sessionStorage.setItem(`bk-manage:${r.ref}`, new URL(r.manageUrl).searchParams.get('token') ?? '')
        } catch {
          /* private mode: the emailed link still works */
        }
        window.location.assign(r.deposit.payUrl)
      }
    } catch (err) {
      setKey(newKey())
      setCaptchaReset((n) => n + 1)
      if (err instanceof ApiError && err.status === 409) {
        // Pronto: someone else took the time; back to the times, fresh.
        setTaken(true)
        setPick(null)
        setStep('time')
        setReload((n) => n + 1)
      } else if (!fieldsFrom(err)) setMessage(problem(err, t))
    } finally {
      setSaving(false)
    }
  }

  const joinWaitlist = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    setErrors({})
    setMessage(null)
    try {
      await api(`/public/${encodeURIComponent(slug)}/waitlist`, {
        method: 'POST',
        idempotencyKey: key,
        body: {
          branchId: branch.id,
          serviceId: chosen[0],
          staffId,
          dateFrom: day || today,
          dateTo: addDays(day || today, wait.days - 1),
          timePref: wait.timePref,
          firstName: contact.firstName,
          lastName: contact.lastName || undefined,
          phone: contact.phone,
          email: contact.email,
          notes: contact.notes,
          optInMarketing: contact.optInMarketing,
          otpCode: code || undefined,
          captchaToken: captcha,
        },
      })
      setStep('waitlisted')
      setCaptchaReset((n) => n + 1)
    } catch (err) {
      setKey(newKey())
      setCaptchaReset((n) => n + 1)
      if (!fieldsFrom(err)) setMessage(problem(err, t))
    } finally {
      setSaving(false)
    }
  }

  const reset = () => {
    setStep('services')
    setChosen([])
    setStaffId('any')
    setDay('')
    setPick(null)
    setBooked(null)
    setContact(emptyContact)
    setCode('')
    setCodeSent(false)
    setKey(newKey())
    setMessage(null)
    setErrors({})
  }

  const address = [branch.address, branch.city].filter(Boolean).join(', ')
  const summary = (
    <p className="bk-summary muted" data-testid="summary">
      {picked.map((s) => s.name).join(' + ')} · {t('services.minutes', { count: totals.minutes })}
      {stylist ? ` · ${stylist.name}` : ''}
      {pick ? ` · ${longDate(pick.startsAt, tz, lang)}, ${time(pick.startsAt, tz, lang)}` : ''}
    </p>
  )
  const otpNeeded = data.booking.requireOtp
  const codeStep = otpNeeded && (
    <div className="bk-otp">
      {!codeSent ? (
        <button type="button" className="btn outline block" onClick={() => void sendCode()} disabled={!contact.phone}>
          {t('details.sendCode')}
        </button>
      ) : (
        <label className="field">
          <span className="field-label">{t('details.code')}</span>
          <input
            className="input"
            name="otpCode"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            aria-invalid={Boolean(errors.otpCode)}
          />
          <span className="field-hint">
            {t('details.codeSent')}{' '}
            <button type="button" className="link-btn" onClick={() => void sendCode()}>
              {t('details.resend')}
            </button>
          </span>
          {errors.otpCode?.[0] && (
            <span className="bk-err" role="alert">
              {errors.otpCode[0]}
            </span>
          )}
        </label>
      )}
    </div>
  )
  const alert = message && (
    <div className="bk-alert" role="alert" data-testid="error">
      {message}
    </div>
  )

  return (
    <Frame>
      <header className="bk-head">
        {data.salon.logoUrl ? <img className="bk-logo" src={data.salon.logoUrl} alt="" /> : <div className="bk-logo bk-initial">{data.salon.name[0]}</div>}
        <div>
          <h1 className="bk-h1" data-testid="salon-name">
            {data.salon.name}
          </h1>
          {address && <p className="muted bk-addr">{address}</p>}
        </div>
      </header>

      {!data.salon.takesBookings && (
        <div className="bk-alert" data-testid="closed">
          {t('salon.notTaking')}
        </div>
      )}

      {step === 'services' && (
        <section className="bk-card" aria-labelledby="h-services">
          <span className="bk-badge">{t('steps.services')}</span>
          <h2 className="bk-h2" id="h-services">
            {t('services.heading')}
          </h2>
          {data.branches.length > 1 && (
            <label className="field bk-branch">
              <span className="field-label">{t('services.branch')}</span>
              <select
                className="input"
                value={branch.id}
                onChange={(e) => {
                  setBranchId(e.target.value)
                  setChosen([])
                }}
              >
                {data.branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {services.length === 0 ? (
            <p className="muted" data-testid="no-services">
              {t('services.empty')}
            </p>
          ) : (
            [...data.categories.map((c) => ({ id: c.id as string | null, name: c.name })), { id: null, name: data.categories.length ? t('services.other') : '' }].map((c) => {
              const list = services.filter((s) => (s.categoryId ?? null) === c.id || (c.id === null && s.categoryId && !data.categories.some((x) => x.id === s.categoryId)))
              if (!list.length) return null
              return (
                <div key={c.id ?? 'none'} className="bk-group">
                  {c.name && <h3 className="bk-h3">{c.name}</h3>}
                  {list.map((s) => {
                    const p = priceOf(s)
                    const on = chosen.includes(s.id)
                    const full = !on && chosen.length >= MAX_SERVICES
                    return (
                      <label key={s.id} className={`bk-option${on ? ' on' : ''}${full ? ' off' : ''}`} data-testid="service">
                        <input type="checkbox" checked={on} disabled={full} onChange={() => toggle(s.id)} />
                        <span className="bk-opt-main">
                          <span className="bk-opt-name">{s.name}</span>
                          {s.description && <span className="bk-opt-sub">{s.description}</span>}
                          <span className="bk-opt-sub">{t('services.minutes', { count: p.minutes })}</span>
                        </span>
                        <span className="bk-price">
                          {s.priceType === 'free' ? t('services.free') : `${p.from ? `${t('services.from')} ` : ''}${money(p.price, data.salon.currency, lang)}`}
                        </span>
                      </label>
                    )
                  })}
                </div>
              )
            })
          )}
          <div className="bk-bar">
            <span className="muted" data-testid="total">
              {picked.length ? `${t('services.chosen', { count: picked.length })} · ${totals.from ? `${t('services.from')} ` : ''}${money(totals.price, data.salon.currency, lang)}` : ''}
            </span>
            <button className="btn accent" disabled={!picked.length || !able.length || !data.salon.takesBookings} onClick={goStaff}>
              {t('common.continue')}
            </button>
          </div>
          {picked.length > 0 && !able.length && <p className="bk-err">{t('services.noOneDoesAll')}</p>}
        </section>
      )}

      {step === 'services' && <SalonInfo data={data} branch={branch} slug={slug} lang={lang} />}

      {step === 'staff' && (
        <section className="bk-card" aria-labelledby="h-staff">
          <button className="link-btn bk-back" onClick={back('services')}>
            ← {t('common.back')}
          </button>
          <span className="bk-badge">{t('steps.staff')}</span>
          <h2 className="bk-h2" id="h-staff">
            {t('staff.heading')}
          </h2>
          {summary}
          {data.booking.allowAnyStaff && (
            <button
              className="bk-option bk-any"
              data-testid="staff-any"
              onClick={() => {
                setStaffId('any')
                goTime()
              }}
            >
              <span className="bk-avatar bk-avatar-any">?</span>
              <span className="bk-opt-main">
                <span className="bk-opt-name">{t('staff.anyone')}</span>
                <span className="bk-opt-sub">{t('staff.anyoneSub')}</span>
              </span>
            </button>
          )}
          {able.map((s) => (
            <button
              key={s.id}
              className="bk-option"
              data-testid="staff"
              onClick={() => {
                setStaffId(s.id)
                goTime()
              }}
            >
              {s.avatarUrl ? (
                <img className="bk-avatar" src={s.avatarUrl} alt="" />
              ) : (
                <span className="bk-avatar" style={s.color ? { background: s.color } : undefined}>
                  {s.name[0]?.toUpperCase()}
                </span>
              )}
              <span className="bk-opt-main">
                <span className="bk-opt-name">{s.name}</span>
                {s.title && <span className="bk-opt-sub">{s.title}</span>}
              </span>
            </button>
          ))}
        </section>
      )}

      {step === 'time' && (
        <section className="bk-card" aria-labelledby="h-time">
          <button className="link-btn bk-back" onClick={back(able.length === 1 ? 'services' : 'staff')}>
            ← {t('common.back')}
          </button>
          <span className="bk-badge">{t('steps.time')}</span>
          <h2 className="bk-h2" id="h-time">
            {t('time.heading')}
          </h2>
          {summary}
          {taken && (
            <div className="bk-alert" role="alert" data-testid="taken">
              {t('time.taken')}
            </div>
          )}
          <div className="bk-days-nav">
            <button className="icon-btn" aria-label={t('time.earlier')} disabled={shownFrom <= today} onClick={() => setFirstShown(addDays(shownFrom, -DAYS_SHOWN) < today ? today : addDays(shownFrom, -DAYS_SHOWN))}>
              ‹
            </button>
            <div className="bk-days" role="listbox" aria-label={t('time.date')}>
              {days.map((d) => {
                const p = dayParts(d, lang)
                const closed = closedWeekdays.has(p.weekdayIndex)
                return (
                  <button
                    key={d}
                    role="option"
                    aria-selected={d === day}
                    className={`bk-day${d === day ? ' on' : ''}`}
                    disabled={closed}
                    data-testid="day"
                    data-day={d}
                    onClick={() => {
                      setTaken(false)
                      setDay(d)
                    }}
                  >
                    <span className="bk-day-w">{p.weekday}</span>
                    <span className="bk-day-n">{p.day}</span>
                    <span className="bk-day-m">{p.month}</span>
                  </button>
                )
              })}
            </div>
            <button className="icon-btn" aria-label={t('time.later')} disabled={addDays(shownFrom, DAYS_SHOWN) > lastDay} onClick={() => setFirstShown(addDays(shownFrom, DAYS_SHOWN))}>
              ›
            </button>
          </div>
          {slotsLoading && <p className="muted bk-loading">{t('time.loading')}</p>}
          {slots && !slotsLoading && (
            <>
              {slots.slots.length ? (
                <div className="bk-slots" data-testid="slots">
                  {slots.slots.map((s) => (
                    <button
                      key={s.startsAt}
                      className="bk-slot"
                      data-testid="slot"
                      onClick={() => {
                        setPick(s)
                        setMessage(null)
                        setStep('details')
                      }}
                    >
                      {clock(s.time, lang)}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="muted" data-testid="no-slots">
                  {t(`time.none.${slots.reason ?? 'full'}`)}
                </p>
              )}
              {data.booking.waitlistEnabled && picked.length === 1 && (
                <p className="bk-wait-hint">
                  {t('waitlist.hint')}{' '}
                  <button
                    className="link-btn"
                    data-testid="open-waitlist"
                    onClick={() => {
                      setMessage(null)
                      setStep('waitlist')
                    }}
                  >
                    {t('waitlist.open')}
                  </button>
                </p>
              )}
            </>
          )}
          {alert}
        </section>
      )}

      {step === 'details' && pick && (
        <form className="bk-card" onSubmit={(e) => void submit(e)} noValidate aria-labelledby="h-details">
          <button type="button" className="link-btn bk-back" onClick={back('time')}>
            ← {t('common.back')}
          </button>
          <span className="bk-badge">{t('steps.details')}</span>
          <h2 className="bk-h2" id="h-details">
            {t('details.heading')}
          </h2>
          {summary}
          <ContactFields value={contact} onChange={setContact} errors={errors} whatsappSalon={data.salon.name} />
          {codeStep}
          {depositDue > 0 && (
            <div className="bk-deposit" data-testid="deposit-due">
              <strong>
                {t('deposit.due')}: {money(fromCents(depositDue), data.salon.currency, lang)}
              </strong>
              <p className="muted bk-small">{t('deposit.dueHint')}</p>
            </div>
          )}
          {data.booking.termsText && <p className="bk-terms muted">{data.booking.termsText}</p>}
          <Captcha config={captchaOf(data.booking)} action={otpNeeded && !codeSent ? 'otp' : 'booking'} onToken={setCaptcha} resetKey={captchaReset} />
          {alert}
          <button className="btn accent lg block" type="submit" disabled={saving || (otpNeeded && code.length !== 6)} data-testid="confirm">
            {saving ? t('details.booking') : depositDue > 0 ? t('deposit.payAndBook') : t('details.confirm')}
          </button>
        </form>
      )}

      {step === 'done' && booked?.deposit?.payUrl && (
        <section className="bk-card bk-center" data-testid="deposit-redirect">
          <h2 className="bk-h2">{embedded ? t('deposit.payHeading') : t('deposit.redirecting')}</h2>
          <p className="muted">
            {t('deposit.heldUntil', { amount: money(booked.deposit.amount, booked.deposit.currency, lang), time: time(booked.deposit.dueAt ?? booked.startsAt, tz, lang) })}
          </p>
          <div className="bk-stack">
            <a className="btn accent block" href={embedded ? payInTab(booked.manageUrl) : booked.deposit.payUrl} data-testid="pay-deposit" {...(embedded ? { target: '_blank', rel: 'noopener' } : {})}>
              {t('deposit.pay')}
            </a>
            {embedded && <p className="bk-small muted">{t('deposit.newTab')}</p>}
          </div>
        </section>
      )}

      {step === 'done' && booked && !booked.deposit?.payUrl && (
        <section className="bk-card bk-center" data-testid="done">
          <svg width="56" height="56" viewBox="0 0 56 56" fill="none" className="bk-tick" aria-hidden="true">
            <circle cx="28" cy="28" r="27" stroke="var(--accent)" strokeWidth="2" fill="var(--accent-soft)" />
            <path d="M17 28L24 35L39 20" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <h2 className="bk-h2">{booked.status === 'pending' ? t('done.pendingHeading') : t('done.heading')}</h2>
          <p className="muted">
            {booked.items.map((i) => i.serviceName).join(' + ')} · {longDate(booked.startsAt, tz, lang)}, {time(booked.startsAt, tz, lang)}
            {` · ${[...new Set(booked.items.map((i) => i.staffName))].join(', ')}`}
          </p>
          <p className="muted">
            {t('done.ref')} <strong data-testid="ref">{booked.ref}</strong> · {money(booked.total, booked.currency, lang)}
          </p>
          <p className="muted">{booked.status === 'pending' ? t('done.pendingBody') : t('done.body')}</p>
          <div className="bk-stack">
            <a className="btn accent block" href={new URL(booked.manageUrl).pathname + new URL(booked.manageUrl).search} data-testid="manage-link">
              {t('done.manage')}
            </a>
            <a
              className="btn outline block"
              target="_blank"
              rel="noopener noreferrer"
              href={googleCalendarUrl({
                businessName: data.salon.name,
                serviceName: booked.items.map((i) => i.serviceName).join(' + '),
                staffName: [...new Set(booked.items.map((i) => i.staffName))].join(', '),
                startsAt: Date.parse(booked.startsAt),
                endsAt: Date.parse(booked.endsAt),
                timezone: tz,
                address: address || null,
                reference: booked.ref,
              })}
              data-testid="google"
            >
              {t('done.google')}
            </a>
            <a
              className="btn outline block"
              href={`${API_URL}/public/${encodeURIComponent(slug)}/ics/${booked.ref}?token=${encodeURIComponent(new URL(booked.manageUrl).searchParams.get('token') ?? '')}`}
              data-testid="ics"
            >
              {t('done.ics')}
            </a>
            <button className="btn ghost block" onClick={reset}>
              {t('done.another')}
            </button>
          </div>
        </section>
      )}

      {step === 'waitlist' && (
        <form className="bk-card" onSubmit={(e) => void joinWaitlist(e)} noValidate aria-labelledby="h-wait">
          <button type="button" className="link-btn bk-back" onClick={back('time')}>
            ← {t('common.back')}
          </button>
          <span className="bk-badge">{t('steps.waitlist')}</span>
          <h2 className="bk-h2" id="h-wait">
            {t('waitlist.heading')}
          </h2>
          <p className="muted">{t('waitlist.body', { service: picked[0]?.name ?? '' })}</p>
          <div className="bk-row">
            <label className="field">
              <span className="field-label">{t('waitlist.days')}</span>
              <select className="input" name="days" value={wait.days} onChange={(e) => setWait({ ...wait, days: Number(e.target.value) })}>
                {[3, 7, 14, 30].map((n) => (
                  <option key={n} value={n}>
                    {t('waitlist.daysFrom', { count: n, date: longDate(`${day || today}T12:00:00Z`, 'UTC', lang) })}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">{t('waitlist.when')}</span>
              <select className="input" name="timePref" value={wait.timePref} onChange={(e) => setWait({ ...wait, timePref: e.target.value })}>
                {['any', 'morning', 'afternoon', 'evening'].map((p) => (
                  <option key={p} value={p}>
                    {t(`waitlist.pref.${p}`)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <ContactFields value={contact} onChange={setContact} errors={errors} />
          {codeStep}
          <Captcha config={captchaOf(data.booking)} action={otpNeeded && !codeSent ? 'otp' : 'booking'} onToken={setCaptcha} resetKey={captchaReset} />
          {alert}
          <button className="btn accent lg block" type="submit" disabled={saving || (otpNeeded && code.length !== 6)} data-testid="join-waitlist">
            {t('waitlist.join')}
          </button>
        </form>
      )}

      {step === 'waitlisted' && (
        <section className="bk-card bk-center" data-testid="waitlisted">
          <h2 className="bk-h2">{t('waitlist.doneHeading')}</h2>
          <p className="muted">{t('waitlist.doneBody')}</p>
          <button className="btn outline" onClick={reset}>
            {t('done.another')}
          </button>
        </section>
      )}
    </Frame>
  )
}
