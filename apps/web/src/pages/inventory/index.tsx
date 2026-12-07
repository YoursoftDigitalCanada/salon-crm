import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, PageHead, SearchInput, Segmented } from '../../components/typed'
import { api, download } from '../../lib/api'
import { useBranches } from '../calendar/data'
import { useNav } from '../clients/data'
import { useMoney } from '../pos/money'
import { CategoriesModal } from './Categories'
import { type Category, CATEGORIES_KEY, INVENTORY_KEY, inventoryRoute, type ProductList, qtyOf, STATUS_TONE } from './data'
import { CountPage, CountsPage } from './Counts'
import { ImportModal } from './Import'
import { OrderPage } from './Order'
import { OrdersPage } from './Orders'
import { ProductModal } from './ProductModal'
import { ProductPage } from './Product'
import { SuppliersPage } from './Suppliers'
import { InventoryTabs } from './Tabs'
import '../pos/pos.css'
import './inventory.css'

const FILTERS = ['all', 'low', 'out', 'inactive'] as const
type Filter = (typeof FILTERS)[number]

/**
 * Inventory (PLAN.md §2H, Phase 9): /inventory lists the salon's products with what's on the shelf at a branch (low and
 * out marked); /inventory/<product id> is one product with its stock at each branch, stock in and out, and its ledger;
 * /inventory/orders and /inventory/orders/<id> are purchase orders; /inventory/suppliers the suppliers; /inventory/counts
 * and /inventory/counts/<id> stock counts. The front desk
 * sees it all; owners and managers add products, order and change stock.
 */
export default function Inventory({ param }: { param?: string }) {
  const r = inventoryRoute(param)
  if (r.page === 'product') return <ProductPage key={r.id} id={r.id!} />
  if (r.page === 'order') return <OrderPage key={r.id} id={r.id!} />
  if (r.page === 'orders') return <OrdersPage />
  if (r.page === 'suppliers') return <SuppliersPage />
  if (r.page === 'counts') return <CountsPage />
  if (r.page === 'count') return <CountPage key={r.id} id={r.id!} />
  return <InventoryList />
}

function InventoryList() {
  const { t } = useTranslation()
  const { go, toast } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const canManage = can('inventory.manage')
  const branches = (useBranches().data ?? []).filter((b) => (b as { isActive?: boolean }).isActive !== false)
  const [branchId, setBranchId] = useState('')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [categoryId, setCategoryId] = useState('')
  const [adding, setAdding] = useState(false)
  const [categoriesOpen, setCategoriesOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const categories = useQuery({ queryKey: CATEGORIES_KEY, queryFn: () => api<{ data: Category[] }>('/inventory/categories').then((r) => r.data) })
  const list = useQuery({
    queryKey: [...INVENTORY_KEY, 'products', search.trim(), filter, categoryId, branchId],
    queryFn: () => {
      const p = new URLSearchParams()
      if (search.trim()) p.set('q', search.trim())
      if (filter === 'low' || filter === 'out') p.set('stock', filter)
      if (filter === 'inactive') p.set('status', 'inactive')
      if (categoryId) p.set('categoryId', categoryId)
      if (branchId) p.set('branchId', branchId)
      return api<ProductList>(`/inventory/products?${p}`)
    },
    placeholderData: keepPreviousData,
  })
  const rows = list.data?.data ?? []
  const filtered = Boolean(search.trim() || filter !== 'all' || categoryId)

  return (
    <>
      <PageHead title={t('inventory.title')} sub={t('inventory.sub')}>
        {canManage ? (
          <>
            <button type="button" className="btn ghost" onClick={() => setImporting(true)}>
              <Icon name="upload" size={16} /> {t('inventory.io.import')}
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={exporting}
              onClick={() => {
                setExporting(true)
                const b = branchId || list.data?.branch.id
                download(`/inventory/export${b ? `?branchId=${b}` : ''}`, 'products.xlsx')
                  .catch(() => toast({ title: t('inventory.io.exportFailed'), icon: 'info', tone: 'red' }))
                  .finally(() => setExporting(false))
              }}
            >
              <Icon name="download" size={16} /> {t('inventory.io.export')}
            </button>
            <button type="button" className="btn ghost" onClick={() => setCategoriesOpen(true)}>
              <Icon name="tag" size={16} /> {t('inventory.categories.title')}
            </button>
            <button type="button" className="btn accent" onClick={() => setAdding(true)}>
              <Icon name="plus" size={16} /> {t('inventory.new')}
            </button>
          </>
        ) : null}
      </PageHead>
      <InventoryTabs current="products" />
      <Card className="inv-list" aria-label={t('inventory.title')}>
        <div className="inv-filters">
          <SearchInput value={search} onChange={setSearch} placeholder={t('inventory.search')} />
          <Segmented label={t('inventory.show')} size="sm" value={filter} onChange={setFilter} items={FILTERS.map((f) => ({ value: f, label: t(`inventory.filter.${f}`) }))} />
          {categories.data?.length ? (
            <select className="input sm" aria-label={t('inventory.category')} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">{t('inventory.allCategories')}</option>
              {categories.data.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          ) : null}
          {branches.length > 1 ? (
            <select className="input sm" aria-label={t('inventory.branch')} value={branchId || list.data?.branch.id || ''} onChange={(e) => setBranchId(e.target.value)}>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <div className="table-wrap">
            <table className="table inv-table">
              <thead>
                <tr>
                  <th>{t('inventory.col.name')}</th>
                  <th>{t('inventory.col.category')}</th>
                  <th className="num">{t('inventory.col.stock')}</th>
                  <th className="num">{t('inventory.col.cost')}</th>
                  <th className="num">{t('inventory.col.price')}</th>
                  <th>{t('inventory.col.status')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id} className="click" data-testid="product-row" onClick={() => go('inventory', p.id)}>
                    <td>
                      <button type="button" className="inv-name" onClick={() => go('inventory', p.id)}>
                        {p.name}
                      </button>
                      <small className="muted">{[p.brand, p.sku].filter(Boolean).join(' · ')}</small>
                    </td>
                    <td className="muted">{p.category?.name ?? '—'}</td>
                    <td className="num" data-testid="stock">
                      {qtyOf(p.stock, p.unit)}
                    </td>
                    <td className="num muted">{money(p.costPrice)}</td>
                    <td className="num">{p.isRetail ? money(p.sellPrice) : t('inventory.salonUse')}</td>
                    <td>
                      <Chip tone={p.isActive ? STATUS_TONE[p.status] : 'muted'} dot>
                        {p.isActive ? t(`inventory.status.${p.status}`) : t('inventory.inactive')}
                      </Chip>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            icon="archive"
            title={list.isSuccess ? (filtered ? t('inventory.noneFound') : t('inventory.none')) : t('common.loading')}
            body={list.isSuccess && !filtered ? t('inventory.noneBody') : undefined}
          />
        )}
      </Card>
      {adding ? <ProductModal product={null} onClose={() => setAdding(false)} onSaved={(p) => go('inventory', p.id)} /> : null}
      {categoriesOpen ? <CategoriesModal onClose={() => setCategoriesOpen(false)} /> : null}
      {importing ? <ImportModal onClose={() => setImporting(false)} /> : null}
    </>
  )
}
