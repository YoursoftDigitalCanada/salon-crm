import { useEffect, useMemo, useState } from 'react'
import Icon from '../components/Icon'
import { Avatar, Card, Checkbox, Chip, CountUp, Empty, Logo, Menu, PageHead, Progress, Ring, SearchInput, Segmented, Select } from '../components/ui'
import { MiniBars, Sparkline } from '../components/Charts'
import { useApp } from '../app/store'
import { OPEN_STAGES, STAGES } from '../data/seed'
import { DAY, compact, cx, dateShort, startOfDay, sum, usd } from '../lib/format'
import { useNow } from '../lib/hooks'
import { downloadCsv } from '../lib/files'
import '../styles/pages/deals.css'

const PAGE = 8
const stageOf = (id) => STAGES.find((s) => s.id === id) ?? STAGES[0]
const STAGE_TONE = { lead: 'accent', qualified: 'blue', proposal: 'amber', negotiation: 'pink', won: 'green', lost: 'muted' }

const VIEWS = [
  { value: 'board', label: 'Board', icon: 'board' },
  { value: 'list', label: 'List', icon: 'list' },
]
const PRESETS = {
  recent: { by: 'at', dir: 'desc', label: 'Last activity' },
  close: { by: 'close', dir: 'asc', label: 'Closing soonest' },
  high: { by: 'value', dir: 'desc', label: 'Highest value' },
  low: { by: 'value', dir: 'asc', label: 'Lowest value' },
}

/* static trend lines for the KPI strip (demo history) */
const TREND = {
  open: [210, 224, 218, 236, 249, 241, 262, 270, 266, 284, 291, 302],
  won: [22, 31, 26, 38, 35, 44, 41, 52, 48, 57, 61, 66],
  avg: [24, 26, 25, 28, 27, 30, 29, 31, 33, 32, 34, 35],
}

const COLUMNS = (companyOf, contactOf, ownerOf) => [
  { label: 'ID', get: (d) => d.id },
  { label: 'Deal', get: (d) => d.name },
  { label: 'Company', get: (d) => companyOf(d.company).name },
  { label: 'Contact', get: (d) => contactOf(d.contact).name },
  { label: 'Stage', get: (d) => stageOf(d.stage).label },
  { label: 'Value (USD)', get: (d) => d.value },
  { label: 'Owner', get: (d) => ownerOf(d.owner).name },
  { label: 'Close date', get: (d) => new Date(d.close).toISOString().slice(0, 10) },
  { label: 'Source', get: (d) => d.source },
]

/* ---------------- KPI strip ---------------- */
function Kpis({ deals, now }) {
  const open = deals.filter((d) => OPEN_STAGES.includes(d.stage))
  const pipeline = sum(open.map((d) => d.value))
  const weighted = sum(open.map((d) => (d.value * stageOf(d.stage).prob) / 100))
  const month = new Date(now)
  month.setDate(1)
  const monthStart = startOfDay(month).getTime()
  const wonMonth = deals.filter((d) => d.stage === 'won' && d.close >= monthStart)
  const live = deals.filter((d) => d.stage !== 'lost')
  const avg = live.length ? sum(live.map((d) => d.value)) / live.length : 0
  const cards = [
    { id: 'open', label: 'Open pipeline', icon: 'board', value: pipeline, fmt: usd, note: `${open.length} open deals`, color: 'var(--accent)', graph: <Sparkline values={TREND.open} height={52} /> },
    {
      id: 'weighted',
      label: 'Weighted forecast',
      icon: 'target',
      value: weighted,
      fmt: usd,
      note: 'by stage probability',
      color: 'var(--pink)',
      graph: (
        <Ring value={pipeline ? weighted / pipeline : 0} size={58} stroke={7} color="var(--pink)">
          <small className="dk-ring">{pipeline ? Math.round((weighted / pipeline) * 100) : 0}%</small>
        </Ring>
      ),
    },
    { id: 'won', label: 'Won this month', icon: 'trophy', value: sum(wonMonth.map((d) => d.value)), fmt: usd, note: `${wonMonth.length} deals closed`, color: 'var(--green)', graph: <MiniBars values={TREND.won} color="var(--green)" height={48} /> },
    { id: 'avg', label: 'Avg deal size', icon: 'dollar', value: avg, fmt: usd, note: 'excluding lost', color: 'var(--amber)', graph: <Sparkline values={TREND.avg} color="var(--amber)" height={52} /> },
  ]
  return (
    <section className="dk-row">
      {cards.map((c, i) => (
        <Card key={c.id} className="dk" d={i * 70} style={{ '--kc': c.color }}>
          <div className="dk-main">
            <span className="dk-label rv" style={{ '--i': 0 }}>
              <span className="dk-ic">
                <Icon name={c.icon} size={16} stroke={2} />
              </span>
              {c.label}
            </span>
            <strong className="dk-val rv" style={{ '--i': 1 }}>
              <CountUp value={c.value} format={(n) => c.fmt(Math.round(n))} delay={i * 80} />
            </strong>
            <small className="dk-note rv" style={{ '--i': 2 }}>
              {c.note}
            </small>
          </div>
          <div className="dk-graph">{c.graph}</div>
        </Card>
      ))}
    </section>
  )
}

