import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { purchaseOrderSchema, purchaseOrderUpdateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead } from '../../components/typed'
import { api } from '../../lib/api'
import { useBranches } from '../calendar/data'
import { useNav } from '../clients/data'
import { useMoney } from '../pos/money'
import { dayText, INVENTORY_KEY, PO_TONE, type PoStatus, type ProductList, type PurchaseOrder, type PurchaseOrderRow, useSuppliers, zodPaths } from './data'
import { SupplierModal } from './Suppliers'
import { InventoryTabs } from './Tabs'

const STATUSES: PoStatus[] = ['draft', 'ordered', 'partial', 'received', 'cancelled']

/** Purchase orders, newest first: what was ordered from whom, and whether it came in. */
export function OrdersPage() {
  const { t, i18n } = useTranslation()
  const { go } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const [status, setStatus] = useState<PoStatus | ''>('')
  const [adding, setAdding] = useState(false)
  const list = useQuery({
    queryKey: [...INVENTORY_KEY, 'orders', status],
    queryFn: () => api<{ data: PurchaseOrderRow[] }>(`/inventory/purchase-orders${status ? `?status=${status}` : ''}`).then((r) => r.data),
    placeholderData: keepPreviousData,
  })
  const rows = list.data ?? []

  return (
    <>
      <PageHead title={t('inventory.title')} sub={t('inventory.orders.sub')}>
        {can('inventory.manage') ? (
          <button type="button" className="btn accent" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('inventory.orders.new')}
          </button>
        ) : null}
      </PageHead>
      <InventoryTabs current="orders" />
      <Card className="inv-list" aria-label={t('inventory.tabs.orders')}>
        <div className="inv-filters">
          <span className="grow" />
          <select className="input sm" aria-label={t('inventory.orders.status')} value={status} onChange={(e) => setStatus(e.target.value as PoStatus | '')}>
            <option value="">{t('inventory.orders.allStatuses')}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`inventory.orders.statuses.${s}`)}
              </option>
            ))}
          </select>
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <div className="table-wrap">
            <table className="table inv-table">
              <thead>
                <tr>
                  <th>{t('inventory.orders.number')}</th>
                  <th>{t('inventory.orders.supplier')}</th>
                  <th>{t('inventory.orders.expected')}</th>
                  <th className="num">{t('inventory.orders.total')}</th>
                  <th>{t('inventory.col.status')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((o) => (
                  <tr key={o.id} className="click" data-testid="order-row" onClick={() => go('inventory', `orders/${o.id}`)}>
                    <td>
                      <button type="button" className="inv-name" onClick={() => go('inventory', `orders/${o.id}`)}>
                        {o.number}
                      </button>
                      <small className="muted">{t('inventory.orders.lines', { count: o.lines })}</small>
                    </td>
                    <td>{o.supplier?.name ?? '—'}</td>
                    <td className="muted">{o.expectedAt ? dayText(o.expectedAt, i18n.resolvedLanguage) : '—'}</td>
                    <td className="num">{money(o.total)}</td>
                    <td>
                      <Chip tone={PO_TONE[o.status]} dot>
                        {t(`inventory.orders.statuses.${o.status}`)}
                      </Chip>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="file" title={list.isSuccess ? (status ? t('inventory.orders.noneFound') : t('inventory.orders.none')) : t('common.loading')} body={list.isSuccess && !status ? t('inventory.orders.noneBody') : undefined} />
        )}
      </Card>
      {adding ? <OrderModal order={null} onClose={() => setAdding(false)} onSaved={(o) => go('inventory', `orders/${o.id}`)} /> : null}
    </>
  )
}

interface Line {
  key: number
  productId: string
  qty: string
  unitCost: string
}
let nextKey = 1

