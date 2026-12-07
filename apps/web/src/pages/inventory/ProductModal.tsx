import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PRODUCT_UNITS, productCreateSchema, productUpdateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { type Category, CATEGORIES_KEY, INVENTORY_KEY, type InventoryProduct, type ProductDetail } from './data'

interface TaxRate {
  id: string
  name: string
  isDefault: boolean
  isProductDefault: boolean
}

interface Draft {
  name: string
  brand: string
  sku: string
  barcode: string
  unit: string
  otherUnit: string
  costPrice: string
  sellPrice: string
  taxRateId: string
  hsnCode: string
  lowStockThreshold: string
  categoryId: string
  isRetail: boolean
  isProfessional: boolean
  isActive: boolean
  openingStock: string
}
const PRESET = PRODUCT_UNITS as readonly string[]
const draftOf = (p: InventoryProduct | null): Draft => ({
  name: p?.name ?? '',
  brand: p?.brand ?? '',
  sku: p?.sku ?? '',
  barcode: p?.barcode ?? '',
  unit: !p ? 'pcs' : PRESET.includes(p.unit) ? p.unit : 'other',
  otherUnit: p && !PRESET.includes(p.unit) ? p.unit : '',
  costPrice: p ? p.costPrice : '',
  sellPrice: p ? p.sellPrice : '',
  taxRateId: p?.taxRateId ?? '',
  hsnCode: p?.hsnCode ?? '',
  lowStockThreshold: p ? String(p.lowStockThreshold) : '',
  categoryId: p?.category?.id ?? '',
  isRetail: p?.isRetail ?? true,
  isProfessional: p?.isProfessional ?? false,
  isActive: p?.isActive ?? true,
  openingStock: '',
})

/** A labelled select, like TextField. */
function SelectField({ label, value, onChange, error, children }: { label: string; value: string; onChange: (v: string) => void; error?: string; children: ReactNode }) {
  const id = useId()
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={error ? true : undefined}>
        {children}
      </select>
      {error ? <small className="field-error">{error}</small> : null}
    </div>
  )
}

