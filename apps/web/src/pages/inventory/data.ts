import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'

/** Inventory (apps/api/src/modules/inventory): products, their stock per branch and the ledger. Money and quantities are text. */

export type StockStatus = 'ok' | 'low' | 'out'

export interface InventoryProduct {
  id: string
  name: string
  brand: string | null
  sku: string | null
  barcode: string | null
  unit: string
  costPrice: string
  sellPrice: string
  taxRateId: string | null
  hsnCode: string | null
  lowStockThreshold: number
  isRetail: boolean
  isProfessional: boolean
  isActive: boolean
  category: { id: string; name: string } | null
  createdAt: string
}

/** GET /inventory/products: stock at the branch asked for. */
export interface ProductRow extends InventoryProduct {
  stock: string
  stockAllBranches: string
  status: StockStatus
}
export interface ProductList {
  branch: { id: string; name: string }
  data: ProductRow[]
  total: number
}

/** GET /inventory/products/:id: stock at each branch. */
export interface ProductDetail extends InventoryProduct {
  stock: { branchId: string; branchName: string; qty: string; status: StockStatus }[]
  stockAllBranches: string
}

export interface Category {
  id: string
  name: string
  products: number
}

export type MovementReason = 'purchase' | 'sale' | 'adjustment' | 'return' | 'internal_use' | 'transfer_in' | 'transfer_out' | 'stocktake'
export interface Movement {
  id: string
  at: string
  reason: MovementReason
  qty: string
  branch: { id: string; name: string }
  by: string | null
  unitCost: string | null
  note: string | null
  ref: { type: string; id: string | null; label: string | null } | null
}

export const INVENTORY_KEY = ['inventory'] as const
export const CATEGORIES_KEY = ['inventory', 'categories'] as const

export const STATUS_TONE: Record<StockStatus, string> = { ok: 'green', low: 'amber', out: 'red' }

/** "12" bottle, "-2" pcs: a quantity with its unit. */
export const qtyOf = (qty: string, unit: string) => `${qty} ${unit}`

/** GET /inventory/suppliers. */
export interface Supplier {
  id: string
  name: string
  phone: string | null
  email: string | null
  taxNumber: string | null
  address: string | null
  products: number
  openOrders: number
}
export const SUPPLIERS_KEY = ['inventory', 'suppliers'] as const

export type PoStatus = 'draft' | 'ordered' | 'partial' | 'received' | 'cancelled'
export const PO_TONE: Record<PoStatus, string> = { draft: 'muted', ordered: 'accent', partial: 'amber', received: 'green', cancelled: 'red' }

/** GET /inventory/purchase-orders/:id (the list has `lines` in place of `items`). */
export interface PurchaseOrder {
  id: string
  number: string
  status: PoStatus
  supplier: { id: string; name: string; phone: string | null; email: string | null } | null
  branch: { id: string; name: string }
  expectedAt: string | null
  note: string | null
  total: string
  orderedAt: string | null
  receivedAt: string | null
  createdAt: string
  items: { id: string; product: { id: string; name: string; unit: string; sku: string | null; brand: string | null }; qty: string; received: string; left: string; unitCost: string; total: string }[]
}
export type PurchaseOrderRow = Omit<PurchaseOrder, 'items'> & { lines: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** /inventory/<product id>, /inventory/orders, /inventory/orders/<order id>, /inventory/suppliers, /inventory/counts, /inventory/counts/<count id>. */
export function inventoryRoute(param?: string): { page: 'products' | 'product' | 'orders' | 'order' | 'suppliers' | 'counts' | 'count'; id?: string } {
  const [a, b] = (param ?? '').split('/')
  if (a && UUID.test(a)) return { page: 'product', id: a }
  if (a === 'orders') return b && UUID.test(b) ? { page: 'order', id: b } : { page: 'orders' }
  if (a === 'counts') return b && UUID.test(b) ? { page: 'count', id: b } : { page: 'counts' }
  if (a === 'suppliers') return { page: 'suppliers' }
  return { page: 'products' }
}

export const useSuppliers = () => useQuery({ queryKey: SUPPLIERS_KEY, queryFn: () => api<{ data: Supplier[] }>('/inventory/suppliers').then((r) => r.data) })

/** A date (YYYY-MM-DD, or the day of an ISO time) as "14 Dec 2026". */
export const dayText = (iso: string, lang?: string) => new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso.slice(0, 10)}T00:00:00Z`))

/** Form errors keyed by their whole path ("items.1.qty"), so each line of an order shows its own. */
export function zodPaths(issues: { path: PropertyKey[]; message: string }[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const i of issues) {
    const k = i.path.map(String).join('.')
    if (k && !out[k]) out[k] = i.message
  }
  return out
}

/** GET /inventory/stocktakes/:id (the list has no `items`). */
export type CountStatus = 'open' | 'completed' | 'cancelled'
export const COUNT_TONE: Record<CountStatus, string> = { open: 'accent', completed: 'green', cancelled: 'muted' }
export interface StockCount {
  id: string
  status: CountStatus
  branch: { id: string; name: string }
  category: { id: string; name: string } | null
  startedBy: string | null
  startedAt: string
  completedAt: string | null
  lines: number
  counted: number
  differences: number
  value: string
  items: { id: string; product: { id: string; name: string; brand: string | null; sku: string | null; barcode: string | null; unit: string }; expected: string; counted: string | null; difference: string | null; value: string | null }[]
}
export type StockCountRow = Omit<StockCount, 'items'>

/** The fields an import fills (as the API names them), in the sheet's order. */
export const IMPORT_FIELDS = ['name', 'sku', 'barcode', 'category', 'brand', 'unit', 'quantity', 'lowStock', 'costPrice', 'sellPrice'] as const
export type ImportField = (typeof IMPORT_FIELDS)[number]
export interface ImportProblem { row: number; name?: string; reason: string }
export interface ImportRow { row: number; name: string; sku: string | null; category: string | null; unit: string; quantity: string | null; sellPrice: string | null }
/** POST /inventory/import/preview. */
export interface ImportPreview {
  format: 'csv' | 'xlsx'
  rows: number
  columns: Record<ImportField, string | null>
  sample: ImportRow[]
  toImport: number
  skipped: number
  failed: number
  problems: ImportProblem[]
}
/** POST /inventory/import. */
export interface ImportResult { imported: number; skipped: number; failed: number; withStock: number; newCategories: number; branch: string; problems: ImportProblem[] }
