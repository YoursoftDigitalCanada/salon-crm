import { type FormEvent, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ClientFilter, OPT_IN_CHANNELS, segmentCreateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Avatar, Card, Checkbox, Chip, CountUp, Empty, Icon, Menu, type MenuEntry, Modal, PageHead, SearchInput, Segmented, Select } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { cx } from '../../lib/format'
import { Confirm } from '../settings/common'
import { AddClient } from './ClientForm'
import { ExportClients } from './ExportClients'
import { ManageLabels } from './ManageLabels'
import { type Client, clientKeys, hueOf, useNav, type ListQuery, type Page, queryString, useClientCount, useSegments, useTags, type View, VIEWS, viewFilter } from './data'
import '../../styles/pages/contacts.css'
import './clients.css'

const PAGE_SIZE = 25
const SORTS = {
  name: { sort: 'name', dir: 'asc' },
  newest: { sort: 'createdAt', dir: 'desc' },
  lastVisit: { sort: 'lastVisitAt', dir: 'desc' },
  spend: { sort: 'totalSpent', dir: 'desc' },
  visits: { sort: 'visitsCount', dir: 'desc' },
} as const
type SortKey = keyof typeof SORTS

type Bulk = { action: 'tag' | 'untag'; tagId: string } | { action: 'optOut'; channel: (typeof OPT_IN_CHANNELS)[number] } | { action: 'delete' }

/** "3 days ago", "2 months ago" in the person's language. */
function useAgo() {
  const { i18n } = useTranslation()
  return useMemo(() => {
    const rtf = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' })
    return (iso: string, now = Date.now()) => {
      const days = Math.round((new Date(iso).getTime() - now) / 86_400_000)
      if (Math.abs(days) < 30) return rtf.format(days, 'day')
      if (Math.abs(days) < 365) return rtf.format(Math.round(days / 30), 'month')
      return rtf.format(Math.round(days / 365), 'year')
    }
  }, [i18n.resolvedLanguage])
}

function Kpis({ onPick, view }: { onPick: (v: View) => void; view: View }) {
  const { t } = useTranslation()
  const tiles: { id: View; icon: string; tone: string }[] = [
    { id: 'all', icon: 'users', tone: 'var(--accent)' },
    { id: 'new', icon: 'userPlus', tone: 'var(--green)' },
    { id: 'regulars', icon: 'heart', tone: 'var(--amber)' },
    { id: 'lapsed', icon: 'clock', tone: 'var(--red, #e5484d)' },
  ]
  return (
    <div className="ct-kpis cl-kpis">
      {tiles.map((k, i) => (
        <KpiTile key={k.id} {...k} i={i} on={view === k.id} label={t(`clients.kpi.${k.id}`)} note={t(`clients.kpi.${k.id}Note`)} onPick={() => onPick(k.id)} />
      ))}
    </div>
  )
}

function KpiTile({ id, icon, tone, i, on, label, note, onPick }: { id: View; icon: string; tone: string; i: number; on: boolean; label: string; note: string; onPick: () => void }) {
  const count = useClientCount(viewFilter(id))
  return (
    <Card className={cx('ct-kpi cl-kpi', on && 'on')} d={160 + i * 80} style={{ '--kc': tone } as React.CSSProperties}>
      <button type="button" className="cl-kpi-btn" onClick={onPick} aria-pressed={on} aria-label={`${label}: ${count.data ?? '…'}`} />
      <span className="ct-kpi-ic rv" style={{ '--i': 0 } as React.CSSProperties}>
        <Icon name={icon} size={19} stroke={2} />
      </span>
      <div>
        <small className="rv" style={{ '--i': 1 } as React.CSSProperties}>
          {label}
        </small>
        <strong className="rv" style={{ '--i': 2 } as React.CSSProperties}>
          {count.data === undefined ? '—' : <CountUp value={count.data} delay={i * 90} />}
        </strong>
        <em className="rv" style={{ '--i': 3 } as React.CSSProperties}>
          {note}
        </em>
      </div>
    </Card>
  )
}

