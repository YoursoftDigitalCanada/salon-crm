import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MOVEMENT_KINDS, stockMovementSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, Chip, Empty, Icon, PageHead, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { useMoney } from '../pos/money'
import { Confirm } from '../settings/common'
import { INVENTORY_KEY, type Movement, type ProductDetail, qtyOf, STATUS_TONE } from './data'
import { ProductModal } from './ProductModal'

type Kind = (typeof MOVEMENT_KINDS)[number]

/** One product: its details, stock at each branch, stock in and out by hand, and every movement of it. */
export function ProductPage({ id }: { id: string }) {
  const { t } = useTranslation()
  const { go, toast } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const canManage = can('inventory.manage')
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const product = useQuery({ queryKey: [...INVENTORY_KEY, 'product', id], queryFn: () => api<ProductDetail>(`/inventory/products/${id}`), retry: false })
  const p = product.data

  if (!p)
    return (
      <>
        <PageHead title={t('inventory.title')}>
          <button type="button" className="btn ghost" onClick={() => go('inventory')}>
            <Icon name="arrowLeft" size={16} /> {t('inventory.back')}
          </button>
        </PageHead>
        {product.error ? <Alert tone="error">{errorText(product.error)}</Alert> : <Empty icon="archive" title={t('common.loading')} />}
      </>
    )

  return (
    <>
      <PageHead title={p.name} sub={[p.brand, p.category?.name, p.sku ? `${t('inventory.f.sku')} ${p.sku}` : null].filter(Boolean).join(' · ') || undefined}>
        <button type="button" className="btn ghost" onClick={() => go('inventory')}>
          <Icon name="arrowLeft" size={16} /> {t('inventory.back')}
        </button>
        {canManage ? (
          <>
            <button type="button" className="btn ghost pos-danger-text" onClick={() => setDeleting(true)}>
              <Icon name="trash" size={16} /> {t('inventory.delete')}
            </button>
            <button type="button" className="btn accent" onClick={() => setEditing(true)}>
              <Icon name="edit" size={16} /> {t('inventory.edit')}
            </button>
          </>
        ) : null}
      </PageHead>
      <div className="inv-grid">
        <div className="inv-side">
          <Card className="inv-card" aria-label={t('inventory.stockTitle')}>
            <h3>{t('inventory.stockTitle')}</h3>
            <ul className="inv-stock" aria-label={t('inventory.stockTitle')}>
              {p.stock.map((s) => (
                <li key={s.branchId} aria-label={s.branchName} data-testid="branch-stock">
                  <span className="grow">{s.branchName}</span>
                  <strong>{qtyOf(s.qty, p.unit)}</strong>
                  <Chip tone={STATUS_TONE[s.status]} dot>
                    {t(`inventory.status.${s.status}`)}
                  </Chip>
                </li>
              ))}
            </ul>
            <dl className="inv-facts">
              <dt>{t('inventory.f.price')}</dt>
              <dd>{p.isRetail ? money(p.sellPrice) : t('inventory.salonUse')}</dd>
              <dt>{t('inventory.f.cost')}</dt>
              <dd>{money(p.costPrice)}</dd>
              <dt>{t('inventory.f.threshold')}</dt>
              <dd>{p.lowStockThreshold ? qtyOf(String(p.lowStockThreshold), p.unit) : t('inventory.never')}</dd>
              <dt>{t('inventory.f.barcode')}</dt>
              <dd>{p.barcode ?? '—'}</dd>
              <dt>{t('inventory.f.use')}</dt>
              <dd>{[p.isRetail ? t('inventory.f.retail') : null, p.isProfessional ? t('inventory.f.professional') : null].filter(Boolean).join(', ')}</dd>
            </dl>
            {p.isActive ? null : <Alert tone="info">{t('inventory.inactiveNote')}</Alert>}
          </Card>
          {canManage ? <StockChange product={p} /> : null}
        </div>
        <Ledger product={p} />
      </div>
      {editing ? <ProductModal product={p} onClose={() => setEditing(false)} /> : null}
      {deleting ? (
        <Confirm
          title={t('inventory.deleteTitle', { name: p.name })}
          body={t('inventory.deleteBody')}
          action={t('inventory.delete')}
          run={async () => {
            await api(`/inventory/products/${p.id}`, { method: 'DELETE' })
            void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
            toast({ title: t('inventory.deleted', { name: p.name }), icon: 'trash' })
            go('inventory')
          }}
          onClose={() => setDeleting(false)}
        />
      ) : null}
    </>
  )
}

