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
