import { useEffect, useMemo, useState } from 'react'
import Icon from '../components/Icon'
import { Avatar, Card, Checkbox, Chip, CountUp, Empty, Logo, Menu, PageHead, Progress, Ring, SearchInput, Segmented, Select } from '../components/ui'
import { useApp } from '../app/store'
import { STATUS_TONE } from '../data/seed'
import { DAY, ago, compact, cx, sum, usd } from '../lib/format'
import { useNow } from '../lib/hooks'
import { downloadCsv } from '../lib/files'
import Companies from './contacts/Companies'
import { PAGE_SIZE, SORTERS, SORTS, STATUSES, STATUS_LABEL, parseParam, scoreColor } from './contacts/constants'
import '../styles/pages/contacts.css'

/* ---------------- KPI strip ---------------- */
function PeopleKpis({ contacts, companies, now }) {
  const total = contacts.length
  const customers = contacts.filter((c) => c.status === 'customer').length
  const fresh = contacts.filter((c) => now - c.created < 90 * DAY).length
  const avg = total ? Math.round(sum(contacts.map((c) => c.score)) / total) : 0
  const hot = contacts.filter((c) => c.score > 70).length
  const tiles = [
    { id: 'total', label: 'Total contacts', value: total, icon: 'users', tone: 'var(--accent)', note: `across ${companies} companies` },
    { id: 'cust', label: 'Customers', value: customers, icon: 'heart', tone: 'var(--green)', note: `${total ? Math.round((customers / total) * 100) : 0}% of all contacts` },
    { id: 'new', label: 'New this quarter', value: fresh, icon: 'userPlus', tone: 'var(--amber)', note: 'added in the last 90 days' },
  ]
  return (
    <div className="ct-kpis">
      {tiles.map((t, i) => (
        <Card key={t.id} className="ct-kpi" d={160 + i * 80} style={{ '--kc': t.tone }}>
          <span className="ct-kpi-ic rv" style={{ '--i': 0 }}>
            <Icon name={t.icon} size={19} stroke={2} />
          </span>
          <div>
            <small className="rv" style={{ '--i': 1 }}>
              {t.label}
            </small>
            <strong className="rv" style={{ '--i': 2 }}>
              <CountUp value={t.value} delay={i * 90} />
            </strong>
            <em className="rv" style={{ '--i': 3 }}>
              {t.note}
            </em>
          </div>
        </Card>
      ))}
      <Card className="ct-kpi score" d={400} style={{ '--kc': scoreColor(avg) }}>
        <Ring value={avg / 100} size={62} stroke={7} color={scoreColor(avg)}>
          <b className="ct-ring-val">
            <CountUp value={avg} delay={300} />
          </b>
        </Ring>
        <div>
          <small className="rv" style={{ '--i': 1 }}>
            Avg lead score
          </small>
          <strong className="rv" style={{ '--i': 2 }}>
            <CountUp value={hot} delay={300} />
            <span className="ct-unit"> hot leads</span>
          </strong>
          <em className="rv" style={{ '--i': 3 }}>
            scored above 70
          </em>
        </div>
      </Card>
    </div>
  )
}

const csvColumns = (companyOf, ownerOf) => [
  { label: 'Name', get: (c) => c.name },
  { label: 'Email', get: (c) => c.email },
  { label: 'Phone', get: (c) => c.phone },
  { label: 'Job title', get: (c) => c.role },
  { label: 'Company', get: (c) => companyOf(c.company).name },
  { label: 'Status', get: (c) => STATUS_LABEL[c.status] },
  { label: 'Owner', get: (c) => ownerOf(c.owner).name },
  { label: 'Lead score', get: (c) => c.score },
  { label: 'Deal value (USD)', get: (c) => c.value },
  { label: 'Last contacted', get: (c) => new Date(c.last).toISOString().slice(0, 10) },
]

