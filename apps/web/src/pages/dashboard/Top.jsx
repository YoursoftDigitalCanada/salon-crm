import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from '../../components/Icon'
import Illustration from '../../components/Illustrations'
import { Card, CountUp, Delta, Ring } from '../../components/ui'
import { MiniBars, Sparkline } from '../../components/Charts'
import { useApp } from '../../app/store'
import { useAuth } from '../../app/auth'
import { useMoney } from '../pos/money'
import { cx } from '../../lib/format'
import { change, dateOf, pct, shortcuts } from './data'

/* ---------------- Hero greeting ----------------
   Phase 15: the salon's date (its time zone, from the API), the member's name. The theme's "people on your site right
   now" line and "teammates online" bubble are gone: the salon has no site-visitor or presence feed. */
export function Hero({ today }) {
  const { t, i18n } = useTranslation()
  const { user } = useApp()
  const date = today ? new Intl.DateTimeFormat(i18n.resolvedLanguage ?? 'en', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(dateOf(today)) : ''
  const lines = [[t('dashboard.hero.hi', { name: user.first })], t('dashboard.hero.line2').split(' '), t('dashboard.hero.line3').split(' ')]
  let w = 0
  return (
    <section className="hero">
      <span className="hero-date rv" style={{ '--i': 0 }}>
        {date}
      </span>
      <h1 className="hero-title" aria-label={`${t('dashboard.hero.hi', { name: user.first })} ${t('dashboard.hero.line2')} ${t('dashboard.hero.line3')}`}>
        {lines.map((line, li) => (
          <span key={li} className="hero-line" aria-hidden="true">
            {line.map((word, wi) => {
              const i = w++
              return (
                <span key={`${word}-${wi}`} className="word" style={{ '--i': i }}>
                  {word}
                </span>
              )
            })}
          </span>
        ))}
      </h1>
      <p className="hero-sub rv" style={{ '--i': 6 }}>
        {t('dashboard.hero.sub')}
      </p>
    </section>
  )
}

/* ---------------- Shortcuts strip ----------------
   The theme's board cards, pointed at the salon's own pages this member may open (the nav's rule). The theme's
   "Add board" / remove were an in-memory demo (nothing saved them): left out. */
export function Boards() {
  const { t } = useTranslation()
  const { go } = useApp()
  const { can, hasModule } = useAuth()
  const strip = useRef(null)
  const nudge = (dir) => strip.current?.scrollBy({ left: dir * 260, behavior: 'smooth' })
  const items = shortcuts(can, hasModule)
  if (!items.length) return null
  return (
    <section className="boards-wrap">
      <div className="boards" ref={strip}>
        {items.map((b, i) => (
          <Card
            key={b.id}
            as="article"
            className="board"
            d={140 + i * 90}
            role="button"
            tabIndex={0}
            aria-label={t(`nav.${b.id}`)}
            onClick={() => go(b.id)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), go(b.id))}
          >
            <div className="board-art rv" style={{ '--i': 0 }}>
              <Illustration name={b.art} />
            </div>
            <h4 className="rv" style={{ '--i': 1 }}>
              {t(`nav.${b.id}`)}
            </h4>
            <p className="rv" style={{ '--i': 2 }}>
              {t(`dashboard.boards.${b.id}`)}
            </p>
            <span className="board-go" aria-hidden="true">
              <Icon name="arrowUpRight" size={16} stroke={2.2} />
            </span>
          </Card>
        ))}
      </div>
      {items.length > 2 ? (
        <div className="boards-nav">
          <button type="button" className="icon-btn sm" onClick={() => nudge(-1)} aria-label={t('dashboard.boards.left')}>
            <Icon name="chevLeft" size={18} />
          </button>
          <button type="button" className="icon-btn sm" onClick={() => nudge(1)} aria-label={t('dashboard.boards.right')}>
            <Icon name="chevRight" size={18} />
          </button>
        </div>
      ) : null}
    </section>
  )
}

/* ---------------- KPI tiles ----------------
   Revenue today (7-day sparkline, against the same day last week), appointments today (the 7 days before as bars),
   new clients in 7 days (against the 7 before) and the no-show rate (30 days, against the 30 before). A tile the
   member may not see is not drawn. */