function SaveSegment({ filter, onClose, onSaved }: { filter: ClientFilter; onClose: () => void; onSaved: (id: string) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<{ id: string }>('/segments', { body }),
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: clientKeys.segments })
      onSaved(s.id)
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = segmentCreateSchema.safeParse({ name, filter })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    save.mutate(p.data)
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t('clients.segments.saveTitle')}
      sub={t('clients.segments.saveSub')}
      icon="filter"
      width={440}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="save-segment" className="btn accent" disabled={save.isPending}>
            {t('clients.segments.save')}
          </button>
        </>
      }
    >
      <form id="save-segment" onSubmit={submit} noValidate>
        <TextField label={t('clients.segments.name')} value={name} onChange={(e) => setName(e.target.value)} error={errors.name ?? (save.error && !errors.name ? errorText(save.error) : undefined)} autoFocus />
      </form>
    </Modal>
  )
}

export default function ClientsPage() {
  const { t, i18n } = useTranslation()
  const { can, session } = useAuth()
  const { go, toast } = useNav()
  const errorText = useErrorText()
  const ago = useAgo()
  const qc = useQueryClient()
  const canEdit = can('clients.edit')
  const money = useMemo(
    () =>
      new Intl.NumberFormat(i18n.resolvedLanguage, {
        style: 'currency',
        currency: session?.tenant?.currency ?? 'INR',
        maximumFractionDigits: 0,
      }),
    [i18n.resolvedLanguage, session?.tenant?.currency],
  )

  const [typed, setTyped] = useState('')
  const [q, setQ] = useState('')
  const [view, setView] = useState<View>('all')
  const [segmentId, setSegmentId] = useState('')
  const [tagId, setTagId] = useState('')
  const [sort, setSort] = useState<SortKey>('name')
  const [page, setPage] = useState(1)
  const [sel, setSel] = useState<Set<string>>(() => new Set())
  const [allMatching, setAllMatching] = useState(false)
  const [adding, setAdding] = useState(false)
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [labels, setLabels] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  // Typing settles for a moment before the list is asked again.
  useEffect(() => {
    const h = window.setTimeout(() => {
      const next = typed.trim()
      if (next === q) return
      setQ(next)
      setPage(1)
      setSel(new Set())
      setAllMatching(false)
    }, 250)
    return () => window.clearTimeout(h)
  }, [typed, q])

  const filter: ClientFilter = useMemo(() => ({ ...viewFilter(view), ...(q ? { q } : {}), ...(tagId ? { tagIds: [tagId] } : {}) }), [view, q, tagId])
  const query: ListQuery = {
    ...filter,
    ...(segmentId ? { segmentId } : {}),
    ...SORTS[sort],
    page,
    limit: PAGE_SIZE,
  }
  const list = useQuery({
    queryKey: clientKeys.list(query),
    queryFn: () => api<Page<Client>>(`/clients${queryString(query)}`),
    placeholderData: keepPreviousData,
  })
  const tags = useTags()
  const segments = useSegments()
  const counts = useQueries({
    queries: VIEWS.map((v) => {
      const cq: ListQuery = { ...viewFilter(v), ...(segmentId ? { segmentId } : {}) }
      return {
        queryKey: clientKeys.count(cq),
        queryFn: () => api<Page<Client>>(`/clients${queryString({ ...cq, limit: 1 })}`).then((r) => r.total),
      }
    }),
  })
  const viewCounts = VIEWS.map((v, i) => ({ v, n: counts[i]?.data }))

  const rows = list.data?.data ?? []
  const total = list.data?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const allOn = rows.length > 0 && rows.every((r) => sel.has(r.id))
  const someOn = rows.some((r) => sel.has(r.id))
  const chosen = allMatching ? total : sel.size
  const filtered = Boolean(q || tagId || view !== 'all')
  // Selection belongs to the list as it is: a new search, filter or order starts it again.
  const reset =
    <T,>(fn: (v: T) => void) =>
    (v: T) => {
      fn(v)
      setPage(1)
      setSel(new Set())
      setAllMatching(false)
    }

  const bulk = useMutation({
    mutationFn: (b: Bulk) =>
      api<{ matched: number; affected: number }>('/clients/bulk', {
        body: allMatching ? { ...b, filter, expectedCount: total } : { ...b, ids: [...sel] },
      }),
    onSuccess: (r, b) => {
      void qc.invalidateQueries({ queryKey: clientKeys.all })
      setSel(new Set())
      setAllMatching(false)
      toast({
        title: t(`clients.bulk.done.${b.action}`, { count: r.affected }),
        icon: b.action === 'delete' ? 'trash' : 'check',
        tone: b.action === 'delete' ? 'danger' : undefined,
      })
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'COUNT_CHANGED') {
        void qc.invalidateQueries({ queryKey: clientKeys.all })
        toast({
          title: t('clients.bulk.changed'),
          body: t('clients.bulk.changedBody', { count: Number(err.details.matched ?? 0) }),
          icon: 'info',
          tone: 'danger',
        })
      } else toast({ title: errorText(err), icon: 'info', tone: 'danger' })
    },
  })

  const toggle = (id: string, on: boolean) => {
    setAllMatching(false)
    setSel((s) => {
      const next = new Set(s)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }
  const toggleAll = () => {
    setAllMatching(false)
    setSel((s) => {
      const next = new Set(s)
      rows.forEach((r) => (allOn ? next.delete(r.id) : next.add(r.id)))
      return next
    })
  }
  const deleteOne = (id: string) => {
    setAllMatching(false)
    setSel(new Set([id]))
    setConfirmDelete(true)
  }
  const clearFilters = () => {
    setTyped('')
    setQ('')
    setView('all')
    setTagId('')
    setSegmentId('')
    setPage(1)
    setSel(new Set())
    setAllMatching(false)
  }

  const tagOptions = [{ value: '', label: t('clients.allTags'), icon: 'tag' }, ...(tags.data ?? []).map((g) => ({ value: g.id, label: `${g.name} · ${g.clients ?? 0}` }))]
  const segmentOptions = [{ value: '', label: t('clients.segments.all'), icon: 'filter' }, ...(segments.data ?? []).map((s) => ({ value: s.id, label: `${s.name} · ${s.clients}` }))]
  const sortOptions = (Object.keys(SORTS) as SortKey[]).map((k) => ({
    value: k,
    label: t(`clients.sort.${k}`),
  }))
  // Segments filter on their own; bulk "everyone matching" can't combine a segment with a filter, so it's offered without one.
  const canPickAll = canEdit && !segmentId && allOn && total > rows.length && !allMatching

  return (
    <div className="contacts clients">
      <PageHead title={t('clients.title')} sub={t('clients.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('contacts', 'duplicates')}>
          <Icon name="layers" size={16} /> {t('clients.dupes.title')}
        </button>
        {canEdit ? (
          <button type="button" className="btn ghost" onClick={() => setLabels(true)}>
            <Icon name="tag" size={16} /> {t('clients.labels.button')}
          </button>
        ) : null}
        {canEdit ? (
          <button type="button" className="btn" onClick={() => go('contacts', 'import')}>
            <Icon name="upload" size={16} /> {t('clients.import.button')}
          </button>
        ) : null}
        {can('clients.export') ? (
          <button type="button" className="btn" onClick={() => setExporting(true)}>
            <Icon name="download" size={16} /> {t('clients.export.button')}
          </button>
        ) : null}
        {canEdit ? (
          <button type="button" className="btn accent" onClick={() => setAdding(true)}>
            <Icon name="userPlus" size={17} /> {t('clients.add.button')}
          </button>
        ) : null}
      </PageHead>

      <Kpis view={view} onPick={reset(setView)} />

      <Card className="ct-table-card" d={460}>
        <div className="toolbar rv" style={{ '--i': 0 } as React.CSSProperties}>
          <SearchInput value={typed} onChange={setTyped} placeholder={t('clients.search')} />
          <span className="grow" />
          <Select value={segmentId} onChange={reset(setSegmentId)} options={segmentOptions} label={t('clients.segments.label')} />
          <Select value={tagId} onChange={reset(setTagId)} options={tagOptions} label={t('clients.tagFilter')} />
          <Select value={sort} onChange={reset(setSort)} options={sortOptions} icon="sort" label={t('clients.sort.label')} align="end" />
        </div>
        <div className="ct-status cl-views rv" style={{ '--i': 1 } as React.CSSProperties}>
          <Segmented
            size="sm"
            label={t('clients.views')}
            value={view}
            onChange={reset(setView)}
            items={viewCounts.map(({ v, n }) => ({
              value: v,
              label: t(`clients.view.${v}`),
              count: n,
            }))}
          />
          {canEdit && filtered && !segmentId ? (
            <button type="button" className="btn sm ghost" onClick={() => setSaving(true)}>
              <Icon name="plus" size={15} /> {t('clients.segments.saveButton')}
            </button>
          ) : null}
        </div>

        {canEdit && chosen ? (
          <div className="bulkbar" role="region" aria-label={t('clients.bulk.label')}>
            <Checkbox
              checked
              mixed={!allOn}
              onChange={() => {
                setSel(new Set())
                setAllMatching(false)
              }}
              label={t('clients.bulk.clear')}
            />
            <span className="grow">
              {t('clients.bulk.selected', { count: chosen })}
              {canPickAll ? (
                <button type="button" className="link-btn" onClick={() => setAllMatching(true)}>
                  {t('clients.bulk.pickAll', { count: total })}
                </button>
              ) : null}
            </span>
            <Select
              value=""
              align="end"
              label={t('clients.bulk.tag')}
              onChange={(id) => id && bulk.mutate({ action: 'tag', tagId: id })}
              options={[{ value: '', label: t('clients.bulk.tag'), icon: 'tag' }, ...(tags.data ?? []).map((g) => ({ value: g.id, label: g.name }))]}
            />
            <Select
              value=""
              align="end"
              label={t('clients.bulk.untag')}
              onChange={(id) => id && bulk.mutate({ action: 'untag', tagId: id })}
              options={[{ value: '', label: t('clients.bulk.untag'), icon: 'close' }, ...(tags.data ?? []).map((g) => ({ value: g.id, label: g.name }))]}
            />
            <Select
              value=""
              align="end"
              label={t('clients.bulk.optOut')}
              onChange={(c) => c && bulk.mutate({ action: 'optOut', channel: c as (typeof OPT_IN_CHANNELS)[number] })}
              options={[{ value: '', label: t('clients.bulk.optOut'), icon: 'bell' }, ...OPT_IN_CHANNELS.map((c) => ({ value: c, label: t(`clients.channel.${c}`) }))]}
            />
            <button type="button" className="btn sm danger" onClick={() => setConfirmDelete(true)}>
              <Icon name="trash" size={15} /> {t('clients.bulk.delete')}
            </button>
          </div>
        ) : null}

        {list.isError ? (
          <Empty
            icon="info"
            title={errorText(list.error)}
            action={
              <button type="button" className="btn sm soft" onClick={() => void list.refetch()}>
                {t('common.tryAgain')}
              </button>
            }
          />
        ) : rows.length ? (
          <div className="table-wrap rv" style={{ '--i': 2 } as React.CSSProperties}>
            <table className="table ct-table cl-table">
              <thead>
                <tr>
                  {canEdit ? (
                    <th className="th-check">
                      <Checkbox checked={allOn} mixed={!allOn && someOn} onChange={toggleAll} label={t('clients.bulk.pickPage')} />
                    </th>
                  ) : null}
                  <th>{t('clients.col.name')}</th>
                  <th className="hide-sm">{t('clients.col.tags')}</th>
                  <th className="num">{t('clients.col.visits')}</th>
                  <th className="num hide-sm">{t('clients.col.spent')}</th>
                  <th className="hide-md">{t('clients.col.lastVisit')}</th>
                  <th aria-label={t('clients.col.actions')} />
                </tr>
              </thead>
              <tbody>
                {rows.map((c, i) => (
                  <tr key={c.id} className={cx('click', (allMatching || sel.has(c.id)) && 'sel')} style={{ '--i': i } as React.CSSProperties} onClick={() => go('contacts', c.id)}>
                    {canEdit ? (
                      <td onClick={(e) => e.stopPropagation()}>
                        <Checkbox checked={allMatching || sel.has(c.id)} onChange={(on) => toggle(c.id, on)} label={t('clients.bulk.pickOne', { name: c.name })} />
                      </td>
                    ) : null}
                    <td className="td-person">
                      <div className="person">
                        <Avatar name={c.name} hue={hueOf(c.id)} size={38} />
                        <div>
                          <strong>{c.name}</strong>
                          <small>{[c.phone, c.email].filter(Boolean).join(' · ') || t('clients.noContact')}</small>
                        </div>
                      </div>
                    </td>
                    <td className="hide-sm">
                      <span className="cl-tags">
                        {c.tags.slice(0, 3).map((g) => (
                          <Chip key={g.id}>{g.name}</Chip>
                        ))}
                        {c.tags.length > 3 ? <small className="muted">+{c.tags.length - 3}</small> : null}
                      </span>
                    </td>
                    <td className="num">{c.visitsCount}</td>
                    <td className="num hide-sm">{money.format(Number(c.totalSpent))}</td>
                    <td className="muted hide-md nowrap">{c.lastVisitAt ? ago(c.lastVisitAt) : t('clients.never')}</td>
                    <td className="td-menu" onClick={(e) => e.stopPropagation()}>
                      <Menu
                        label={t('clients.actionsFor', { name: c.name })}
                        items={[
                          {
                            label: t('clients.open'),
                            icon: 'eye',
                            run: () => go('contacts', c.id),
                          },
                          ...(canEdit
                            ? ([
                                'divider',
                                {
                                  label: t('clients.bulk.deleteOne'),
                                  icon: 'trash',
                                  tone: 'danger',
                                  run: () => deleteOne(c.id),
                                },
                              ] as MenuEntry[])
                            : []),
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : list.isPending ? (
          <div className="page-loader" aria-label={t('common.loading')}>
            <span />
            <span />
            <span />
          </div>
        ) : filtered || segmentId ? (
          <Empty
            icon="users"
            title={t('clients.emptyFiltered')}
            body={t('clients.emptyFilteredBody')}
            action={
              <button type="button" className="btn sm soft" onClick={clearFilters}>
                {t('clients.clearFilters')}
              </button>
            }
          />
        ) : (
          <Empty
            icon="users"
            title={t('clients.empty')}
            body={t('clients.emptyBody')}
            action={
              canEdit ? (
                <button type="button" className="btn sm accent" onClick={() => setAdding(true)}>
                  {t('clients.add.button')}
                </button>
              ) : undefined
            }
          />
        )}

        {total > 0 ? (
          <div className="pager">
            <span>
              {t('clients.showing', {
                from: (page - 1) * PAGE_SIZE + 1,
                to: Math.min(total, page * PAGE_SIZE),
                total,
              })}
            </span>
            {pages > 1 ? (
              <div className="pager-btns">
                <button type="button" className="icon-btn sm" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label={t('clients.prev')}>
                  <Icon name="chevLeft" size={17} />
                </button>
                <span className="cl-pageof">{t('clients.pageOf', { page, pages })}</span>
                <button type="button" className="icon-btn sm" disabled={page >= pages} onClick={() => setPage(page + 1)} aria-label={t('clients.next')}>
                  <Icon name="chevRight" size={17} />
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>

      {labels ? <ManageLabels onClose={() => setLabels(false)} /> : null}
      {exporting ? <ExportClients filter={filter} segmentId={segmentId || undefined} ids={allMatching ? null : sel.size ? [...sel] : null} matching={total} onClose={() => setExporting(false)} /> : null}
      {adding ? (
        <AddClient
          onClose={() => setAdding(false)}
          onOpen={(id) => {
            setAdding(false)
            go('contacts', id)
          }}
          onCreated={(c) => {
            setAdding(false)
            toast({ title: t('clients.add.done'), body: c.name, icon: 'check' })
            go('contacts', c.id)
          }}
        />
      ) : null}
      {saving ? (
        <SaveSegment
          filter={filter}
          onClose={() => setSaving(false)}
          onSaved={(id) => {
            setSaving(false)
            clearFilters()
            setSegmentId(id)
          }}
        />
      ) : null}
      {confirmDelete ? (
        <Confirm
          title={t('clients.bulk.deleteTitle', { count: chosen })}
          body={t('clients.bulk.deleteBody')}
          action={t('clients.bulk.delete')}
          run={() => bulk.mutateAsync({ action: 'delete' })}
          onClose={() => setConfirmDelete(false)}
        />
      ) : null}
    </div>
  )
}
