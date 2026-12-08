import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { REVIEW_COMMENT_MAX, REVIEW_UNHAPPY_MAX } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Avatar, Card, Chip, Empty, Icon, PageHead, Segmented, Select } from '../../components/typed'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { useStaff } from '../calendar/data'
import { hueOf, useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { KEY, type Review, type ReviewList, reviewQuery, type Shown } from './data'
import './reviews.css'

const STARS = [5, 4, 3, 2, 1] as const

function Stars({ value, size = 16 }: { value: number; size?: number }) {
  const { t } = useTranslation()
  return (
    <span className="rv-stars" role="img" aria-label={t('reviews.stars', { count: Math.round(value) })} style={{ fontSize: size }}>
      {[1, 2, 3, 4, 5].map((n) => (
        <span key={n} className={n <= Math.round(value) ? 'on' : undefined} aria-hidden="true">
          ★
        </span>
      ))}
    </span>
  )
}

/**
 * Reviews (PLAN.md §2 screens "Reviews", §D, §11): every review clients left, the average and how the stars spread,
 * filters by stars, stylist and whether it shows on the salon's booking page. Managers show or hide a review there,
 * reply in public (shown under it on the booking page) and remove one; front desk reads.
 */
export default function ReviewsPage() {
  const { t, i18n } = useTranslation()
  const { can } = useAuth()
  const { go } = useNav()
  const canManage = can('settings.manage')
  const lang = i18n.resolvedLanguage ?? 'en'
  const staff = useStaff()
  const [rating, setRating] = useState('')
  const [staffId, setStaffId] = useState('')
  const [shown, setShown] = useState<Shown>('all')
  const filters = { rating, staffId, shown }

  const q = useInfiniteQuery({
    queryKey: [...KEY, filters],
    queryFn: ({ pageParam }) => api<ReviewList>(`/reviews${reviewQuery(filters, pageParam || undefined)}`),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
  })
  const first = q.data?.pages[0]
  const rows = q.data?.pages.flatMap((p) => p.data) ?? []
  const filtered = rating !== '' || staffId !== '' || shown !== 'all'
  const date = (iso: string) => new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso))
  const people = (staff.data ?? []).filter((s) => s.isActive)

  return (
    <>
      <PageHead title={t('reviews.title')} sub={t('reviews.sub')}>
        {canManage ? (
          <button type="button" className="btn ghost" onClick={() => go('settings', 'booking')}>
            <Icon name="gear" size={16} /> {t('reviews.settings')}
          </button>
        ) : null}
      </PageHead>

      <div className="rv-grid">
        <Card className="rv-summary" d={120} aria-label={t('reviews.summary')}>
          {first && first.count && first.average != null ? (
            <>
              <div className="rv-avg" data-testid="average">
                <strong>{first.average.toLocaleString(lang, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</strong>
                <Stars value={first.average} size={20} />
                <small className="muted">{t('reviews.count', { count: first.count })}</small>
              </div>
              <ul className="rv-bars" aria-label={t('reviews.byStars')}>
                {STARS.map((n) => {
                  const c = first.byRating[String(n)] ?? 0
                  const on = rating === String(n)
                  return (
                    <li key={n}>
                      <button type="button" className={cx('rv-bar', on && 'on')} aria-pressed={on} onClick={() => setRating(on ? '' : String(n))} data-testid={`bar-${n}`}>
                        <span className="rv-bar-n">{n}★</span>
                        <span className="rv-bar-track">
                          <i style={{ width: `${first.count ? (c / first.count) * 100 : 0}%` }} />
                        </span>
                        <span className="rv-bar-c">{c}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </>
          ) : (
            <p className="muted">{q.isSuccess ? t('reviews.noneYet') : t('common.loading')}</p>
          )}
        </Card>

        <div className="rv-main">
          <div className="rv-filters">
            <Segmented
              label={t('reviews.filter.shown')}
              size="sm"
              value={shown}
              onChange={setShown}
              items={[
                { value: 'all', label: t('reviews.filter.all') },
                { value: 'shown', label: t('reviews.filter.onPage') },
                { value: 'hidden', label: t('reviews.filter.hidden') },
              ]}
            />
            <Select
              label={t('reviews.filter.staff')}
              icon="user"
              value={staffId}
              onChange={setStaffId}
              options={[{ value: '', label: t('reviews.filter.anyStaff') }, ...people.map((s) => ({ value: s.id, label: s.name }))]}
            />
            <Select
              label={t('reviews.filter.rating')}
              icon="star"
              value={rating}
              onChange={setRating}
              options={[{ value: '', label: t('reviews.filter.anyRating') }, ...STARS.map((n) => ({ value: String(n), label: t('reviews.stars', { count: n }) }))]}
            />
            {filtered ? (
              <button type="button" className="btn sm ghost" onClick={() => (setRating(''), setStaffId(''), setShown('all'))}>
                {t('reviews.filter.clear')}
              </button>
            ) : null}
          </div>

          {q.error ? <Alert tone="error">{String((q.error as Error).message)}</Alert> : null}
          {q.isSuccess && !rows.length ? (
            <Card>
              <Empty icon="star" title={filtered ? t('reviews.emptyFiltered') : t('reviews.empty')} body={filtered ? undefined : t('reviews.emptyBody')} />
            </Card>
          ) : null}
          <ul className="rv-list" aria-label={t('reviews.list')}>
            {rows.map((r) => (
              <ReviewItem key={r.id} r={r} canManage={canManage} date={date} openClient={can('clients.view') && r.clientId ? () => go('contacts', r.clientId!) : undefined} />
            ))}
          </ul>
          {q.hasNextPage ? (
            <button type="button" className="btn ghost block" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} data-testid="more">
              {t('reviews.more')}
            </button>
          ) : null}
        </div>
      </div>
    </>
  )
}

function ReviewItem({ r, canManage, date, openClient }: { r: Review; canManage: boolean; date: (iso: string) => string; openClient?: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const [replying, setReplying] = useState(false)
  const [text, setText] = useState('')
  const [removing, setRemoving] = useState(false)
  const name = r.clientName ?? t('reviews.client')
  const patch = useMutation({
    mutationFn: (body: { isPublic?: boolean; reply?: string | null }) => api<Review>(`/reviews/${r.id}`, { method: 'PATCH', body }),
    onSuccess: (_x, body) => {
      void qc.invalidateQueries({ queryKey: KEY })
      setReplying(false)
      const title =
        body.isPublic !== undefined ? (body.isPublic ? t('reviews.toast.shown') : t('reviews.toast.hidden')) : body.reply ? t('reviews.toast.replied') : t('reviews.toast.replyRemoved')
      toast({ title, body: name, icon: 'check', tone: 'success' })
    },
  })
  const startReply = () => {
    patch.reset()
    setText(r.reply ?? '')
    setReplying(true)
  }
  const send = (e: FormEvent) => {
    e.preventDefault()
    if (text.trim()) patch.mutate({ reply: text.trim() })
  }

  return (
    <li className={cx('rv-item card', r.rating <= REVIEW_UNHAPPY_MAX && 'low')} data-testid="review" aria-label={`${name}, ${t('reviews.stars', { count: r.rating })}`}>
      <div className="rv-head">
        <Avatar name={name} hue={hueOf(r.clientId ?? r.id)} size={36} />
        <div className="grow">
          {openClient ? (
            <button type="button" className="link-btn rv-name" onClick={openClient}>
              {name}
            </button>
          ) : (
            <strong className="rv-name">{name}</strong>
          )}
          <small className="muted">
            {[r.staffName ? t('reviews.with', { name: r.staffName }) : null, r.visitAt ? t('reviews.visit', { date: date(r.visitAt) }) : null, r.refCode, r.source === 'whatsapp' ? t('reviews.viaWhatsapp') : r.source === 'voice' ? t('reviews.viaPhone') : null].filter(Boolean).join(' · ')}
          </small>
        </div>
        <div className="rv-side">
          <Stars value={r.rating} />
          <small className="muted">{date(r.createdAt)}</small>
        </div>
      </div>
      {r.comment ? <p className="rv-comment">{r.comment}</p> : <p className="rv-comment muted">{t('reviews.noComment')}</p>}
      {r.reply && !replying ? (
        <div className="rv-reply" data-testid="reply">
          <small className="muted">{t('reviews.yourReply')}</small>
          <p>{r.reply}</p>
        </div>
      ) : null}
      {replying ? (
        <form className="rv-reply-form" onSubmit={send} aria-label={t('reviews.replyTo', { name })}>
          <label className="field-label" htmlFor={`reply-${r.id}`}>
            {t('reviews.replyLabel')}
          </label>
          <textarea id={`reply-${r.id}`} className="input" rows={3} maxLength={REVIEW_COMMENT_MAX} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          <small className="field-hint">{r.isPublic ? t('reviews.replyHintPublic') : t('reviews.replyHintHidden')}</small>
          <div className="rv-actions">
            <button type="button" className="btn sm ghost" onClick={() => setReplying(false)}>
              {t('settings.cancel')}
            </button>
            <button type="submit" className="btn sm accent" disabled={!text.trim() || patch.isPending}>
              {t('reviews.postReply')}
            </button>
          </div>
        </form>
      ) : null}
      {patch.error ? <Alert tone="error">{errorText(patch.error)}</Alert> : null}
      <div className="rv-foot">
        {r.isPublic ? (
          <Chip tone="green" dot>
            {t('reviews.onPage')}
          </Chip>
        ) : (
          <Chip tone="muted" dot>
            {t('reviews.hiddenChip')}
          </Chip>
        )}
        {r.rating <= REVIEW_UNHAPPY_MAX ? <Chip tone="red">{t('reviews.followUp')}</Chip> : null}
        {canManage && !replying ? (
          <span className="rv-actions">
            <button type="button" className="btn sm ghost" disabled={patch.isPending} onClick={() => patch.mutate({ isPublic: !r.isPublic })}>
              <Icon name={r.isPublic ? 'eye' : 'globe'} size={14} /> {r.isPublic ? t('reviews.hide') : t('reviews.show')}
            </button>
            <button type="button" className="btn sm ghost" onClick={startReply}>
              <Icon name="reply" size={14} /> {r.reply ? t('reviews.editReply') : t('reviews.reply')}
            </button>
            {r.reply ? (
              <button type="button" className="btn sm ghost" disabled={patch.isPending} onClick={() => patch.mutate({ reply: null })}>
                {t('reviews.removeReply')}
              </button>
            ) : null}
            <button type="button" className="btn sm ghost danger" aria-label={t('reviews.delete', { name })} onClick={() => setRemoving(true)}>
              <Icon name="trash" size={14} />
            </button>
          </span>
        ) : null}
      </div>
      {removing ? (
        <Confirm
          title={t('reviews.deleteTitle')}
          body={t('reviews.deleteBody', { name })}
          action={t('reviews.deleteAction')}
          run={() =>
            api(`/reviews/${r.id}`, { method: 'DELETE' }).then(() => {
              void qc.invalidateQueries({ queryKey: KEY })
              toast({ title: t('reviews.toast.deleted'), body: name, icon: 'trash' })
            })
          }
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </li>
  )
}
