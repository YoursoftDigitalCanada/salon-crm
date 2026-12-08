import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { Avatar, Card, Checkbox, Chip, CountUp, Empty, Menu, PageHead, Ring, SearchInput, Segmented, Select } from '../components/ui'
import { useApp } from '../app/store'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { LIST_CAP } from '../lib/paging'
import { compact, cx, dateShort, hueOf } from '../lib/format'
import { useNow } from '../lib/hooks'
import { downloadCsv } from '../lib/files'
import { useMoney } from './pos/money'
import { fetchLeads, LEADS_KEY, leadKpis, leadQuery, stageColor, stageTone, usePeople, useStages } from './leads/data'
import '../styles/pages/deals.css'

/* The theme's Deals page, as the salon's lead pipeline (PLAN.md §2F, Phase 14): GET /leads and GET /lead-stages,
   moving a lead with PATCH /leads/:id/stage (drag, menu or the list's bulk bar), new leads in the DealModal, a lead's
   details in the DealDrawer. Reading needs clients.view; changing clients.edit. */

const PAGE = 8
const VIEWS = (t) => [
  { value: 'board', label: t('leads.view.board'), icon: 'board' },
  { value: 'list', label: t('leads.view.list'), icon: 'list' },
]
const SORTS = ['recent', 'value_desc', 'value_asc', 'name']

/** Moving a lead to another stage, shared by the board, the card menu and the list. */
function useMove() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { toast } = useApp()
  return useMutation({
    mutationFn: ({ lead, stage }) => api(`/leads/${lead.id}/stage`, { method: 'PATCH', body: { stageId: stage.id } }),
    onSuccess: (_r, { lead, stage, quiet }) => {
      if (quiet) return
      toast(stage.kind === 'won' ? { title: t('leads.toast.won'), body: lead.name, icon: 'trophy' } : { title: t('leads.toast.moved', { stage: stage.name }), body: lead.name, icon: 'arrowUpRight' })
    },
    onError: (err) => toast({ title: t('leads.toast.moveFailed'), body: err.message, icon: 'info', tone: 'danger' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: LEADS_KEY }),
  })
}

/* ---------------- KPI strip ---------------- */
function Kpis({ leads, now }) {
  const { t } = useTranslation()
  const money = useMoney()
  const k = leadKpis(leads, now)
  const cards = [
    { id: 'open', label: t('leads.kpi.open'), icon: 'board', value: k.open, note: t('leads.kpi.openNote', { count: k.openCount }), color: 'var(--accent)' },
    {
      id: 'rate',
      label: t('leads.kpi.winRate'),
      icon: 'target',
      value: k.winRate * 100,
      fmt: (n) => `${Math.round(n)}%`,
      note: t('leads.kpi.winRateNote'),
      color: 'var(--pink)',
      graph: (
        <Ring value={k.winRate} size={58} stroke={7} color="var(--pink)">
          <small className="dk-ring">{Math.round(k.winRate * 100)}%</small>
        </Ring>
      ),
    },
    { id: 'won', label: t('leads.kpi.wonMonth'), icon: 'trophy', value: k.wonMonth, note: t('leads.kpi.wonMonthNote', { count: k.wonMonthCount }), color: 'var(--green)' },
    { id: 'avg', label: t('leads.kpi.avg'), icon: 'dollar', value: k.avg, note: t('leads.kpi.avgNote'), color: 'var(--amber)' },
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
              <CountUp value={c.value} format={c.fmt ?? ((n) => money(Math.round(n)))} delay={i * 80} />
            </strong>
            <small className="dk-note rv" style={{ '--i': 2 }}>
              {c.note}
            </small>
          </div>
          {c.graph ? <div className="dk-graph">{c.graph}</div> : null}
        </Card>
      ))}
    </section>
  )
}

