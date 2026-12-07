// Rate a visit, from the review link mailed after it or the manage link (PLAN.md §D "Post-visit review request + rating
// collection", §11). Pronto has no reviews: the layout follows the booking flow's cards.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams, useSearchParams } from 'react-router'
import { api, ApiError, NetworkError } from '../lib/api'
import { formatLocale, longDate } from '../lib/format'
import { Frame } from './Frame'

export interface ReviewVisit {
  salon: { name: string; slug: string; logoUrl: string | null }
  ref: string
  firstName: string | null
  visitAt: string
  timezone: string
  services: string[]
  staff: string[]
  state: 'open' | 'reviewed' | 'not_yet' | 'too_late'
  rating: number | null
}
interface Sent {
  thanks: true
  googleReviewUrl: string | null
}

const COMMENT_MAX = 2000
const STARS = [1, 2, 3, 4, 5] as const

export function ReviewPage() {
  const { t, i18n } = useTranslation()
  const lang = formatLocale(i18n.language)
  const { slug = '', ref = '' } = useParams()
  const [params] = useSearchParams()
  const token = params.get('token') ?? ''
  const [v, setV] = useState<ReviewVisit | null>(null)
  const [state, setState] = useState<'loading' | 'missing' | 'failed' | 'ready'>(token ? 'loading' : 'missing')
  const [rating, setRating] = useState(0)
  const [comment, setComment] = useState('')
  const [publish, setPublish] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [sent, setSent] = useState<(Sent & { rating: number }) | null>(null)

  useEffect(() => {
    if (!token) return
    let live = true
    api<ReviewVisit>(`/public/${encodeURIComponent(slug)}/review/${encodeURIComponent(ref)}?token=${encodeURIComponent(token)}`)
      .then((r) => {
        if (!live) return
        setV(r)
        setState('ready')
        document.title = t('review.metaTitle', { salon: r.salon.name })
      })
      .catch((e: unknown) => live && setState(e instanceof ApiError && (e.status === 404 || e.status === 400) ? 'missing' : 'failed'))
    return () => {
      live = false
    }
  }, [slug, ref, token, t])

  if (state === 'loading')
    return (
      <Frame>
        <div className="bk-card bk-center bk-loading" aria-busy="true">
          {t('common.loading')}
        </div>
      </Frame>
    )
  if (state !== 'ready' || !v)
    return (
      <Frame>
        <div className="bk-card bk-center" data-testid={state === 'missing' ? 'review-missing' : 'review-failed'}>
          <h1 className="bk-h1">{state === 'missing' ? t('review.missingTitle') : t('errors.title')}</h1>
          <p className="muted">{state === 'missing' ? t('review.missingBody') : t('errors.network')}</p>
        </div>
      </Frame>
    )

  const send = async () => {
    if (!rating) return setMessage(t('review.pick'))
    setSaving(true)
    setMessage(null)
    try {
      const r = await api<Sent>(`/public/${encodeURIComponent(v.salon.slug)}/reviews`, {
        method: 'POST',
        body: { ref: v.ref, token, rating, comment: comment.trim() || undefined, publish },
      })
      setSent({ ...r, rating })
    } catch (e) {
      if (e instanceof ApiError && e.code === 'ALREADY_REVIEWED') setV({ ...v, state: 'reviewed', rating: null })
      else if (e instanceof NetworkError) setMessage(t('errors.network'))
      else if (e instanceof ApiError && e.status === 429) setMessage(t('errors.tooMany', { minutes: Math.max(1, Math.ceil((e.retryAfterS ?? 60) / 60)) }))
      else if (e instanceof ApiError && e.status < 500) setMessage(e.message)
      else setMessage(t('errors.server'))
    } finally {
      setSaving(false)
    }
  }

  const head = (
    <header className="bk-head">
      {v.salon.logoUrl ? <img className="bk-logo" src={v.salon.logoUrl} alt="" /> : <div className="bk-logo bk-initial">{v.salon.name[0]}</div>}
      <div>
        <h1 className="bk-h1" data-testid="review-salon">
          {v.salon.name}
        </h1>
        <p className="muted bk-addr" data-testid="review-visit">
          {t('review.visit', { services: v.services.join(', '), staff: v.staff.join(', '), date: longDate(v.visitAt, v.timezone, lang) })}
        </p>
      </div>
    </header>
  )
  const again = (
    <a className="btn ghost block" href={`/b/${v.salon.slug}`} data-testid="book-again">
      {t('manage.bookAgain')}
    </a>
  )

  if (sent)
    return (
      <Frame>
        {head}
        <section className="bk-card bk-center bk-stack" data-testid="review-thanks">
          <h2 className="bk-h1">{t('review.thanksHeading')}</h2>
          <p className="muted">{sent.rating <= 2 ? t('review.sorryBody', { salon: v.salon.name }) : t('review.thanksBody', { salon: v.salon.name })}</p>
          {sent.googleReviewUrl && (
            <>
              <p>{t('review.googleBody')}</p>
              <a className="btn accent block" href={sent.googleReviewUrl} target="_blank" rel="noopener noreferrer" data-testid="review-google">
                {t('review.google')}
              </a>
            </>
          )}
          {again}
        </section>
      </Frame>
    )

  if (v.state !== 'open') {
    const k = v.state === 'reviewed' ? 'reviewed' : v.state === 'not_yet' ? 'notYet' : 'tooLate'
    return (
      <Frame>
        {head}
        <section className="bk-card bk-center bk-stack" data-testid={`review-${v.state}`}>
          <h2 className="bk-h1">{t(`review.${k}Title`)}</h2>
          {v.state === 'reviewed' && v.rating ? <Stars value={v.rating} label={t('review.rate', { count: v.rating })} /> : null}
          <p className="muted">{t(`review.${k}Body`)}</p>
          {again}
        </section>
      </Frame>
    )
  }

  return (
    <Frame>
      {head}
      <form
        className="bk-card bk-stack"
        data-testid="review-form"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        <h2 className="bk-h2">{v.firstName ? t('review.hello', { name: v.firstName }) : t('review.heading')}</h2>
        <fieldset className="bk-stars" aria-label={t('review.stars')}>
          <legend className="sr-only">{t('review.stars')}</legend>
          {STARS.map((n) => (
            <label key={n} className={`bk-star${n <= rating ? ' on' : ''}`} title={t(`review.label.${n}`)}>
              <input type="radio" name="rating" value={n} checked={rating === n} onChange={() => setRating(n)} className="sr-only" data-testid={`star-${n}`} />
              <span aria-hidden="true">★</span>
              <span className="sr-only">{t('review.rate', { count: n })}</span>
            </label>
          ))}
        </fieldset>
        <p className="muted bk-small bk-center" data-testid="review-label" aria-live="polite">
          {rating ? t(`review.label.${rating}`) : ' '}
        </p>
        <label className="field">
          <span className="field-label">
            {t('review.comment')}
            <span className="muted"> · {t('common.optional')}</span>
          </span>
          <textarea className="input bk-textarea" rows={4} maxLength={COMMENT_MAX} value={comment} onChange={(e) => setComment(e.target.value)} name="comment" />
        </label>
        <label className="bk-check">
          <input type="checkbox" checked={publish} onChange={(e) => setPublish(e.target.checked)} name="publish" />
          <span>{t('review.publish')}</span>
        </label>
        {message && (
          <div className="bk-alert" role="alert" data-testid="error">
            {message}
          </div>
        )}
        <button className="btn accent block" type="submit" disabled={saving} data-testid="review-send">
          {saving ? t('review.sending') : t('review.send')}
        </button>
      </form>
    </Frame>
  )
}

/** A rating as five stars, for reading. */
export function Stars({ value, label }: { value: number; label: string }) {
  return (
    <span className="bk-stars-read" role="img" aria-label={label}>
      {STARS.map((n) => (
        <span key={n} className={n <= Math.round(value) ? 'on' : ''} aria-hidden="true">
          ★
        </span>
      ))}
    </span>
  )
}