export default function Contacts({ param }) {
  const { contacts, companies, team, companyOf, ownerOf, openModal, removeContacts, setContacts, toast } = useApp()
  const now = useNow(60000)
  const init = parseParam(param)
  const [tab, setTab] = useState(init.tab)
  const [highlight, setHighlight] = useState(init.company)
  const [company, setCompany] = useState('')
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('all')
  const [owner, setOwner] = useState('all')
  const [sort, setSort] = useState('recent')
  const [page, setPage] = useState(0)
  const [sel, setSel] = useState(() => new Set())

  /* links (palette, other pages) can change the param while this page is open */
  useEffect(() => {
    const p = parseParam(param)
    const t = window.setTimeout(
      () => {
        if (p.tab === 'companies') {
          setTab('companies')
          setHighlight(p.company)
        }
        if (p.contact) openModal('contactDrawer', { id: p.contact })
      },
      p.contact ? 450 : 0,
    )
    return () => window.clearTimeout(t)
  }, [param, openModal])

  /* ---------- filtering ---------- */
  const term = q.trim().toLowerCase()
  const scoped = useMemo(
    () =>
      contacts.filter(
        (c) =>
          (owner === 'all' || c.owner === owner) &&
          (!company || c.company === company) &&
          (!term || [c.name, c.email, c.role ?? '', companyOf(c.company).name].some((s) => s.toLowerCase().includes(term))),
      ),
    [contacts, owner, company, term, companyOf],
  )
  const counts = useMemo(() => Object.fromEntries(STATUSES.map((s) => [s, scoped.filter((c) => c.status === s).length])), [scoped])
  const filtered = useMemo(() => scoped.filter((c) => status === 'all' || c.status === status).sort(SORTERS[sort]), [scoped, status, sort])

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const cur = Math.min(page, pages - 1)
  const rows = filtered.slice(cur * PAGE_SIZE, (cur + 1) * PAGE_SIZE)
  const live = new Set([...sel].filter((id) => contacts.some((c) => c.id === id)))
  const chosen = contacts.filter((c) => live.has(c.id))
  const allOn = rows.length > 0 && rows.every((r) => live.has(r.id))
  const someOn = rows.some((r) => live.has(r.id))

  const reset = (fn) => (v) => {
    fn(v)
    setPage(0)
  }
  const clearFilters = () => {
    setQ('')
    setStatus('all')
    setOwner('all')
    setCompany('')
    setPage(0)
  }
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
      rows.forEach((r) => (allOn ? next.delete(r.id) : next.add(r.id)))
      return next
    })

  /* ---------- actions ---------- */
  const restore = (list) => setContacts((l) => [...list, ...l.filter((x) => !list.some((r) => r.id === x.id))])
  const remove = (list) => {
    removeContacts(list.map((c) => c.id))
    setSel(new Set())
    toast({
      title: list.length > 1 ? `${list.length} contacts deleted` : 'Contact deleted',
      body: list.length > 1 ? 'You can undo this for a few seconds.' : list[0].name,
      icon: 'trash',
      tone: 'danger',
      action: { label: 'Undo', run: () => restore(list) },
    })
  }
  const setStatusFor = (list, s) => {
    const ids = list.map((c) => c.id)
    const before = Object.fromEntries(list.map((c) => [c.id, c.status]))
    setContacts((l) => l.map((c) => (ids.includes(c.id) ? { ...c, status: s } : c)))
    toast({
      title: 'Status updated',
      body: list.length > 1 ? `${list.length} contacts marked as ${STATUS_LABEL[s].toLowerCase()}` : `${list[0].name} is now a ${STATUS_LABEL[s].toLowerCase()}`,
      icon: 'tag',
      action: { label: 'Undo', run: () => setContacts((l) => l.map((c) => (before[c.id] ? { ...c, status: before[c.id] } : c))) },
    })
  }
  const exportPeople = (list, name) => {
    downloadCsv(`planora-${name}-${new Date().toISOString().slice(0, 10)}`, list, csvColumns(companyOf, ownerOf))
    toast({ title: 'Export ready', body: `${list.length} contacts saved as CSV`, icon: 'download' })
  }
  const exportCurrent = () => {
    if (tab === 'people') return exportPeople(filtered, 'contacts')
    downloadCsv(`planora-companies-${new Date().toISOString().slice(0, 10)}`, companies, [
      { label: 'Company', get: (c) => c.name },
      { label: 'Industry', get: (c) => c.industry },
      { label: 'City', get: (c) => c.city },
      { label: 'Employees', get: (c) => c.employees },
      { label: 'ARR (USD)', get: (c) => c.arr },
      { label: 'Health', get: (c) => c.health },
      { label: 'Owner', get: (c) => ownerOf(c.owner).name },
    ])
    toast({ title: 'Export ready', body: `${companies.length} companies saved as CSV`, icon: 'download' })
  }
  const pickCompany = (id) => {
    setCompany(id)
    setStatus('all')
    setQ('')
    setPage(0)
    setTab('people')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const ownerOptions = [{ value: 'all', label: 'All owners', icon: 'users' }, ...team.map((t) => ({ value: t.id, label: t.id === 'me' ? 'You' : t.name }))]
  const tabs = [
    { value: 'people', label: 'People', icon: 'users', count: contacts.length },
    { value: 'companies', label: 'Companies', icon: 'building', count: companies.length },
  ]
  const from = filtered.length ? cur * PAGE_SIZE + 1 : 0
  const to = Math.min(filtered.length, (cur + 1) * PAGE_SIZE)

  return (
    <div className="contacts">
      <PageHead title="Contacts" sub="Everyone you sell to in one place — the people, their companies and how warm each lead is.">
        <button type="button" className="btn outline" onClick={exportCurrent}>
          <Icon name="download" size={17} /> Export CSV
        </button>
        <button type="button" className="btn accent" onClick={() => openModal('contact', company ? { company } : {})}>
          <Icon name="userPlus" size={17} /> Add contact
        </button>
      </PageHead>

      <div className="ct-tabs rv" style={{ '--i': 4 }}>
        <Segmented items={tabs} value={tab} onChange={setTab} label="Contacts view" />
        {tab === 'people' && company ? (
          <button type="button" className="filter-chip" onClick={() => setCompany('')}>
            <Logo item={companyOf(company)} size={22} />
            {companyOf(company).name}
            <Icon name="close" size={13} stroke={2.4} />
          </button>
        ) : null}
      </div>

      {tab === 'people' ? (
        <div key="people" className="ct-people">
          <PeopleKpis contacts={contacts} companies={companies.length} now={now} />

          <Card className="ct-table-card" d={460}>
            <div className="toolbar rv" style={{ '--i': 0 }}>
              <SearchInput value={q} onChange={reset(setQ)} placeholder="Search name, email, company…" />
              <span className="grow" />
              <Select value={owner} onChange={reset(setOwner)} options={ownerOptions} label="Owner" />
              <Select value={sort} onChange={setSort} options={SORTS} icon="sort" label="Sort" align="end" />
            </div>
            <div className="ct-status rv" style={{ '--i': 1 }}>
              <Segmented
                size="sm"
                label="Status"
                value={status}
                onChange={reset(setStatus)}
                items={[{ value: 'all', label: 'All', count: scoped.length }, ...STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s], count: counts[s] }))]}
              />
            </div>

            {live.size ? (
              <div className="bulkbar">
                <Checkbox checked mixed={!allOn} onChange={() => setSel(new Set())} label="Clear selection" />
                <span className="grow">{live.size} selected</span>
                <Select value="" onChange={(s) => s && setStatusFor(chosen, s)} align="end" label="Change status" options={[{ value: '', label: 'Change status', icon: 'tag' }, ...STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }))]} />
                <button type="button" className="btn sm outline" onClick={() => exportPeople(chosen, 'contacts-selected')}>
                  <Icon name="download" size={15} /> Export
                </button>
                <button type="button" className="btn sm danger" onClick={() => remove(chosen)}>
                  <Icon name="trash" size={15} /> Delete
                </button>
              </div>
            ) : null}

            {rows.length ? (
              <div className="table-wrap rv" style={{ '--i': 2 }}>
                <table className="table ct-table">
                  <thead>
                    <tr>
                      <th className="th-check">
                        <Checkbox checked={allOn} mixed={!allOn && someOn} onChange={toggleAll} label="Select all on this page" />
                      </th>
                      <th>Name</th>
                      <th className="hide-sm">Company</th>
                      <th>Status</th>
                      <th className="hide-md">Owner</th>
                      <th className="hide-sm">Lead score</th>
                      <th className="num hide-md">Deal value</th>
                      <th className="hide-md">Last contacted</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody key={`${status}-${cur}-${sort}-${owner}-${company}`}>
                    {rows.map((c, i) => {
                      const co = companyOf(c.company)
                      const own = ownerOf(c.owner)
                      return (
                        <tr key={c.id} className={cx('click', live.has(c.id) && 'sel')} style={{ '--i': i }} onClick={() => openModal('contactDrawer', { id: c.id })}>
                          <td>
                            <Checkbox checked={live.has(c.id)} onChange={(on) => toggle(c.id, on)} label={`Select ${c.name}`} />
                          </td>
                          <td className="td-person">
                            <div className="person">
                              <Avatar person={c} size={38} />
                              <div>
                                <strong>{c.name}</strong>
                                <small>{c.email}</small>
                              </div>
                            </div>
                          </td>
                          <td className="hide-sm">
                            <span className="ct-co">
                              <Logo item={co} size={30} />
                              <span>
                                <strong>{co.name}</strong>
                                <small>{c.role || '—'}</small>
                              </span>
                            </span>
                          </td>
                          <td>
                            <Chip tone={STATUS_TONE[c.status]} dot>
                              {STATUS_LABEL[c.status]}
                            </Chip>
                          </td>
                          <td className="hide-md">
                            <span className="ct-owner" data-tip={own.name}>
                              <Avatar name={own.name} hue={own.hue} size={28} />
                            </span>
                          </td>
                          <td className="hide-sm">
                            <span className="ct-score">
                              <Progress value={c.score} color={scoreColor(c.score)} thin />
                              <b>{c.score}</b>
                            </span>
                          </td>
                          <td className="num hide-md">{c.value ? usd(c.value) : '—'}</td>
                          <td className="muted hide-md nowrap">{ago(c.last, now)}</td>
                          <td className="td-menu">
                            <Menu
                              items={[
                                { label: 'Open profile', icon: 'eye', run: () => openModal('contactDrawer', { id: c.id }) },
                                { label: 'Send email', icon: 'mail', run: () => openModal('compose', { to: c.id }) },
                                { label: 'Create deal', icon: 'board', run: () => openModal('deal', { company: c.company }) },
                                'divider',
                                ...STATUSES.filter((s) => s !== c.status).map((s) => ({ label: `Mark as ${STATUS_LABEL[s].toLowerCase()}`, icon: 'tag', run: () => setStatusFor([c], s) })),
                                'divider',
                                { label: 'Delete', icon: 'trash', tone: 'danger', run: () => remove([c]) },
                              ]}
                            />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty
                icon="users"
                title="No contacts match"
                body="Try another search, or clear the filters to see everyone."
                action={
                  <button type="button" className="btn sm soft" onClick={clearFilters}>
                    Clear filters
                  </button>
                }
              />
            )}

            {filtered.length > PAGE_SIZE ? (
              <div className="pager">
                <span>
                  Showing <b>{from}</b>–<b>{to}</b> of <b>{filtered.length}</b>
                </span>
                <div className="pager-btns">
                  <button type="button" className="icon-btn sm" disabled={cur === 0} onClick={() => setPage(cur - 1)} aria-label="Previous page">
                    <Icon name="chevLeft" size={17} />
                  </button>
                  {Array.from({ length: pages }, (_, p) => (
                    <button key={p} type="button" className={cx('pg', p === cur && 'on')} onClick={() => setPage(p)} aria-current={p === cur ? 'page' : undefined}>
                      {p + 1}
                    </button>
                  ))}
                  <button type="button" className="icon-btn sm" disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)} aria-label="Next page">
                    <Icon name="chevRight" size={17} />
                  </button>
                </div>
              </div>
            ) : filtered.length ? (
              <div className="pager">
                <span>
                  {filtered.length} contact{filtered.length === 1 ? '' : 's'} · {compact(sum(filtered.map((c) => c.value)))} in potential value
                </span>
              </div>
            ) : null}
          </Card>
        </div>
      ) : (
        <Companies key="companies" highlight={highlight} onPick={pickCompany} />
      )}
    </div>
  )
}