/* ---------------- one lead on the board ---------------- */
function DealCard({ lead, stages, i, canEdit, dragging, onDragStart, onDragEnd, move }) {
  const { t } = useTranslation()
  const { openModal } = useApp()
  const money = useMoney()
  const openDrawer = () => openModal('dealDrawer', { id: lead.id })
  const contact = lead.phoneE164 ?? lead.phone ?? lead.email ?? t('leads.noContact')
  return (
    <article
      className={cx('dcard', dragging && 'is-drag')}
      style={{ '--i': i }}
      draggable={canEdit}
      role="button"
      tabIndex={0}
      aria-label={`${lead.name}, ${money(lead.value)}, ${lead.stage?.name ?? ''}`}
      onClick={openDrawer}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        openDrawer()
      }}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', lead.id)
        onDragStart(lead.id)
      }}
      onDragEnd={onDragEnd}
    >
      <div className="dcard-top">
        <Avatar name={lead.name} hue={hueOf(lead.id)} size={36} />
        <span className="dcard-title">
          <strong>{lead.name}</strong>
          <small>{contact}</small>
        </span>
        <Menu
          icon="dotsV"
          size={18}
          label={t('leads.actionsFor', { name: lead.name })}
          items={[
            { label: t('leads.open'), icon: 'eye', run: openDrawer },
            ...(canEdit ? stages.filter((s) => s.id !== lead.stageId).map((s) => ({ label: t('leads.moveTo', { stage: s.name }), icon: s.kind === 'won' ? 'trophy' : s.kind === 'lost' ? 'close' : 'arrowRight', run: () => move.mutate({ lead, stage: s }) })) : []),
          ]}
        />
      </div>
      <div className="dcard-mid">
        <b>{money(lead.value)}</b>
        {lead.source ? <span className="dcard-prob">{t(`leads.source.${lead.source}`)}</span> : null}
      </div>
      <div className="dcard-foot">
        <span className="dcard-close">
          <Icon name={lead.clientId ? 'checkCircle' : 'clock'} size={13} />
          {lead.clientId ? t('leads.isClient') : dateShort(Date.parse(lead.createdAt))}
        </span>
        {lead.ownerName ? <Avatar name={lead.ownerName} hue={hueOf(lead.ownerUserId ?? '')} size={26} /> : null}
      </div>
    </article>
  )
}

/* ---------------- board ---------------- */
function Board({ rows, stages, canEdit }) {
  const { t } = useTranslation()
  const { openModal } = useApp()
  const move = useMove()
  const [drag, setDrag] = useState(null)
  const [over, setOver] = useState(null)
  const end = () => {
    setDrag(null)
    setOver(null)
  }
  return (
    <div className="lanes">
      {stages.map((s, li) => {
        const items = rows.filter((d) => d.stageId === s.id)
        return (
          <Card
            key={s.id}
            className={cx('lane', over === s.id && 'over', drag && 'armed')}
            d={260 + li * 70}
            style={{ '--sc': stageColor(stages, s.id) }}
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
              const lead = rows.find((r) => r.id === id)
              if (lead && lead.stageId !== s.id) move.mutate({ lead, stage: s })
            }}
          >
            <header className="lane-head rv" style={{ '--i': 0 }}>
              <span className="lane-name">
                <i />
                {s.name}
                <em>{items.length}</em>
              </span>
              <b>{compact(items.reduce((a, d) => a + Number(d.value), 0), '')}</b>
            </header>
            <div className="lane-body">
              {items.map((d, i) => (
                <DealCard key={d.id} lead={d} stages={stages} i={i} canEdit={canEdit} dragging={drag === d.id} onDragStart={setDrag} onDragEnd={end} move={move} />
              ))}
              {!items.length ? (
                <div className="lane-empty">
                  <Icon name={s.kind === 'won' ? 'trophy' : 'board'} size={18} />
                  {drag ? t('leads.dropHere') : t('leads.laneEmpty')}
                </div>
              ) : null}
              {drag && over === s.id && items.length ? <div className="lane-drop">{t('leads.dropTo', { stage: s.name })}</div> : null}
            </div>
            {canEdit && s.kind === 'open' ? (
              <button type="button" className="lane-add" onClick={() => openModal('deal', { stageId: s.id })}>
                <Icon name="plus" size={15} stroke={2.4} /> {t('leads.add')}
              </button>
            ) : null}
          </Card>
        )
      })}
    </div>
  )
}