/** A new order (a draft) or a change to a draft: the supplier, where it's delivered, and what's on it. */
export function OrderModal({ order, onClose, onSaved }: { order: PurchaseOrder | null; onClose: () => void; onSaved?: (o: PurchaseOrder) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const money = useMoney()
  const qc = useQueryClient()
  const suppliers = useSuppliers()
  const branches = (useBranches().data ?? []).filter((b) => (b as { isActive?: boolean }).isActive !== false)
  const products = useQuery({ queryKey: [...INVENTORY_KEY, 'products', 'order'], queryFn: () => api<ProductList>('/inventory/products?limit=200').then((r) => r.data) })
  const [supplierId, setSupplierId] = useState(order?.supplier?.id ?? '')
  const [branchId, setBranchId] = useState('')
  const [expectedAt, setExpectedAt] = useState(order?.expectedAt ?? '')
  const [note, setNote] = useState(order?.note ?? '')
  const [lines, setLines] = useState<Line[]>(() =>
    order ? order.items.map((i) => ({ key: nextKey++, productId: i.product.id, qty: i.qty, unitCost: i.unitCost })) : [{ key: nextKey++, productId: '', qty: '', unitCost: '' }],
  )
  const [addingSupplier, setAddingSupplier] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const setLine = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  const total = lines.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.unitCost) || 0), 0)
  const save = useMutation({
    mutationFn: (body: unknown) => (order ? api<PurchaseOrder>(`/inventory/purchase-orders/${order.id}`, { method: 'PATCH', body }) : api<PurchaseOrder>('/inventory/purchase-orders', { body })),
    onSuccess: (o) => {
      void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
      toast({ title: t(order ? 'inventory.orders.saved' : 'inventory.orders.created', { number: o.number }), icon: 'file' })
      onClose()
      onSaved?.(o)
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const body = {
      supplierId,
      ...(!order && branchId ? { branchId } : {}),
      expectedAt,
      note,
      items: lines.map((l) => ({ productId: l.productId, qty: l.qty, unitCost: l.unitCost.trim() || '0' })),
    }
    const p = (order ? purchaseOrderUpdateSchema : purchaseOrderSchema).safeParse(body)
    if (!p.success) return setErrors(zodPaths(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = order ? order.number : t('inventory.orders.new')
  const chosen = new Set(lines.map((l) => l.productId))

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      sub={t('inventory.orders.formSub')}
      icon="file"
      width={760}
      footer={
        <>
          <strong data-testid="order-total">{t('inventory.orders.totalIs', { total: money(total.toFixed(2)) })}</strong>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="order-form" className="btn accent" disabled={save.isPending}>
            {order ? t('settings.saveChanges') : t('inventory.orders.create')}
          </button>
        </>
      }
    >
      <form id="order-form" className="form" onSubmit={submit} noValidate aria-label={title}>
        <div className="field-row">
          <label className="field">
            <span className="field-label">{t('inventory.orders.supplier')}</span>
            <select className="input" aria-label={t('inventory.orders.supplier')} value={supplierId} onChange={(e) => (e.target.value === '+' ? setAddingSupplier(true) : setSupplierId(e.target.value))} aria-invalid={errors.supplierId ? true : undefined}>
              <option value="">{t('inventory.orders.pickSupplier')}</option>
              {(suppliers.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              <option value="+">{t('inventory.suppliers.new')}…</option>
            </select>
            {errors.supplierId ? <small className="field-error">{errors.supplierId}</small> : null}
          </label>
          {!order && branches.length > 1 ? (
            <label className="field">
              <span className="field-label">{t('inventory.orders.deliverTo')}</span>
              <select className="input" aria-label={t('inventory.orders.deliverTo')} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">{t('inventory.orders.mainBranch')}</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <TextField label={t('inventory.orders.expected')} type="date" value={expectedAt} onChange={(e) => setExpectedAt(e.target.value)} error={errors.expectedAt} />
        </div>
        <fieldset className="inv-lines" aria-label={t('inventory.orders.items')}>
          <legend className="field-label">{t('inventory.orders.items')}</legend>
          {lines.map((l, i) => {
            const n = i + 1
            return (
              <div key={l.key} className="inv-line" role="group" aria-label={t('inventory.orders.line', { n })}>
                <select
                  className="input"
                  aria-label={t('inventory.orders.product', { n })}
                  value={l.productId}
                  aria-invalid={errors[`items.${i}.productId`] ? true : undefined}
                  onChange={(e) => {
                    const p = products.data?.find((x) => x.id === e.target.value)
                    setLine(l.key, { productId: e.target.value, ...(p && !l.unitCost ? { unitCost: Number(p.costPrice) ? p.costPrice : '' } : {}) })
                  }}
                >
                  <option value="">{t('inventory.orders.pickProduct')}</option>
                  {(products.data ?? [])
                    .filter((p) => p.id === l.productId || !chosen.has(p.id))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {[p.name, p.brand].filter(Boolean).join(' · ')}
                      </option>
                    ))}
                </select>
                <input className="input" inputMode="decimal" placeholder="0" aria-label={t('inventory.orders.qty', { n })} value={l.qty} onChange={(e) => setLine(l.key, { qty: e.target.value })} aria-invalid={errors[`items.${i}.qty`] ? true : undefined} />
                <input className="input" inputMode="decimal" placeholder="0.00" aria-label={t('inventory.orders.cost', { n })} value={l.unitCost} onChange={(e) => setLine(l.key, { unitCost: e.target.value })} aria-invalid={errors[`items.${i}.unitCost`] ? true : undefined} />
                <button type="button" className="btn sm ghost" aria-label={t('inventory.orders.removeLine', { n })} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                  <Icon name="close" size={14} />
                </button>
                {['productId', 'qty', 'unitCost'].map((f) =>
                  errors[`items.${i}.${f}`] ? (
                    <small key={f} className="field-error">
                      {t('inventory.orders.lineError', { n, error: errors[`items.${i}.${f}`] })}
                    </small>
                  ) : null,
                )}
              </div>
            )
          })}
          {errors.items ? <small className="field-error">{errors.items}</small> : null}
          <button type="button" className="btn sm ghost" disabled={lines.length >= 100} onClick={() => setLines((ls) => [...ls, { key: nextKey++, productId: '', qty: '', unitCost: '' }])}>
            <Icon name="plus" size={14} /> {t('inventory.orders.addLine')}
          </button>
        </fieldset>
        <TextField label={t('inventory.orders.note')} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} error={errors.note} />
        {failure ? <Alert tone="error">{failure}</Alert> : null}
      </form>
      {addingSupplier ? <SupplierModal supplier={null} onClose={() => setAddingSupplier(false)} onSaved={(s) => setSupplierId(s.id)} /> : null}
    </Modal>
  )
}
