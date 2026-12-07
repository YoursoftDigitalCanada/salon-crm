import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { poReceiveSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, PageHead } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { useMoney } from '../pos/money'
import { Confirm } from '../settings/common'
import { dayText, INVENTORY_KEY, PO_TONE, type PurchaseOrder, qtyOf, zodPaths } from './data'
import { OrderModal } from './Orders'

/** One purchase order: its lines and what came in of each; a draft is changed and sent, an order sent is received or cancelled. */
export function OrderPage({ id }: { id: string }) {
  const { t, i18n } = useTranslation()
  const { go, toast } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const canManage = can('inventory.manage')
  const [editing, setEditing] = useState(false)
  const [asking, setAsking] = useState<'delete' | 'cancel' | null>(null)
  const order = useQuery({ queryKey: [...INVENTORY_KEY, 'order', id], queryFn: () => api<PurchaseOrder>(`/inventory/purchase-orders/${id}`), retry: false })
  const send = useMutation({
    mutationFn: () => api<PurchaseOrder>(`/inventory/purchase-orders/${id}/order`, { method: 'POST' }),
    onSuccess: (o) => (void qc.invalidateQueries({ queryKey: INVENTORY_KEY }), toast({ title: t('inventory.orders.sent', { number: o.number }), icon: 'send' })),
  })
  const o = order.data
  const back = (
    <button type="button" className="btn ghost" onClick={() => go('inventory', 'orders')}>
      <Icon name="arrowLeft" size={16} /> {t('inventory.tabs.orders')}
    </button>
  )

  if (!o)
    return (
      <>
        <PageHead title={t('inventory.title')}>{back}</PageHead>
        {order.error ? <Alert tone="error">{errorText(order.error)}</Alert> : <Empty icon="file" title={t('common.loading')} />}
      </>
    )

  const open = o.status === 'ordered' || o.status === 'partial'
  const facts: [string, string][] = [
    [t('inventory.orders.supplier'), [o.supplier?.name, o.supplier?.phone, o.supplier?.email].filter(Boolean).join(' · ') || '—'],
    [t('inventory.orders.deliverTo'), o.branch.name],
    [t('inventory.orders.expected'), o.expectedAt ? dayText(o.expectedAt, i18n.resolvedLanguage) : '—'],
  ]
  // When it was sent and came in: the salon's day, not UTC's.
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso))
  if (o.orderedAt) facts.push([t('inventory.orders.orderedAt'), when(o.orderedAt)])
  if (o.receivedAt) facts.push([t('inventory.orders.receivedAt'), when(o.receivedAt)])
  if (o.note) facts.push([t('inventory.orders.note'), o.note])

  return (
    <>
      <PageHead title={o.number} sub={o.supplier?.name}>
        {back}
        {canManage && o.status === 'draft' ? (
          <>
            <button type="button" className="btn ghost pos-danger-text" onClick={() => setAsking('delete')}>
              <Icon name="trash" size={16} /> {t('inventory.delete')}
            </button>
            <button type="button" className="btn ghost" onClick={() => setEditing(true)}>
              <Icon name="edit" size={16} /> {t('inventory.edit')}
            </button>
            <button type="button" className="btn accent" disabled={send.isPending} onClick={() => send.mutate()}>
              <Icon name="send" size={16} /> {t('inventory.orders.send')}
            </button>
          </>
        ) : null}
        {canManage && open ? (
          <button type="button" className="btn ghost pos-danger-text" onClick={() => setAsking('cancel')}>
            <Icon name="close" size={16} /> {t('inventory.orders.cancel')}
          </button>
        ) : null}
      </PageHead>
      {send.error ? <Alert tone="error">{errorText(send.error)}</Alert> : null}
      <div className="inv-grid">
        <div className="inv-side">
          <Card className="inv-card" aria-label={t('inventory.orders.details')}>
            <h3>
              <Chip tone={PO_TONE[o.status]} dot>
                {t(`inventory.orders.statuses.${o.status}`)}
              </Chip>
            </h3>
            <dl className="inv-facts">
              {facts.map(([k, v]) => (
                <div key={k} className="inv-fact">
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            {o.status === 'draft' ? <Alert tone="info">{t('inventory.orders.draftNote')}</Alert> : null}
          </Card>
          {canManage && open ? <Receive order={o} /> : null}
        </div>
        <Card className="inv-card" aria-label={t('inventory.orders.items')}>
          <h3>{t('inventory.orders.items')}</h3>
          <div className="table-wrap">
            <table className="table inv-table">
              <thead>
                <tr>
                  <th>{t('inventory.col.name')}</th>
                  <th className="num">{t('inventory.orders.ordered')}</th>
                  <th className="num">{t('inventory.orders.received')}</th>
                  <th className="num">{t('inventory.orders.unitCost')}</th>
                  <th className="num">{t('inventory.orders.total')}</th>
                </tr>
              </thead>
              <tbody>
                {o.items.map((it) => (
                  <tr key={it.id} data-testid="order-line" aria-label={it.product.name}>
                    <td>
                      <button type="button" className="inv-name" onClick={() => go('inventory', it.product.id)}>
                        {it.product.name}
                      </button>
                      <small className="muted">{[it.product.brand, it.product.sku].filter(Boolean).join(' · ')}</small>
                    </td>
                    <td className="num">{qtyOf(it.qty, it.product.unit)}</td>
                    <td className="num" data-testid="received">
                      {it.received}
                    </td>
                    <td className="num muted">{money(it.unitCost)}</td>
                    <td className="num">{money(it.total)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={4}>{t('inventory.orders.total')}</td>
                  <td className="num" data-testid="po-total">
                    <strong>{money(o.total)}</strong>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </Card>
      </div>
      {editing ? <OrderModal order={o} onClose={() => setEditing(false)} /> : null}
      {asking ? (
        <Confirm
          title={t(asking === 'delete' ? 'inventory.orders.deleteTitle' : 'inventory.orders.cancelTitle', { number: o.number })}
          body={t(asking === 'delete' ? 'inventory.orders.deleteBody' : 'inventory.orders.cancelBody')}
          action={t(asking === 'delete' ? 'inventory.delete' : 'inventory.orders.cancel')}
          run={async () => {
            if (asking === 'delete') {
              await api(`/inventory/purchase-orders/${o.id}`, { method: 'DELETE' })
              go('inventory', 'orders')
            } else await api(`/inventory/purchase-orders/${o.id}/cancel`, { method: 'POST' })
            void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
            toast({ title: t(asking === 'delete' ? 'inventory.orders.deleted' : 'inventory.orders.cancelled', { number: o.number }), icon: 'file' })
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </>
  )
}

/** What came in of each line; empty means none of it this time. */
function Receive({ order }: { order: PurchaseOrder }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const left = order.items.filter((it) => Number(it.left) > 0)
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(left.map((it) => [it.id, it.left])))
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const sent = left.filter((it) => (qty[it.id] ?? '').trim() !== '')
  const save = useMutation({
    mutationFn: (body: unknown) => api<PurchaseOrder>(`/inventory/purchase-orders/${order.id}/receive`, { body }),
    onSuccess: (o) => {
      void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
      toast({ title: t(o.status === 'received' ? 'inventory.orders.allIn' : 'inventory.orders.partIn', { number: o.number }), icon: 'archive' })
      setQty(Object.fromEntries(o.items.filter((it) => Number(it.left) > 0).map((it) => [it.id, it.left])))
      setNote('')
    },
    onError: (err) => setErrors(byLine(apiFields(err))),
  })
  // Errors come back per position in what was sent ("items.0.qty"); show them on that line.
  const byLine = (f: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(f).map(([k, v]) => {
        const m = /^items\.(\d+)\./.exec(k)
        const line = m ? sent[Number(m[1])] : undefined
        return [line ? line.id : k, v]
      }),
    )
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = poReceiveSchema.safeParse({ items: sent.map((it) => ({ itemId: it.id, qty: qty[it.id] })), note })
    if (!p.success) return setErrors(byLine(zodPaths(p.error.issues)))
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null

  return (
    <Card className="inv-card" aria-label={t('inventory.orders.receive')}>
      <h3>{t('inventory.orders.receive')}</h3>
      <form className="form" onSubmit={submit} noValidate aria-label={t('inventory.orders.receive')}>
        <p className="muted">{t('inventory.orders.receiveHint')}</p>
        {left.map((it) => (
          <TextField
            key={it.id}
            label={t('inventory.orders.cameIn', { name: it.product.name, unit: it.product.unit })}
            hint={t('inventory.orders.left', { qty: qtyOf(it.left, it.product.unit) })}
            inputMode="decimal"
            value={qty[it.id] ?? ''}
            onChange={(e) => setQty((q) => ({ ...q, [it.id]: e.target.value }))}
            error={errors[it.id]}
          />
        ))}
        {errors.items ? <small className="field-error">{errors.items}</small> : null}
        <TextField label={t('inventory.move.note')} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} error={errors.note} />
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <button type="submit" className="btn accent" disabled={save.isPending}>
          {t('inventory.orders.receiveSave')}
        </button>
      </form>
    </Card>
  )
}