function Tile({ id, i, label, icon, color, value, fmt, delta, deltaLabel, graph, onClick }) {
  return (
    <Card as="button" type="button" className={cx('kpi', `kpi-${id}`)} d={260 + i * 70} onClick={onClick} style={{ '--kc': color }} data-kpi={id}>
      <div className="kpi-main">
        <span className="kpi-label rv" style={{ '--i': 0 }}>
          <span className="kpi-ic">
            <Icon name={icon} size={17} stroke={2} />
          </span>
          {label}
        </span>
        <strong className="kpi-val rv" style={{ '--i': 1 }} data-value={value}>
          <CountUp value={value} format={fmt} delay={i * 90} duration={1600} />
        </strong>
        <span className="kpi-foot rv" style={{ '--i': 2 }}>
          {delta === null ? null : <Delta value={delta} />}
          <small>{deltaLabel}</small>
        </span>
      </div>
      <div className="kpi-graph">{graph}</div>
    </Card>
  )
}

export function KpiRow({ d }) {
  const { t, i18n } = useTranslation()
  const { go } = useApp()
  const money = useMoney()
  const nf = new Intl.NumberFormat(i18n.resolvedLanguage ?? 'en')
  const tiles = []
  if (d.revenue) {
    const spark = d.revenue.week.map((x) => Number(x.amount))
    tiles.push({
      id: 'revenue',
      label: t('dashboard.kpi.revenue'),
      icon: 'dollar',
      color: 'var(--accent)',
      value: Number(d.revenue.today),
      fmt: (n) => money(n),
      delta: change(d.revenue.today, d.revenue.sameDayLastWeek),
      deltaLabel: t('dashboard.kpi.vsLastWeekDay'),
      graph: <Sparkline values={spark} color="var(--accent)" height={58} />,
      to: 'analytics',
    })
  }
  if (d.appointments) {
    tiles.push({
      id: 'appointments',
      label: d.can.appointments === 'own' ? t('dashboard.kpi.myAppointments') : t('dashboard.kpi.appointments'),
      icon: 'calendar',
      color: 'var(--green)',
      value: d.appointments.booked,
      fmt: (n) => nf.format(Math.round(n)),
      delta: change(d.appointments.booked, d.appointments.sameDayLastWeek),
      deltaLabel: t('dashboard.kpi.vsLastWeekDay'),
      graph: <MiniBars values={d.appointments.last7.map((x) => x.count)} color="var(--green)" height={52} />,
      to: 'calendar',
    })
  }
  if (d.newClients) {
    tiles.push({
      id: 'clients',
      label: t('dashboard.kpi.newClients'),
      icon: 'users',
      color: 'var(--amber)',
      value: d.newClients.last7,
      fmt: (n) => nf.format(Math.round(n)),
      delta: change(d.newClients.last7, d.newClients.previous7),
      deltaLabel: t('dashboard.kpi.vsPrevious7'),
      graph: <MiniBars values={d.newClients.days.map((x) => x.count)} color="var(--amber)" height={52} />,
      to: 'contacts',
    })
  }
  if (d.noShowRate) {
    const r = d.noShowRate.last30
    tiles.push({
      id: 'noshow',
      label: t('dashboard.kpi.noShowRate'),
      icon: 'target',
      color: 'var(--pink)',
      value: r === null ? 0 : r * 100,
      fmt: (n) => (r === null ? '—' : `${n.toFixed(1)}%`),
      // Fewer is better here: no green "up" arrow; the 30 days before as plain text.
      delta: null,
      deltaLabel: d.noShowRate.previous30 === null ? t('dashboard.kpi.last30') : t('dashboard.kpi.noShowBefore', { rate: `${(d.noShowRate.previous30 * 100).toFixed(1)}%` }),
      graph: (
        <Ring value={pct(r) / 100} size={66} stroke={8} color="var(--pink)">
          <Icon name="target" size={20} style={{ color: 'var(--pink)' }} />
        </Ring>
      ),
      to: 'analytics',
    })
  }
  if (!tiles.length) return null
  return (
    <section className="kpis">
      {tiles.map((k, i) => (
        <Tile key={k.id} {...k} i={i} onClick={() => go(k.to)} />
      ))}
    </section>
  )
}
