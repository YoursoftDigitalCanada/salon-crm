import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { qtySchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead, SearchInput } from '../../components/typed'
import { api } from '../../lib/api'
import { useBranches } from '../calendar/data'
import { useNav } from '../clients/data'
import { useMoney } from '../pos/money'
import { Confirm } from '../settings/common'
import { type Category, CATEGORIES_KEY, COUNT_TONE, INVENTORY_KEY, type StockCount, type StockCountRow } from './data'
import { InventoryTabs } from './Tabs'

const when = (iso: string, lang?: string) => new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))

/** Stock counts, newest first: where, what was counted, and what it found. */
export function CountsPage() {
  const { t, i18n } = useTranslation()
  const { go } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const [starting, setStarting] = useState(false)
  const list = useQuery({
    queryKey: [...INVENTORY_KEY, 'counts'],
    queryFn: () => api<{ data: StockCountRow[] }>('/inventory/stocktakes').then((r) => r.data),
    placeholderData: keepPreviousData,
  })
  const rows = list.data ?? []

  return (
    <>
      <PageHead title={t('inventory.title')} sub={t('inventory.counts.sub')}>
        {can('inventory.manage') ? (
          <button type="button" className="btn accent" onClick={() => setStarting(true)}>
            <Icon name="plus" size={16} /> {t('inventory.counts.start')}
          </button>
        ) : null}
      </PageHead>
      <InventoryTabs current="counts" />
      <Card className="inv-list" aria-label={t('inventory.tabs.counts')}>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <div className="table-wrap">
            <table className="table inv-table">
              <thead>
                <tr>
                  <th>{t('inventory.counts.started')}</th>
                  <th>{t('inventory.branch')}</th>
                  <th className="num">{t('inventory.counts.countedCol')}</th>
                  <th className="num">{t('inventory.counts.differences')}</th>
                  <th className="num">{t('inventory.counts.value')}</th>
                  <th>{t('inventory.col.status')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id} className="click" data-testid="count-row" onClick={() => go('inventory', `counts/${c.id}`)}>
                    <td>
                      <button type="button" className="inv-name" onClick={() => go('inventory', `counts/${c.id}`)}>
                        {when(c.startedAt, i18n.resolvedLanguage)}
                      </button>
                      <small className="muted">{[c.category?.name ?? t('inventory.counts.allProducts'), c.startedBy].filter(Boolean).join(' · ')}</small>
                    </td>
                    <td>{c.branch.name}</td>
                    <td className="num">{t('inventory.counts.ofLines', { counted: c.counted, lines: c.lines })}</td>
                    <td className="num">{c.differences}</td>
                    <td className="num">{money(c.value)}</td>
                    <td>
                      <Chip tone={COUNT_TONE[c.status]} dot>
                        {t(`inventory.counts.statuses.${c.status}`)}
                      </Chip>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="list" title={list.isSuccess ? t('inventory.counts.none') : t('common.loading')} body={list.isSuccess ? t('inventory.counts.noneBody') : undefined} />
        )}
      </Card>
      {starting ? <StartCount onClose={() => setStarting(false)} onStarted={(c) => go('inventory', `counts/${c.id}`)} /> : null}
    </>
  )
}