/** Add a product (with what's on the shelf now) or change one. */
export function ProductModal({ product, onClose, onSaved }: { product: InventoryProduct | null; onClose: () => void; onSaved?: (p: ProductDetail) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const { session } = useAuth()
  const india = session?.tenant?.country === 'IN'
  const qc = useQueryClient()
  const [d, setD] = useState<Draft>(() => draftOf(product))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }))
  const categories = useQuery({ queryKey: CATEGORIES_KEY, queryFn: () => api<{ data: Category[] }>('/inventory/categories').then((r) => r.data) })
  const rates = useQuery({ queryKey: ['settings', 'tax'], queryFn: () => api<{ data: TaxRate[] }>('/tax-rates').then((r) => r.data) })
  const save = useMutation({
    mutationFn: (body: unknown) => (product ? api<ProductDetail>(`/inventory/products/${product.id}`, { method: 'PATCH', body }) : api<ProductDetail>('/inventory/products', { body })),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
      toast({ title: t(product ? 'inventory.saved' : 'inventory.created', { name: p.name }), icon: 'archive' })
      onClose()
      onSaved?.(p)
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const body = {
      name: d.name,
      brand: d.brand,
      sku: d.sku,
      barcode: d.barcode,
      unit: d.unit === 'other' ? d.otherUnit : d.unit,
      costPrice: d.costPrice.trim() || '0',
      sellPrice: d.isRetail ? d.sellPrice : d.sellPrice.trim() || '0',
      taxRateId: d.taxRateId || null,
      ...(india ? { hsnCode: d.hsnCode } : {}),
      lowStockThreshold: d.lowStockThreshold.trim() === '' ? 0 : Number(d.lowStockThreshold),
      categoryId: d.categoryId || null,
      isRetail: d.isRetail,
      isProfessional: d.isProfessional,
      isActive: d.isActive,
      ...(!product && d.openingStock.trim() ? { openingStock: d.openingStock } : {}),
    }
    const p = (product ? productUpdateSchema : productCreateSchema).safeParse(body)
    if (!p.success) {
      const f = zodFields(p.error.issues)
      return setErrors(f.unit && d.unit === 'other' ? { ...f, otherUnit: f.unit } : f)
    }
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = product ? product.name : t('inventory.new')

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      sub={product ? t('inventory.editSub') : t('inventory.newSub')}
      icon="archive"
      width={640}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="product-form" className="btn accent" disabled={save.isPending}>
            {product ? t('settings.saveChanges') : t('inventory.create')}
          </button>
        </>
      }
    >
      <form id="product-form" className="form" onSubmit={submit} noValidate aria-label={title}>
        <div className="field-row">
          <TextField label={t('inventory.f.name')} value={d.name} maxLength={120} onChange={(e) => set('name', e.target.value)} error={errors.name} autoFocus={!product} />
          <TextField label={t('inventory.f.brand')} value={d.brand} maxLength={80} onChange={(e) => set('brand', e.target.value)} error={errors.brand} />
        </div>
        <div className="field-row">
          <TextField label={t('inventory.f.sku')} value={d.sku} maxLength={64} onChange={(e) => set('sku', e.target.value)} error={errors.sku} />
          <TextField label={t('inventory.f.barcode')} value={d.barcode} maxLength={64} inputMode="numeric" onChange={(e) => set('barcode', e.target.value)} error={errors.barcode} hint={t('inventory.f.barcodeHint')} />
        </div>
        <div className="field-row">
          <SelectField label={t('inventory.f.category')} value={d.categoryId} onChange={(v) => set('categoryId', v)} error={errors.categoryId}>
            <option value="">{t('inventory.noCategory')}</option>
            {(categories.data ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </SelectField>
          <SelectField label={t('inventory.f.unit')} value={d.unit} onChange={(v) => set('unit', v)} error={d.unit === 'other' ? undefined : errors.unit}>
            {PRESET.map((u) => (
              <option key={u} value={u}>
                {t(`inventory.units.${u}`)}
              </option>
            ))}
            <option value="other">{t('inventory.units.other')}</option>
          </SelectField>
          {d.unit === 'other' ? <TextField label={t('inventory.f.otherUnit')} value={d.otherUnit} maxLength={20} onChange={(e) => set('otherUnit', e.target.value)} error={errors.otherUnit} /> : null}
        </div>
        <div className="inv-uses" role="group" aria-label={t('inventory.f.use')}>
          <label className="pos-check">
            <input type="checkbox" checked={d.isRetail} onChange={(e) => set('isRetail', e.target.checked)} /> {t('inventory.f.retail')}
          </label>
          <label className="pos-check">
            <input type="checkbox" checked={d.isProfessional} onChange={(e) => set('isProfessional', e.target.checked)} /> {t('inventory.f.professional')}
          </label>
          {errors.isRetail ? <small className="field-error">{errors.isRetail}</small> : null}
        </div>
        <div className="field-row">
          <TextField label={t('inventory.f.cost')} inputMode="decimal" placeholder="0.00" value={d.costPrice} onChange={(e) => set('costPrice', e.target.value)} error={errors.costPrice} />
          <TextField label={t('inventory.f.price')} inputMode="decimal" placeholder="0.00" value={d.sellPrice} onChange={(e) => set('sellPrice', e.target.value)} error={errors.sellPrice} hint={d.isRetail ? undefined : t('inventory.f.priceHint')} />
        </div>
        <div className="field-row">
          <SelectField label={t('inventory.f.tax')} value={d.taxRateId} onChange={(v) => set('taxRateId', v)} error={errors.taxRateId}>
            <option value="">{t('inventory.f.taxDefault')}</option>
            {(rates.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </SelectField>
          {india ? <TextField label={t('inventory.f.hsn')} inputMode="numeric" value={d.hsnCode} maxLength={8} onChange={(e) => set('hsnCode', e.target.value)} error={errors.hsnCode} /> : null}
        </div>
        <div className="field-row">
          <TextField
            label={t('inventory.f.threshold')}
            hint={t('inventory.f.thresholdHint')}
            inputMode="numeric"
            placeholder="0"
            value={d.lowStockThreshold}
            onChange={(e) => set('lowStockThreshold', e.target.value)}
            error={errors.lowStockThreshold}
          />
          {product ? null : (
            <TextField label={t('inventory.f.opening')} hint={t('inventory.f.openingHint')} inputMode="decimal" placeholder="0" value={d.openingStock} onChange={(e) => set('openingStock', e.target.value)} error={errors.openingStock} />
          )}
        </div>
        {product ? (
          <label className="pos-check">
            <input type="checkbox" checked={d.isActive} onChange={(e) => set('isActive', e.target.checked)} /> {t('inventory.f.active')}
          </label>
        ) : null}
        {failure ? (
          <Alert tone="error">
            <Icon name="info" size={14} /> {failure}
          </Alert>
        ) : null}
      </form>
    </Modal>
  )
}
