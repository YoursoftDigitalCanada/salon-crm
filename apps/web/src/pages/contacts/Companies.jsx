import { useEffect, useMemo, useState } from 'react'
import Icon from '../../components/Icon'
import { Avatar, Card, CountUp, Empty, Logo, Ring, SearchInput, Select } from '../../components/ui'
import { useApp } from '../../app/store'
import { OPEN_STAGES } from '../../data/config'
import { compact, cx, num, sum } from '../../lib/format'
import { CO_SORTS, healthColor, healthLabel } from './constants'

/** Company cards. Clicking one shows its people in the People tab. */
export default function Companies({ highlight, onPick }) {
  const { companies, contacts, deals, ownerOf } = useApp()
  const [q, setQ] = useState('')
  const [industry, setIndustry] = useState('all')
  const [sort, setSort] = useState('health')

  const stats = useMemo(
    () =>
      Object.fromEntries(
        companies.map((co) => {
          const open = deals.filter((d) => d.company === co.id && OPEN_STAGES.includes(d.stage))
          return [co.id, { people: contacts.filter((c) => c.company === co.id).length, open: open.length, pipeline: sum(open.map((d) => d.value)) }]
        }),
      ),
    [companies, contacts, deals],
  )

  const industries = useMemo(() => [...new Set(companies.map((c) => c.industry))].sort(), [companies])
  const term = q.trim().toLowerCase()
  const list = companies
    .filter((co) => industry === 'all' || co.industry === industry)
    .filter((co) => !term || [co.name, co.industry, co.city, co.domain].some((s) => s.toLowerCase().includes(term)))
    .sort((a, b) =>
      sort === 'arr' ? b.arr - a.arr : sort === 'people' ? stats[b.id].people - stats[a.id].people : sort === 'name' ? a.name.localeCompare(b.name) : b.health - a.health,
    )

  const totalArr = sum(list.map((c) => c.arr))
  const avgHealth = list.length ? Math.round(sum(list.map((c) => c.health)) / list.length) : 0

  /* bring a linked company into view */
  useEffect(() => {
    if (!highlight) return undefined
    const t = window.setTimeout(() => document.querySelector(`[data-co="${highlight}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 650)
    return () => window.clearTimeout(t)
  }, [highlight])

  return (
    <div className="co-wrap">
      <Card className="co-bar" d={160}>
        <div className="toolbar rv" style={{ '--i': 0 }}>
          <SearchInput value={q} onChange={setQ} placeholder="Search companies, industries, cities…" />
          <Select value={industry} onChange={setIndustry} icon="building" label="Industry" options={[{ value: 'all', label: 'All industries' }, ...industries.map((x) => ({ value: x, label: x }))]} />
          <Select value={sort} onChange={setSort} icon="sort" label="Sort companies" options={CO_SORTS} />
          <span className="grow" />
          <div className="co-sum">
            <span>
              <b>
                <CountUp value={list.length} duration={700} />
              </b>
              companies
            </span>
            <span>
              <b>
                <CountUp value={totalArr} format={(n) => compact(n)} duration={900} />
              </b>
              combined ARR
            </span>
            <span>
              <b>
                <CountUp value={avgHealth} duration={800} />
              </b>
              avg health
            </span>
          </div>
        </div>
      </Card>

      {list.length ? (
        <div className="co-grid" key={`${industry}-${sort}-${term}`}>
          {list.map((co, i) => {
            const s = stats[co.id]
            const owner = ownerOf(co.owner)
            return (
              <Card
                key={co.id}
                as="button"
                type="button"
                data-co={co.id}
                className={cx('co-card', highlight === co.id && 'hl')}
                d={240 + i * 60}
                style={{ '--i': i, '--lc': co.color }}
                onClick={() => onPick(co.id)}
                aria-label={`${co.name}: show people`}
              >
                <span className="co-band" aria-hidden="true" />
                <div className="co-top rv" style={{ '--i': 0 }}>
                  <Logo item={co} size={50} />
                  <div className="co-name">
                    <h4>{co.name}</h4>
                    <small>
                      {co.industry} · {co.city}
                    </small>
                  </div>
                  <Ring value={co.health / 100} size={54} stroke={5} color={healthColor(co.health)} delay={i * 50}>
                    <b className="co-health">{co.health}</b>
                  </Ring>
                </div>
                <span className="co-tag rv" style={{ '--i': 1, '--hc': healthColor(co.health) }}>
                  <i /> {healthLabel(co.health)}
                </span>
                <dl className="co-stats rv" style={{ '--i': 2 }}>
                  <div>
                    <dt>Employees</dt>
                    <dd>{num(co.employees)}</dd>
                  </div>
                  <div>
                    <dt>ARR</dt>
                    <dd>{compact(co.arr)}</dd>
                  </div>
                  <div>
                    <dt>Contacts</dt>
                    <dd>{s.people}</dd>
                  </div>
                  <div>
                    <dt>Open deals</dt>
                    <dd>
                      {s.open}
                      {s.pipeline ? <em> · {compact(s.pipeline)}</em> : null}
                    </dd>
                  </div>
                </dl>
                <div className="co-foot rv" style={{ '--i': 3 }}>
                  <span className="co-owner">
                    <Avatar name={owner.name} hue={owner.hue} size={26} />
                    {owner.id === 'me' ? 'You' : owner.name}
                  </span>
                  <span className="co-go">
                    View people <Icon name="arrowRight" size={14} stroke={2.2} />
                  </span>
                </div>
              </Card>
            )
          })}
        </div>
      ) : (
        <Card d={240}>
          <Empty icon="building" title="No companies match" body="Try a different search or industry." />
        </Card>
      )}
    </div>
  )
}
