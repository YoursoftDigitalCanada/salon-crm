import { useEffect, useState } from 'react'
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { type Discount, fromCents, saleTotals, type TaxComponent, toCents } from '@salon/domain'
import { SYNC_BATCH_MAX } from '@salon/shared'
import { api } from '../../lib/api'
import { loadPriceBook, type PendingSale, pendingSales, queueSale, removeSale, savePriceBook, setSaleStatus } from '../../lib/offline-db'
import { type Cart, discountBody, type PaymentDraft, type Quote } from './data'

/**
 * The offline till (PLAN.md §2G "Offline POS"). While the internet is down the till keeps selling services and
 * products from the price book it saved on the device, works the money out itself (@salon/domain's saleTotals, the same
 * code the server uses) and queues each sale with its own id; once back online the queue goes to POST /sales/sync,
 * which makes each sale once and gives it its invoice number. No client, coupon, package, membership, gift card, points
 * or wallet offline: those need the server.
 */

/** GET /sales/price-book. */
export interface PriceBook {
  at: string
  currency: string
  india: boolean
  branch: { id: string; name: string; region: string | null } | null
  services: { id: string; name: string; price: string; staffPrices: Record<string, string>; components: TaxComponent[]; inclusive: boolean }[]
  products: { id: string; name: string; price: string; sku: string | null; barcode: string | null; components: TaxComponent[]; inclusive: boolean }[]
  staff: { id: string; name: string }[]
}

/** Ways to pay offline: no gift card, points or wallet (they need the server to check them). */
export const OFFLINE_METHODS = ['cash', 'card', 'upi', 'bank'] as const

/** Whether the browser has a connection (it says so on `online` / `offline`). */
export function useOnline() {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])
  return online
}

/** The price book: fetched (and saved on the device) while online; the saved one while offline. */
export function usePriceBook(tenantId: string | undefined, online: boolean) {
  return useQuery({
    queryKey: ['pos', 'price-book', tenantId, online ? 'live' : 'saved'],
    queryFn: async () => {
      if (!online) return loadPriceBook<PriceBook>(tenantId!)
      const book = await api<PriceBook>('/sales/price-book')
      await savePriceBook(tenantId!, book).catch(() => undefined)
      return book
    },
    enabled: Boolean(tenantId),
    // The saved one is on the device: read it with or without a connection.
    networkMode: 'always',
    staleTime: online ? 60_000 : 0,
    retry: false,
  })
}

const discountOf = (d: ReturnType<typeof discountBody>): Discount | null => (!d ? null : d.type === 'percent' ? { type: 'percent', value: d.value } : { type: 'fixed', cents: toCents(d.amount) })

/** A line's price from the book: a stylist's own price for a service, else the menu's. */
function bookItem(book: PriceBook, type: string, refId: string, staffId: string | null) {
  if (type === 'service') {
    const s = book.services.find((x) => x.id === refId)
    return s ? { ...s, price: (staffId && s.staffPrices[staffId]) || s.price } : null
  }
  if (type === 'product') return book.products.find((x) => x.id === refId) ?? null
  return null
}

/**
 * The money of a cart, worked out on the device as the server will (the quote's shape, so the till shows it the same
 * way). Null when the cart holds something the offline till can't sell or a discount that isn't valid.
 */
export function offlineQuote(book: PriceBook, cart: Cart): Quote | null {
  const found = cart.lines.map((l) => ({ l, b: bookItem(book, l.type, l.refId, l.staffId) }))
  if (found.some((x) => !x.b)) return null
  try {
    const totals = saleTotals(
      found.map(({ l, b }) => ({ key: l.key, unitPriceCents: toCents(b!.price), qty: l.qty, discount: discountOf(discountBody(l.discount)), components: b!.components, inclusive: b!.inclusive })),
      { cartDiscount: discountOf(discountBody(cart.cartDiscount)), tipCents: /^\d{1,8}(?:\.\d{1,2})?$/.test(cart.tip.trim()) ? toCents(cart.tip) : 0 },
    )
    return {
      items: found.map(({ l, b }, i) => {
        const r = totals.lines[i]!
        return {
          name: b!.name,
          qty: l.qty,
          unitPrice: b!.price,
          listPrice: b!.price,
          discount: fromCents(r.lineDiscountCents + r.cartDiscountCents),
          tax: fromCents(r.taxCents),
          taxRate: String(b!.components.reduce((a, c) => a + Number(c.rate), 0)),
          taxInclusive: b!.inclusive,
          total: fromCents(r.totalCents),
          memberPct: 0,
        }
      }),
      taxes: totals.taxes.map((x) => ({ code: x.code, name: x.name, rate: x.rate, base: fromCents(x.baseCents), amount: fromCents(x.taxCents) })),
      subtotal: fromCents(totals.subtotalCents),
      discountTotal: fromCents(totals.discountCents),
      taxTotal: fromCents(totals.taxCents),
      tipTotal: fromCents(totals.tipCents),
      total: fromCents(totals.totalCents),
      deposit: '0.00',
      due: fromCents(totals.totalCents),
      coupon: null,
      member: null,
    }
  } catch {
    return null
  }
}