/* ---------------- one deal on the board ---------------- */
function DealCard({ deal, i, now, isNew, dragging, onDragStart, onDragEnd }) {
  const { companyOf, contactOf, ownerOf, openModal, moveDeal } = useApp()
  const co = companyOf(deal.company)
  const owner = ownerOf(deal.owner)
  const stage = stageOf(deal.stage)
  const open = OPEN_STAGES.includes(deal.stage)
  const days = Math.round((startOfDay(new Date(deal.close)) - startOfDay(new Date(now))) / DAY)
  const openDrawer = () => openModal('dealDrawer', { id: deal.id })
  return (
    <article
      className={cx('dcard', isNew && 'is-new', dragging && 'is-drag')}
      style={{ '--i': i }}
      draggable
      role="button"
      tabIndex={0}
      aria-label={`${deal.name}, ${usd(deal.value)}, ${stage.label}`}
      onClick={openDrawer}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        openDrawer()
      }}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', deal.id)
        onDragStart(deal.id)
      }}
      onDragEnd={onDragEnd}
    >
      <div className="dcard-top">
        <Logo item={co} size={36} />
        <span className="dcard-title">
          <strong>{deal.name}</strong>
          <small>
            {co.name} · {contactOf(deal.contact).name}
          </small>
        </span>
        <Menu
          icon="dotsV"
          size={18}
          label={`Actions for ${deal.name}`}
          items={[
            { label: 'Open deal', icon: 'eye', run: openDrawer },
            ...STAGES.filter((s) => s.id !== deal.stage).map((s) => ({ label: `Move to ${s.label}`, icon: s.id === 'won' ? 'trophy' : s.id === 'lost' ? 'close' : 'arrowRight', run: () => moveDeal(deal.id, s.id) })),
          ]}
        />
      </div>
      <div className="dcard-mid">
        <b>{usd(deal.value)}</b>
        <span className="dcard-prob">{stage.prob}%</span>
      </div>
      <Progress value={stage.prob} color={stage.color} thin />
      <div className="dcard-foot">
        <span className={cx('dcard-close', open && days < 0 && 'late', open && days >= 0 && days <= 7 && 'soon')}>
          <Icon name={open ? 'clock' : deal.stage === 'won' ? 'checkCircle' : 'close'} size={13} />
          {open ? (days < 0 ? `${-days}d late` : days === 0 ? 'Today' : `${days}d left`) : dateShort(deal.close)}
        </span>
        <Avatar name={owner.name} hue={owner.hue} size={26} />
      </div>
    </article>
  )
}