/** Start a count: at which branch, of everything or one category. */
function StartCount({ onClose, onStarted }: { onClose: () => void; onStarted: (c: StockCount) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const branches = (useBranches().data ?? []).filter((b) => (b as { isActive?: boolean }).isActive !== false)
  const categories = useQuery({ queryKey: CATEGORIES_KEY, queryFn: () => api<{ data: Category[] }>('/inventory/categories').then((r) => r.data) })
  const [branchId, setBranchId] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const start = useMutation({
    mutationFn: () => api<StockCount>('/inventory/stocktakes', { body: { ...(branchId ? { branchId } : {}), ...(categoryId ? { categoryId } : {}) } }),
    onSuccess: (c) => (void qc.invalidateQueries({ queryKey: INVENTORY_KEY }), onClose(), onStarted(c)),
  })
  return (
    <Modal
      open
      onClose={onClose}
      title={t('inventory.counts.start')}
      sub={t('inventory.counts.startSub')}
      icon="list"
      width={480}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={start.isPending} onClick={() => start.mutate()}>
            {t('inventory.counts.startGo')}
          </button>
        </>
      }
    >
      <div className="form">
        {branches.length > 1 ? (
          <label className="field">
            <span className="field-label">{t('inventory.branch')}</span>
            <select className="input" aria-label={t('inventory.branch')} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">{t('inventory.orders.mainBranch')}</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="field">
          <span className="field-label">{t('inventory.counts.what')}</span>
          <select className="input" aria-label={t('inventory.counts.what')} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">{t('inventory.counts.allProducts')}</option>
            {(categories.data ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        {start.error ? <Alert tone="error">{errorText(start.error)}</Alert> : null}
      </div>
    </Modal>
  )
}

/**
 * One count. Open: the shelf is gone through and each count typed in (searching by name, SKU or barcode); counts are
 * saved as you go and can be changed; completing puts stock right. Closed: what was found.
 */
export function CountPage({ id }: { id: string }) {
  const { t, i18n } = useTranslation()
  const { go, toast } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const count = useQuery({ queryKey: [...INVENTORY_KEY, 'count', id], queryFn: () => api<StockCount>(`/inventory/stocktakes/${id}`), retry: false })
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [bad, setBad] = useState<Record<string, string>>({})
  const [search, setSearch] = useState('')
  const [asking, setAsking] = useState<'complete' | 'cancel' | null>(null)
  const c = count.data
  const editable = Boolean(c && c.status === 'open' && can('inventory.manage'))
  const dirty = Object.keys(draft).length > 0

  const save = useMutation({
    mutationFn: (items: { itemId: string; counted: string | null }[]) => api<StockCount>(`/inventory/stocktakes/${id}`, { method: 'PATCH', body: { items } }),
    onSuccess: (next) => {
      qc.setQueryData([...INVENTORY_KEY, 'count', id], next)
      setDraft({})
    },
  })
  /** Check what was typed; send it. Returns false when a count isn't a number. */
  const flush = async () => {
    const errs: Record<string, string> = {}
    const items = Object.entries(draft).map(([itemId, v]) => {
      if (v.trim() === '') return { itemId, counted: null }
      const p = qtySchema.safeParse(v)
      if (!p.success) errs[itemId] = p.error.issues[0]!.message
      return { itemId, counted: p.success ? p.data : null }
    })
    setBad(errs)
    if (Object.keys(errs).length) return false
    if (items.length) await save.mutateAsync(items)
    return true
  }

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    const items = c?.items ?? []
    if (!q) return items
    return items.filter((it) => [it.product.name, it.product.brand, it.product.sku, it.product.barcode].some((x) => x?.toLowerCase().includes(q)))
  }, [c, search])

  const back = (
    <button type="button" className="btn ghost" onClick={() => go('inventory', 'counts')}>
      <Icon name="arrowLeft" size={16} /> {t('inventory.tabs.counts')}
    </button>
  )
  if (!c)
    return (
      <>
        <PageHead title={t('inventory.title')}>{back}</PageHead>
        {count.error ? <Alert tone="error">{errorText(count.error)}</Alert> : <Empty icon="list" title={t('common.loading')} />}
      </>
    )

  const valueOf = (key: string, fallback: string | null) => (key in draft ? draft[key]! : (fallback ?? ''))

  return (
    <>
      <PageHead title={t('inventory.counts.title', { branch: c.branch.name })} sub={[c.category?.name ?? t('inventory.counts.allProducts'), when(c.startedAt, i18n.resolvedLanguage), c.startedBy].filter(Boolean).join(' · ')}>
        {back}
        {editable ? (
          <>
            <button type="button" className="btn ghost pos-danger-text" onClick={() => setAsking('cancel')}>
              <Icon name="close" size={16} /> {t('inventory.counts.cancel')}
            </button>
            <button type="button" className="btn ghost" disabled={!dirty || save.isPending} onClick={() => void flush()}>
              {t('inventory.counts.save')}
            </button>
            <button
              type="button"
              className="btn accent"
              onClick={async () => {
                if (await flush()) setAsking('complete')
              }}
            >
              <Icon name="check" size={16} /> {t('inventory.counts.complete')}
            </button>
          </>
        ) : null}
      </PageHead>
      <Card className="inv-list" aria-label={t('inventory.counts.sheet')}>
        <div className="inv-filters">
          <SearchInput value={search} onChange={setSearch} placeholder={t('inventory.search')} />
          <Chip tone={COUNT_TONE[c.status]} dot>
            {t(`inventory.counts.statuses.${c.status}`)}
          </Chip>
          <span className="muted" data-testid="count-summary">
            {t('inventory.counts.summary', { counted: c.counted, lines: c.lines, differences: c.differences, value: money(c.value) })}
          </span>
        </div>
        {c.status === 'open' ? <Alert tone="info">{t('inventory.counts.howTo')}</Alert> : null}
        {save.error ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
        <div className="table-wrap">
          <table className="table inv-table">
            <thead>
              <tr>
                <th>{t('inventory.col.name')}</th>
                <th className="num">{t('inventory.counts.books')}</th>
                <th className="num">{t('inventory.counts.counted')}</th>
                <th className="num">{t('inventory.counts.difference')}</th>
                <th className="num">{t('inventory.counts.value')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((it) => (
                <tr key={it.id} data-testid="count-line" aria-label={it.product.name}>
                  <td>
                    <strong>{it.product.name}</strong>
                    <small className="muted">{[it.product.brand, it.product.sku, it.product.barcode].filter(Boolean).join(' · ')}</small>
                  </td>
                  <td className="num">
                    {it.expected} {it.product.unit}
                  </td>
                  <td className="num">
                    {editable ? (
                      <>
                        <input
                          className={bad[it.id] ? 'input sm inv-count invalid' : 'input sm inv-count'}
                          inputMode="decimal"
                          aria-label={t('inventory.counts.countOf', { name: it.product.name })}
                          aria-invalid={bad[it.id] ? true : undefined}
                          value={valueOf(it.id, it.counted)}
                          onChange={(e) => setDraft((d) => ({ ...d, [it.id]: e.target.value }))}
                        />
                        {bad[it.id] ? <small className="field-error">{bad[it.id]}</small> : null}
                      </>
                    ) : (
                      (it.counted ?? '—')
                    )}
                  </td>
                  <td className={it.difference && it.difference !== '0' ? `num inv-qty ${it.difference.startsWith('-') ? 'out' : 'in'}` : 'num muted'} data-testid="difference">
                    {it.difference === null ? '—' : Number(it.difference) > 0 ? `+${it.difference}` : it.difference}
                  </td>
                  <td className="num muted">{it.value && it.value !== '0.00' ? money(it.value) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!shown.length ? <Empty icon="search" title={t('inventory.noneFound')} /> : null}
      </Card>
      {asking ? (
        <Confirm
          title={t(asking === 'complete' ? 'inventory.counts.completeTitle' : 'inventory.counts.cancelTitle')}
          body={asking === 'complete' ? t('inventory.counts.completeBody', { counted: c.counted, differences: c.differences }) : t('inventory.counts.cancelBody')}
          action={t(asking === 'complete' ? 'inventory.counts.complete' : 'inventory.counts.cancel')}
          run={async () => {
            const done = await api<StockCount>(`/inventory/stocktakes/${id}/${asking}`, { method: 'POST' })
            qc.setQueryData([...INVENTORY_KEY, 'count', id], done)
            void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
            toast({ title: t(asking === 'complete' ? 'inventory.counts.completed' : 'inventory.counts.cancelled'), icon: 'list' })
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </>
  )
}