/* ---------------- list ---------------- */
const csvColumns = (t) => [
  { label: t('leads.col.name'), get: (d) => d.name },
  { label: t('leads.col.phone'), get: (d) => d.phoneE164 ?? d.phone ?? '' },
  { label: t('leads.col.email'), get: (d) => d.email ?? '' },
  { label: t('leads.col.stage'), get: (d) => d.stage?.name ?? '' },
  { label: t('leads.col.value'), get: (d) => d.value },
  { label: t('leads.col.owner'), get: (d) => d.ownerName ?? '' },
  { label: t('leads.col.source'), get: (d) => (d.source ? t(`leads.source.${d.source}`) : '') },
  { label: t('leads.col.created'), get: (d) => d.createdAt.slice(0, 10) },
]

function List({ rows, stages, canEdit }) {
  const { t } = useTranslation()
  const { openModal, toast } = useApp()
  const money = useMoney()
  const qc = useQueryClient()
  const move = useMove()
  const [page, setPage] = useState(0)
  const [sel, setSel] = useState(() => new Set())
  const pages = Math.max(1, Math.ceil(rows.length / PAGE))
  const cur = Math.min(page, pages - 1)
  const shown = rows.slice(cur * PAGE, cur * PAGE + PAGE)
  const live = rows.filter((d) => sel.has(d.id))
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
  const moveSel = async (stageId) => {
    const stage = stages.find((s) => s.id === stageId)
    if (!stage) return
    await Promise.all(live.map((lead) => move.mutateAsync({ lead, stage, quiet: true }).catch(() => undefined)))
    toast({ title: t('leads.toast.movedMany', { count: live.length, stage: stage.name }), icon: 'arrowUpRight' })
  }
  const remove = useMutation({
    mutationFn: (ids) => Promise.all(ids.map((id) => api(`/leads/${id}`, { method: 'DELETE' }))),
    onSuccess: (_r, ids) => {
      setSel(new Set())
      toast({ title: t('leads.toast.deleted', { count: ids.length }), icon: 'trash', tone: 'danger' })
    },
    onError: (err) => toast({ title: t('leads.toast.deleteFailed'), body: err.message, icon: 'info', tone: 'danger' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: LEADS_KEY }),
  })
  const exportSel = () => {
    downloadCsv('salon-leads-selected', live, csvColumns(t))
    toast({ title: t('leads.toast.exported'), body: t('leads.toast.exportedBody', { count: live.length }), icon: 'download' })
  }

  return (
    <Card className="deal-list" d={260}>
      {live.length ? (
        <div className="bulkbar">
          <Icon name="checkCircle" size={17} />
          <span>{t('leads.selected', { count: live.length })}</span>
          <span className="grow" />
          {canEdit ? <Select value="" label={t('leads.moveSelected')} options={[{ value: '', label: t('leads.moveToPlaceholder'), icon: 'arrowRight' }, ...stages.map((s) => ({ value: s.id, label: s.name }))]} onChange={(v) => v && moveSel(v)} align="end" /> : null}
          <button type="button" className="btn sm outline" onClick={exportSel}>
            <Icon name="download" size={15} /> {t('leads.export')}
          </button>
          {canEdit ? (
            <button type="button" className="btn sm soft danger-txt" disabled={remove.isPending} onClick={() => window.confirm(t('leads.confirmDelete', { count: live.length })) && remove.mutate(live.map((d) => d.id))}>
              <Icon name="trash" size={15} /> {t('leads.delete')}
            </button>
          ) : null}
          <button type="button" className="icon-btn sm" onClick={() => setSel(new Set())} aria-label={t('leads.clearSelection')}>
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
                    <Checkbox checked={allOn} mixed={!allOn && someOn} onChange={toggleAll} label={t('leads.selectPage')} />
                  </th>
                  <th>{t('leads.col.name')}</th>
                  <th className="hide-md">{t('leads.col.contact')}</th>
                  <th>{t('leads.col.stage')}</th>
                  <th className="hide-sm">{t('leads.col.owner')}</th>
                  <th className="hide-sm">{t('leads.col.created')}</th>
                  <th className="num">{t('leads.col.value')}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((d, i) => (
                  <tr key={d.id} className={cx('click', sel.has(d.id) && 'sel')} style={{ '--i': i }} onClick={() => openModal('dealDrawer', { id: d.id })}>
                    <td className="col-check" onClick={(e) => e.stopPropagation()}>
                      <Checkbox checked={sel.has(d.id)} onChange={(on) => toggle(d.id, on)} label={t('leads.select', { name: d.name })} />
                    </td>
                    <td>
                      <span className="person">
                        <Avatar name={d.name} hue={hueOf(d.id)} size={34} />
                        <span>
                          <strong>{d.name}</strong>
                          <small>{d.source ? t(`leads.source.${d.source}`) : ''}</small>
                        </span>
                      </span>
                    </td>
                    <td className="hide-md">{d.phoneE164 ?? d.phone ?? d.email ?? '—'}</td>
                    <td>
                      <Chip tone={stageTone(d.stage?.kind)} dot>
                        {d.stage?.name ?? '—'}
                      </Chip>
                    </td>
                    <td className="hide-sm">
                      {d.ownerName ? (
                        <span className="owner-cell">
                          <Avatar name={d.ownerName} hue={hueOf(d.ownerUserId ?? '')} size={26} />
                          {d.ownerName.split(' ')[0]}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="hide-sm">{dateShort(Date.parse(d.createdAt))}</td>
                    <td className="num">
                      <b>{money(d.value)}</b>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <span>{t('leads.showing', { from: cur * PAGE + 1, to: Math.min(rows.length, cur * PAGE + PAGE), count: rows.length })}</span>
            <div className="pager-btns">
              <button type="button" className="icon-btn sm" disabled={cur === 0} onClick={() => setPage(cur - 1)} aria-label={t('leads.prevPage')}>
                <Icon name="chevLeft" size={17} />
              </button>
              {Array.from({ length: pages }, (_, p) => (
                <button key={p} type="button" className={cx('pg', p === cur && 'on')} onClick={() => setPage(p)} aria-label={t('leads.pageN', { n: p + 1 })} aria-current={p === cur ? 'page' : undefined}>
                  {p + 1}
                </button>
              ))}
              <button type="button" className="icon-btn sm" disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)} aria-label={t('leads.nextPage')}>
                <Icon name="chevRight" size={17} />
              </button>
            </div>
          </div>
        </>
      ) : (
        <Empty icon="search" title={t('leads.noMatch')} body={t('leads.noMatchBody')} />
      )}
    </Card>
  )
}

/* ============================================================
   Page
   ============================================================ */
export default function Deals({ param }) {
  const { t } = useTranslation()
  const { openModal, toast } = useApp()
  const { can } = useAuth()
  const canEdit = can('clients.edit')
  const now = useNow(60000)
  const money = useMoney()
  const [view, setView] = useState('board')
  const [q, setQ] = useState('')
  const [owner, setOwner] = useState('all')
  const [sort, setSort] = useState('recent')
  const [term, setTerm] = useState('')
  useEffect(() => {
    const id = window.setTimeout(() => setTerm(q), 250)
    return () => window.clearTimeout(id)
  }, [q])

  const stages = useStages()
  const people = usePeople()
  const path = `/leads${leadQuery({ q: term, owner, sort })}`
  /* every lead that matches (the list's cursor followed, up to a safety cap); total and value are the server's */
  const list = useQuery({ queryKey: [...LEADS_KEY, 'list', path], queryFn: () => fetchLeads(path), placeholderData: (prev) => prev })
  /* the KPI strip counts every lead, whatever the filters */
  const allPath = `/leads${leadQuery({})}`
  const all = useQuery({ queryKey: [...LEADS_KEY, 'list', 'all', allPath], queryFn: () => fetchLeads(allPath) })

  /* /deals/<lead id> opens that lead (notices and search link here) */
  useEffect(() => {
    if (!param) return undefined
    const id = window.setTimeout(() => openModal('dealDrawer', { id: param }), 480)
    return () => window.clearTimeout(id)
  }, [param, openModal])

  const rows = useMemo(() => list.data?.data ?? [], [list.data])
  const exportAll = () => {
    downloadCsv('salon-leads', rows, csvColumns(t))
    toast({ title: t('leads.toast.exported'), body: t('leads.toast.exportedBody', { count: rows.length }), icon: 'download' })
  }
  /* any query in error shows the error (Try again refetches them all); "No leads yet" only when all succeeded empty */
  const failed = stages.error ?? list.error ?? all.error
  const loading = !stages.data || !list.data || !all.data
  const nobody = !loading && !failed && all.data.total === 0
  const retry = () => void Promise.all([stages.refetch(), list.refetch(), all.refetch()])

  return (
    <div className="deals-page">
      <PageHead title={t('leads.title')} eyebrow={t('leads.eyebrow')} sub={t('leads.sub')}>
        <button type="button" className="btn outline" onClick={exportAll} disabled={!rows.length}>
          <Icon name="download" size={17} /> {t('leads.exportCsv')}
        </button>
        {canEdit ? (
          <button type="button" className="btn accent" onClick={() => openModal('deal')}>
            <Icon name="plus" size={17} stroke={2.4} /> {t('leads.new')}
          </button>
        ) : null}
      </PageHead>

      <Kpis leads={all.data?.data ?? []} now={now} />

      <div className="toolbar deals-toolbar rv" style={{ '--i': 6 }}>
        <SearchInput value={q} onChange={setQ} placeholder={t('leads.search')} />
        <Select
          value={owner}
          onChange={setOwner}
          icon="users"
          label={t('leads.filterOwner')}
          options={[
            { value: 'all', label: t('leads.owner.all'), icon: 'users' },
            { value: 'me', label: t('leads.owner.me'), icon: 'user' },
            { value: 'none', label: t('leads.owner.none'), icon: 'user' },
            ...(people.data ?? []).filter((p) => !p.isYou).map((p) => ({ value: p.userId, label: p.name, icon: 'user' })),
          ]}
        />
        <Select value={sort} onChange={setSort} icon="sort" label={t('leads.sortLabel')} options={SORTS.map((s) => ({ value: s, label: t(`leads.sort.${s}`), icon: 'sort' }))} />
        <span className="grow" />
        <span className="deals-count">
          <b>{list.data?.total ?? 0}</b> {t('leads.countLabel', { count: list.data?.total ?? 0 })} · {money(list.data?.totalValue ?? 0)}
        </span>
        <Segmented iconOnly items={VIEWS(t)} value={view} onChange={setView} label={t('leads.viewLabel')} />
      </div>

      {list.data?.capped ? (
        <p className="muted deals-capped" role="status">
          {t('leads.capped', { count: LIST_CAP })}
        </p>
      ) : null}

      <div key={view} className="deals-view">
        {failed ? (
          <Card className="deal-list" d={260}>
            <Empty
              icon="info"
              title={t('leads.loadFailed')}
              body={failed.message}
              action={
                <button type="button" className="btn outline" onClick={retry}>
                  {t('leads.retry')}
                </button>
              }
            />
          </Card>
        ) : loading ? (
          <div className="page-loader" aria-label={t('leads.loading')}>
            <span />
            <span />
            <span />
          </div>
        ) : nobody ? (
          <Card className="deal-list" d={260}>
            <Empty
              icon="board"
              title={t('leads.empty')}
              body={t('leads.emptyBody')}
              action={
                canEdit ? (
                  <button type="button" className="btn accent" onClick={() => openModal('deal')}>
                    <Icon name="plus" size={17} stroke={2.4} /> {t('leads.new')}
                  </button>
                ) : null
              }
            />
          </Card>
        ) : view === 'board' ? (
          <Board rows={rows} stages={stages.data} canEdit={canEdit} />
        ) : (
          <List rows={rows} stages={stages.data} canEdit={canEdit} />
        )}
      </div>
    </div>
  )
}