/* ---------------- board ---------------- */
function Board({ rows, now, initial }) {
  const { moveDeal, openModal } = useApp()
  const [drag, setDrag] = useState(null)
  const [over, setOver] = useState(null)
  const end = () => {
    setDrag(null)
    setOver(null)
  }
  return (
    <div className="lanes">
      {STAGES.map((s, li) => {
        const items = rows.filter((d) => d.stage === s.id)
        return (
          <Card
            key={s.id}
            className={cx('lane', over === s.id && 'over', drag && 'armed')}
            d={260 + li * 70}
            style={{ '--sc': s.color }}
            onDragOver={(e) => {
              if (!drag) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              if (over !== s.id) setOver(s.id)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) setOver((o) => (o === s.id ? null : o))
            }}
            onDrop={(e) => {
              e.preventDefault()
              const id = e.dataTransfer.getData('text/plain') || drag
              end()
              if (id) moveDeal(id, s.id)
            }}
          >
            <header className="lane-head rv" style={{ '--i': 0 }}>
              <span className="lane-name">
                <i />
                {s.label}
                <em>{items.length}</em>
              </span>
              <b>{compact(sum(items.map((d) => d.value)))}</b>
            </header>
            <div className="lane-body">
              {items.map((d, i) => (
                <DealCard key={d.id} deal={d} i={i} now={now} isNew={!initial.has(d.id)} dragging={drag === d.id} onDragStart={setDrag} onDragEnd={end} />
              ))}
              {!items.length ? (
                <div className="lane-empty">
                  <Icon name={s.id === 'won' ? 'trophy' : 'board'} size={18} />
                  {drag ? 'Drop here' : 'No deals yet'}
                </div>
              ) : null}
              {drag && over === s.id && items.length ? <div className="lane-drop">Drop to move to {s.label}</div> : null}
            </div>
            {s.id !== 'lost' ? (
              <button type="button" className="lane-add" onClick={() => openModal('deal', { stage: s.id })}>
                <Icon name="plus" size={15} stroke={2.4} /> Add deal
              </button>
            ) : null}
          </Card>
        )
      })}
    </div>
  )
}

/* ---------------- list ---------------- */
function SortTh({ by, sort, onSort, children, className }) {
  const on = sort.by === by
  return (
    <th className={className}>
      <button type="button" className={cx('th-sort', on && 'on')} onClick={() => onSort(by)}>
        {children}
        <Icon name={on && sort.dir === 'asc' ? 'chevUp' : 'chevDown'} size={13} stroke={2.2} />
      </button>
    </th>
  )
}

