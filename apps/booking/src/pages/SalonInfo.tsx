// The salon's mini-site under the service list (PLAN.md §B "Salon mini-site: services + prices, staff, hours,
// address/map, reviews"). Pronto's booking page is its salon page too; these sections add what it leaves out.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { weekdayOf } from '@salon/domain'
import { api, type PublicReviews, type Salon } from '../lib/api'
import { clock, todayIn } from '../lib/format'
import { mapUrl } from '../lib/maps'
import { Stars } from './Review'

type Branch = Salon['branches'][number]
const WEEK = [1, 2, 3, 4, 5, 6, 0] // Monday first; 0 is Sunday, as stored

/** A weekday's name in the visitor's language (2024-01-07 was a Sunday). */
const dayName = (weekday: number, locale: string) =>
  new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 7 + weekday, 12)))

export function SalonInfo({ data, branch, slug, lang }: { data: Salon; branch: Branch; slug: string; lang: string }) {
  const { t } = useTranslation()
  const team = data.staff.filter((s) => !s.branchId || s.branchId === branch.id)
  const today = weekdayOf(todayIn(branch.timezone))
  const address = [branch.address, branch.city].filter(Boolean).join(', ')
  return (
    <>
      <Reviews slug={slug} lang={lang} />
      {team.length > 0 && (
        <section className="bk-card" aria-labelledby="h-team" data-testid="about-team">
          <h2 className="bk-h2" id="h-team">
            {t('about.team')}
          </h2>
          <ul className="bk-team">
            {team.map((s) => (
              <li key={s.id}>
                {s.avatarUrl ? (
                  <img className="bk-avatar" src={s.avatarUrl} alt="" />
                ) : (
                  <span className="bk-avatar" style={s.color ? { background: s.color } : undefined} aria-hidden="true">
                    {s.name[0]}
                  </span>
                )}
                <span className="bk-opt-main">
                  <span className="bk-opt-name">{s.name}</span>
                  {s.title && <span className="bk-opt-sub">{s.title}</span>}
                  {s.bio && <span className="bk-opt-sub">{s.bio}</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="bk-card" aria-labelledby="h-hours" data-testid="about-hours">
        <h2 className="bk-h2" id="h-hours">
          {t('about.hours')}
        </h2>
        <dl className="bk-hours">
          {WEEK.map((wd) => {
            const h = branch.hours.find((x) => x.weekday === wd)
            const open = h && !h.isClosed && h.openTime && h.closeTime
            return (
              <div key={wd} className={wd === today ? 'today' : undefined} data-testid={`hours-${wd}`}>
                <dt>{dayName(wd, lang)}</dt>
                <dd>{open ? `${clock(h.openTime!, lang)}–${clock(h.closeTime!, lang)}` : t('about.closed')}</dd>
              </div>
            )
          })}
        </dl>
      </section>
      {(address || branch.phone) && (
        <section className="bk-card" aria-labelledby="h-where" data-testid="about-where">
          <h2 className="bk-h2" id="h-where">
            {t('about.where')}
          </h2>
          {address && <p>{address}</p>}
          <div className="bk-stack">
            {address && (
              <a className="btn outline block" href={mapUrl(branch, data.salon.name)} target="_blank" rel="noopener noreferrer" data-testid="map">
                {t('about.map')}
              </a>
            )}
            {branch.phone && (
              <a className="btn ghost block" href={`tel:${branch.phone}`} data-testid="call">
                {t('about.call', { phone: branch.phone })}
              </a>
            )}
          </div>
        </section>
      )}
    </>
  )
}

/** Published reviews: the average, then the newest five, more on request. Nothing at all when there are none. */
function Reviews({ slug, lang }: { slug: string; lang: string }) {
  const { t } = useTranslation()
  const [list, setList] = useState<PublicReviews | null>(null)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    let live = true
    api<PublicReviews>(`/public/${encodeURIComponent(slug)}/reviews?limit=5`)
      .then((r) => live && setList(r))
      .catch(() => undefined) // reviews are extra: the booking page works without them
    return () => {
      live = false
    }
  }, [slug])
  if (!list || !list.count || list.average == null) return null
  const more = async () => {
    if (!list.next) return
    setLoading(true)
    try {
      const r = await api<PublicReviews>(`/public/${encodeURIComponent(slug)}/reviews?limit=5&before=${encodeURIComponent(list.next)}`)
      setList({ ...r, data: [...list.data, ...r.data] })
    } catch {
      /* keep what is shown */
    } finally {
      setLoading(false)
    }
  }
  const date = (iso: string) => new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso))
  return (
    <section className="bk-card" aria-labelledby="h-reviews" data-testid="about-reviews">
      <h2 className="bk-h2" id="h-reviews">
        {t('about.reviews')}
      </h2>
      <p className="bk-rating" data-testid="rating">
        <Stars value={list.average} label={t('review.rate', { count: Math.round(list.average) })} />
        <strong>{list.average.toLocaleString(lang, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</strong>
        <span className="muted">{t('about.reviewCount', { count: list.count })}</span>
      </p>
      <ul className="bk-reviews">
        {list.data.map((r) => (
          <li key={r.id} data-testid="public-review">
            <Stars value={r.rating} label={t('review.rate', { count: r.rating })} />
            <p className="bk-small muted">{[r.name ?? t('about.client'), r.staffName ? t('about.with', { name: r.staffName }) : null, date(r.createdAt)].filter(Boolean).join(' · ')}</p>
            {r.comment && <p>{r.comment}</p>}
            {r.reply && (
              <p className="bk-reply" data-testid="reply">
                <strong>{t('about.reply')}</strong> {r.reply}
              </p>
            )}
          </li>
        ))}
      </ul>
      {list.next && (
        <button type="button" className="btn ghost block" onClick={() => void more()} disabled={loading} data-testid="more-reviews">
          {t('about.more')}
        </button>
      )}
    </section>
  )
}