/** Stock in and out by hand: received, used in the salon, counted, or moved to another branch. */
function StockChange({ product }: { product: ProductDetail }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const branches = product.stock
  const [kind, setKind] = useState<Kind>('receive')
  const [branchId, setBranchId] = useState(branches[0]?.branchId ?? '')
  const [toBranchId, setToBranchId] = useState(branches[1]?.branchId ?? '')
  const [qty, setQty] = useState('')
  const [unitCost, setUnitCost] = useState('')
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<ProductDetail>('/inventory/movements', { body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
      toast({ title: t(`inventory.move.done.${kind}`), icon: 'archive' })
      setQty('')
      setUnitCost('')
      setNote('')
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const body = {
      productId: product.id,
      kind,
      branchId,
      qty,
      ...(kind === 'transfer' ? { toBranchId } : {}),
      ...(kind === 'receive' && unitCost.trim() ? { unitCost } : {}),
      note,
    }
    const p = stockMovementSchema.safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const kinds = MOVEMENT_KINDS.filter((k) => k !== 'transfer' || branches.length > 1)
  const here = branches.find((b) => b.branchId === branchId)
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null

  return (
    <Card className="inv-card" aria-label={t('inventory.move.title')}>
      <h3>{t('inventory.move.title')}</h3>
      <form className="form" onSubmit={submit} noValidate aria-label={t('inventory.move.title')}>
        <Segmented label={t('inventory.move.kind')} size="sm" value={kind} onChange={(k) => (setKind(k), setErrors({}))} items={kinds.map((k) => ({ value: k, label: t(`inventory.move.kinds.${k}`) }))} />
        {branches.length > 1 ? (
          <div className="field-row">
            <label className="field">
              <span className="field-label">{t(kind === 'transfer' ? 'inventory.move.from' : 'inventory.branch')}</span>
              <select className="input" aria-label={t(kind === 'transfer' ? 'inventory.move.from' : 'inventory.branch')} value={branchId} onChange={(e) => (setBranchId(e.target.value), e.target.value === toBranchId && setToBranchId(branches.find((b) => b.branchId !== e.target.value)?.branchId ?? ''))}>
                {branches.map((b) => (
                  <option key={b.branchId} value={b.branchId}>
                    {b.branchName}
                  </option>
                ))}
              </select>
            </label>
            {kind === 'transfer' ? (
              <label className="field">
                <span className="field-label">{t('inventory.move.to')}</span>
                <select className="input" aria-label={t('inventory.move.to')} value={toBranchId} onChange={(e) => setToBranchId(e.target.value)} aria-invalid={errors.toBranchId ? true : undefined}>
                  {branches
                    .filter((b) => b.branchId !== branchId)
                    .map((b) => (
                      <option key={b.branchId} value={b.branchId}>
                        {b.branchName}
                      </option>
                    ))}
                </select>
                {errors.toBranchId ? <small className="field-error">{errors.toBranchId}</small> : null}
              </label>
            ) : null}
          </div>
        ) : null}
        <div className="field-row">
          <TextField
            label={t(`inventory.move.qty.${kind}`, { unit: product.unit })}
            hint={here ? t('inventory.move.has', { qty: qtyOf(here.qty, product.unit) }) : undefined}
            inputMode="decimal"
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            error={errors.qty}
          />
          {kind === 'receive' ? <TextField label={t('inventory.move.unitCost')} inputMode="decimal" placeholder="0.00" value={unitCost} onChange={(e) => setUnitCost(e.target.value)} error={errors.unitCost} /> : null}
        </div>
        <TextField label={t('inventory.move.note')} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} error={errors.note} />
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <button type="submit" className="btn accent" disabled={save.isPending}>
          {t(`inventory.move.save.${kind}`)}
        </button>
      </form>
    </Card>
  )
}

/** Every movement of the product, newest first; what it came from (a sale's invoice number). */
function Ledger({ product }: { product: ProductDetail }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))
  const pages = useInfiniteQuery({
    queryKey: [...INVENTORY_KEY, 'movements', product.id],
    queryFn: ({ pageParam }) => api<{ data: Movement[]; next: string | null }>(`/inventory/products/${product.id}/movements?limit=25${pageParam ? `&before=${pageParam}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (last) => last.next ?? undefined,
  })
  const rows = pages.data?.pages.flatMap((p) => p.data) ?? []

  return (
    <Card className="inv-card inv-ledger" aria-label={t('inventory.ledger.title')}>
      <h3>{t('inventory.ledger.title')}</h3>
      {pages.error ? <Alert tone="error">{errorText(pages.error)}</Alert> : null}
      {rows.length ? (
        <ul aria-label={t('inventory.ledger.title')}>
          {rows.map((m) => (
            <li key={m.id} data-testid="movement">
              <span className={Number(m.qty) < 0 ? 'inv-qty out' : 'inv-qty in'}>{Number(m.qty) > 0 ? `+${m.qty}` : m.qty}</span>
              <span className="grow">
                <strong>{t(`inventory.reason.${m.reason}`)}</strong>
                {m.ref?.label ? <span> · {m.ref.label}</span> : null}
                {m.unitCost ? <span className="muted"> · {t('inventory.ledger.each', { cost: money(m.unitCost) })}</span> : null}
                {m.note ? <span className="muted"> · {m.note}</span> : null}
                <br />
                <small className="muted">{[when(m.at), product.stock.length > 1 ? m.branch.name : null, m.by].filter(Boolean).join(' · ')}</small>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <Empty icon="clock" title={pages.isSuccess ? t('inventory.ledger.none') : t('common.loading')} />
      )}
      {pages.hasNextPage ? (
        <button type="button" className="btn ghost" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
          {t('inventory.ledger.more')}
        </button>
      ) : null}
    </Card>
  )
}