function List({ rows, now, sort, onSort }) {
  const { companyOf, contactOf, ownerOf, openModal, updateDeal, removeDeals, restoreDeals, deals, toast } = useApp()
  const [page, setPage] = useState(0)
  const [sel, setSel] = useState(() => new Set())
  const pages = Math.max(1, Math.ceil(rows.length / PAGE))
  const cur = Math.min(page, pages - 1)
  const shown = rows.slice(cur * PAGE, cur * PAGE + PAGE)
  const live = [...sel].filter((id) => deals.some((d) => d.id === id))
  const allOn = shown.length > 0 && shown.every((d) => sel.has(d.id))
  const someOn = shown.some((d) => sel.has(d.id))

  const toggle = (id, on) =>
    setSel((s) => {
      const next = new Set(s)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const toggleAll = () =>
    setSel((s) => {
      const next = new Set(s)
      shown.forEach((d) => (allOn ? next.delete(d.id) : next.add(d.id)))
      return next
    })

  const moveSel = (stage) => {
    const before = deals.filter((d) => live.includes(d.id)).map((d) => [d.id, d.stage])
    before.forEach(([id]) => updateDeal(id, { stage }))
    toast({
      title: `${before.length} deal${before.length > 1 ? 's' : ''} moved`,
      body: `Now in ${stageOf(stage).label}`,
      icon: 'arrowUpRight',
      action: { label: 'Undo', run: () => before.forEach(([id, st]) => updateDeal(id, { stage: st })) },
    })
  }
  const exportSel = () => {
    const picked = deals.filter((d) => live.includes(d.id))
    downloadCsv('planora-deals-selected', picked, COLUMNS(companyOf, contactOf, ownerOf))
    toast({ title: 'Export ready', body: `${picked.length} deals saved as CSV`, icon: 'download' })
  }
  const deleteSel = () => {
    const picked = deals.filter((d) => live.includes(d.id))
    removeDeals(live)
    setSel(new Set())
    toast({ title: `${picked.length} deal${picked.length > 1 ? 's' : ''} deleted`, icon: 'trash', tone: 'danger', action: { label: 'Undo', run: () => restoreDeals(picked) } })
  }

  return (
    <Card className="deal-list" d={260}>
      {live.length ? (
        <div className="bulkbar">
          <Icon name="checkCircle" size={17} />
          <span>{live.length} selected</span>
          <span className="grow" />
          <Select value="" label="Move selected deals" options={[{ value: '', label: 'Move to…', icon: 'arrowRight' }, ...STAGES.map((s) => ({ value: s.id, label: s.label }))]} onChange={(v) => v && moveSel(v)} align="end" />
          <button type="button" className="btn sm outline" onClick={exportSel}>
            <Icon name="download" size={15} /> Export
          </button>
          <button type="button" className="btn sm soft danger-txt" onClick={deleteSel}>
            <Icon name="trash" size={15} /> Delete
          </button>
          <button type="button" className="icon-btn sm" onClick={() => setSel(new Set())} aria-label="Clear selection">
            <Icon name="close" size={16} />
          </button>
        </div>
      ) : null}
      {rows.length ? (
        <>
          <div className="table-wrap">
            <table className="table deals-table">
              <thead>
                <tr>
                  <th className="col-check">
                    <Checkbox checked={allOn} mixed={!allOn && someOn} onChange={toggleAll} label="Select all deals on this page" />
                  </th>
                  <SortTh by="name" sort={sort} onSort={onSort}>
                    Deal
                  </SortTh>
                  <th className="hide-md">Contact</th>
                  <SortTh by="stage" sort={sort} onSort={onSort}>
                    Stage
                  </SortTh>
                  <th className="hide-sm">Owner</th>
                  <SortTh by="close" sort={sort} onSort={onSort} className="hide-sm">
                    Close date
                  </SortTh>
                  <SortTh by="value" sort={sort} onSort={onSort} className="num">
                    Value
                  </SortTh>
                </tr>
              </thead>
              <tbody>
                {shown.map((d, i) => {
                  const co = companyOf(d.company)
                  const owner = ownerOf(d.owner)
                  const late = OPEN_STAGES.includes(d.stage) && d.close < now
                  return (
                    <tr key={d.id} className={cx('click', sel.has(d.id) && 'sel')} style={{ '--i': i }} onClick={() => openModal('dealDrawer', { id: d.id })}>
                      <td className="col-check">
                        <Checkbox checked={sel.has(d.id)} onChange={(on) => toggle(d.id, on)} label={`Select ${d.name}`} />
                      </td>
                      <td>
                        <span className="person">
                          <Logo item={co} size={34} />
                          <span>
                            <strong>{d.name}</strong>
                            <small>
                              {d.id} · {co.name}
                            </small>
                          </span>
                        </span>
                      </td>
                      <td className="hide-md">{contactOf(d.contact).name}</td>
                      <td>
                        <Chip tone={STAGE_TONE[d.stage]} dot>
                          {stageOf(d.stage).label}
                        </Chip>
                      </td>
                      <td className="hide-sm">
                        <span className="owner-cell">
                          <Avatar name={owner.name} hue={owner.hue} size={26} />
                          {owner.id === 'me' ? 'You' : owner.name.split(' ')[0]}
                        </span>
                      </td>
                      <td className={cx('hide-sm', late && 'late-cell')}>
                        {dateShort(d.close)}
                        {late ? <small>Overdue</small> : null}
                      </td>
                      <td className="num">
                        <b>{usd(d.value)}</b>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <span>
              Showing {cur * PAGE + 1}–{Math.min(rows.length, cur * PAGE + PAGE)} of {rows.length} deals
            </span>
            <div className="pager-btns">
              <button type="button" className="icon-btn sm" disabled={cur === 0} onClick={() => setPage(cur - 1)} aria-label="Previous page">
                <Icon name="chevLeft" size={17} />
              </button>
              {Array.from({ length: pages }, (_, p) => (
                <button key={p} type="button" className={cx('pg', p === cur && 'on')} onClick={() => setPage(p)} aria-label={`Page ${p + 1}`} aria-current={p === cur ? 'page' : undefined}>
                  {p + 1}
                </button>
              ))}
              <button type="button" className="icon-btn sm" disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)} aria-label="Next page">
                <Icon name="chevRight" size={17} />
              </button>
            </div>
          </div>
        </>
      ) : (
        <Empty icon="search" title="No deals match" body="Try a different search or owner filter." />
      )}
    </Card>
  )
}

/* ============================================================
   Page
   ============================================================ */
export default function Deals({ param }) {
  const { deals, team, companyOf, contactOf, ownerOf, openModal, toast } = useApp()
  const now = useNow(60000)
  const [view, setView] = useState('board')
  const [q, setQ] = useState('')
  /* #/deals/r2 opens the pipeline filtered to that rep (Messages and the team table link here) */
  const [owner, setOwner] = useState(() => (team.some((t) => t.id === param) ? param : 'all'))
  const [sort, setSort] = useState(PRESETS.recent)
  const [initial] = useState(() => new Set(deals.map((d) => d.id)))

  /* #/deals/D-1042 opens that deal */
  useEffect(() => {
    if (!param || team.some((t) => t.id === param)) return undefined
    const t = window.setTimeout(() => openModal('dealDrawer', { id: param }), 480)
    return () => window.clearTimeout(t)
  }, [param, openModal, team])

  const term = q.trim().toLowerCase()
  const rows = useMemo(() => {
    const out = deals
      .filter((d) => owner === 'all' || d.owner === owner)
      .filter((d) => !term || [d.name, d.id, companyOf(d.company).name, contactOf(d.contact).name].some((s) => s.toLowerCase().includes(term)))
    const order = STAGES.map((s) => s.id)
    const val = (d) => (sort.by === 'name' ? d.name : sort.by === 'stage' ? order.indexOf(d.stage) : d[sort.by])
    return [...out].sort((a, b) => {
      const va = val(a)
      const vb = val(b)
      const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb
      return sort.dir === 'asc' ? c : -c
    })
  }, [deals, owner, term, sort, companyOf, contactOf])

  const presetKey = Object.keys(PRESETS).find((k) => PRESETS[k].by === sort.by && PRESETS[k].dir === sort.dir)
  const sortOptions = [...Object.entries(PRESETS).map(([value, p]) => ({ value, label: p.label })), ...(presetKey ? [] : [{ value: 'custom', label: 'Custom order' }])]
  const onSort = (by) => setSort((s) => (s.by === by ? { by, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { by, dir: by === 'name' || by === 'stage' || by === 'close' ? 'asc' : 'desc' }))

  const exportAll = () => {
    downloadCsv('planora-deals', rows, COLUMNS(companyOf, contactOf, ownerOf))
    toast({ title: 'Deals exported', body: `${rows.length} rows saved as CSV`, icon: 'download' })
  }

  return (
    <div className="deals-page">
      <PageHead title="Sales pipeline" eyebrow="Deals" sub="Drag deals between stages, open any card for details and keep every close date in sight.">
        <button type="button" className="btn outline" onClick={exportAll}>
          <Icon name="download" size={17} /> Export CSV
        </button>
        <button type="button" className="btn accent" onClick={() => openModal('deal')}>
          <Icon name="plus" size={17} stroke={2.4} /> New deal
        </button>
      </PageHead>

      <Kpis deals={deals} now={now} />

      <div className="toolbar deals-toolbar rv" style={{ '--i': 6 }}>
        <SearchInput value={q} onChange={setQ} placeholder="Search deals, companies, contacts…" />
        <Select
          value={owner}
          onChange={setOwner}
          icon="users"
          label="Filter by owner"
          options={[{ value: 'all', label: 'All owners', icon: 'users' }, ...team.map((t) => ({ value: t.id, label: t.id === 'me' ? 'You' : t.name, icon: 'user' }))]}
        />
        <Select value={presetKey ?? 'custom'} onChange={(v) => PRESETS[v] && setSort(PRESETS[v])} icon="sort" label="Sort deals" options={sortOptions.map((o) => ({ ...o, icon: 'sort' }))} />
        <span className="grow" />
        <span className="deals-count">
          <b>{rows.length}</b> deals · {compact(sum(rows.filter((d) => d.stage !== 'lost').map((d) => d.value)))}
        </span>
        <Segmented iconOnly items={VIEWS} value={view} onChange={setView} label="Pipeline view" />
      </div>

      <div key={view} className="deals-view">
        {view === 'board' ? <Board rows={rows} now={now} initial={initial} /> : <List rows={rows} now={now} sort={sort} onSort={onSort} />}
      </div>
    </div>
  )
}