/** What an offline sale sends: each line at the price the till showed (that price stands; the server records a change). */
export function offlineSaleBody(book: PriceBook, cart: Cart, payments: PaymentDraft[]) {
  return {
    ...(book.branch ? { branchId: book.branch.id } : {}),
    items: cart.lines.map((l) => ({ type: l.type, refId: l.refId, qty: l.qty, staffId: l.staffId, discount: discountBody(l.discount), unitPrice: bookItem(book, l.type, l.refId, l.staffId)!.price })),
    cartDiscount: discountBody(cart.cartDiscount),
    ...(/^\d{1,8}(?:\.\d{1,2})?$/.test(cart.tip.trim()) && Number(cart.tip) > 0 ? { tip: cart.tip.trim() } : {}),
    payments: payments.map((p) => ({ method: p.method, amount: p.amount.trim() })),
  }
}

export const QUEUE_KEY = ['pos', 'offline-queue'] as const

/** Queue a sale rung up offline (its own id; dated now). */
export async function queueOfflineSale(qc: QueryClient, tenantId: string, sale: Record<string, unknown>, total: string, label: string) {
  const s: PendingSale = { offlineId: crypto.randomUUID(), tenantId, at: new Date().toISOString(), sale, total, label, status: 'pending' }
  await queueSale(s)
  await qc.invalidateQueries({ queryKey: QUEUE_KEY })
  return s
}

/** The salon's queued sales on this device. */
export function useOfflineQueue(tenantId: string | undefined) {
  return useQuery({
    queryKey: [...QUEUE_KEY, tenantId],
    queryFn: () => pendingSales(tenantId!).catch(() => [] as PendingSale[]),
    enabled: Boolean(tenantId),
    networkMode: 'always',
  })
}

interface SyncResult {
  offlineId: string
  status: 'created' | 'duplicate' | 'failed'
  error?: { code: string; message: string }
}

let syncing: Promise<number> | null = null

/**
 * Send the queued sales (not the failed ones) to the server, a batch at a time. Made or already there: off the queue;
 * refused: kept, marked failed with the server's reason. Returns how many reached the server. One sync at a time.
 */
export function syncOfflineSales(qc: QueryClient, tenantId: string): Promise<number> {
  if (syncing) return syncing
  syncing = (async () => {
    let done = 0
    try {
      const queue = (await pendingSales(tenantId)).filter((s) => s.status === 'pending')
      for (let i = 0; i < queue.length; i += SYNC_BATCH_MAX) {
        const batch = queue.slice(i, i + SYNC_BATCH_MAX)
        const r = await api<{ results: SyncResult[] }>('/sales/sync', { body: { sales: batch.map((s) => ({ offlineId: s.offlineId, at: s.at, sale: s.sale })) } })
        for (const x of r.results) {
          if (x.status === 'failed') await setSaleStatus(x.offlineId, 'failed', x.error?.message)
          else {
            await removeSale(x.offlineId)
            done++
          }
        }
      }
    } finally {
      syncing = null
      void qc.invalidateQueries({ queryKey: QUEUE_KEY })
      if (done) {
        void qc.invalidateQueries({ queryKey: ['sales'] })
        void qc.invalidateQueries({ queryKey: ['register'] })
      }
    }
    return done
  })()
  return syncing
}

/** Sync whenever the till is online with sales waiting (on load, and when the connection comes back). */
export function useAutoSync(tenantId: string | undefined, online: boolean, waiting: number, onSynced: (count: number) => void) {
  const qc = useQueryClient()
  useEffect(() => {
    if (!tenantId || !online || !waiting) return
    syncOfflineSales(qc, tenantId)
      .then((n) => n && onSynced(n))
      .catch(() => undefined)
    // onSynced is a fresh closure each render; syncing again for it would be wrong.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, online, waiting, qc])
}

export { removeSale, setSaleStatus }
