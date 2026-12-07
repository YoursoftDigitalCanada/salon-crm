// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
/**
 * The offline till's store on the device (PLAN.md §2G "Offline POS"): IndexedDB, one database per browser.
 *
 *  - `pending_sales`: sales rung up while offline, each with the id the till gave it, until the server has them;
 *    one the server refused stays, marked `failed` with why, for someone to look at.
 *  - `price_books`: the menu (services, products, stylists, tax) last fetched online, one per salon.
 *
 * Every record carries its salon: one device can be signed in to two salons, one after the other.
 */

const DB_NAME = 'salon-offline'
const DB_VERSION = 1
const SALES = 'pending_sales'
const BOOKS = 'price_books'

export interface PendingSale {
  /** The till's id for the sale: the server makes it once, however often it is sent. */
  offlineId: string
  tenantId: string
  /** When it was rung up (ISO). */
  at: string
  /** The POST /sales body. */
  sale: Record<string, unknown>
  /** What the till showed, for the list of waiting sales. */
  total: string
  label: string
  status: 'pending' | 'failed'
  error?: string
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB not available'))
      return
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(SALES)) db.createObjectStore(SALES, { keyPath: 'offlineId' })
      if (!db.objectStoreNames.contains(BOOKS)) db.createObjectStore(BOOKS, { keyPath: 'tenantId' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** One request in its own transaction, resolved once the transaction has committed. */
async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest | void): Promise<T> {
  const db = await openDB()
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode)
    const req = fn(t.objectStore(store))
    t.oncomplete = () => {
      db.close()
      resolve((req ? req.result : undefined) as T)
    }
    t.onerror = () => {
      db.close()
      reject(t.error)
    }
  })
}

/** Queue a sale rung up offline. */
export const queueSale = (s: PendingSale) => run<void>(SALES, 'readwrite', (st) => st.add(s))

/**
 * The salon's queued sales, oldest first. Filtered in JS rather than by an index: the queue is a handful of sales, and
 * an index on a boolean-like field silently matches nothing (IndexedDB keys can't be booleans).
 */
export async function pendingSales(tenantId: string): Promise<PendingSale[]> {
  const all = await run<PendingSale[]>(SALES, 'readonly', (st) => st.getAll())
  return (all ?? []).filter((s) => s.tenantId === tenantId).sort((a, b) => a.at.localeCompare(b.at))
}

/** The server has it (made now, or already): off the queue. Also how a failed one is discarded. */
export const removeSale = (offlineId: string) => run<void>(SALES, 'readwrite', (st) => st.delete(offlineId))

/** Mark a queued sale failed (with why), or back to pending for another try. */
export async function setSaleStatus(offlineId: string, status: PendingSale['status'], error?: string) {
  const db = await openDB()
  return new Promise<void>((resolve, reject) => {
    const t = db.transaction(SALES, 'readwrite')
    const st = t.objectStore(SALES)
    const get = st.get(offlineId)
    get.onsuccess = () => {
      const s = get.result as PendingSale | undefined
      if (s) st.put({ ...s, status, error: status === 'failed' ? error : undefined })
    }
    t.oncomplete = () => (db.close(), resolve())
    t.onerror = () => (db.close(), reject(t.error))
  })
}

/** Keep the salon's price book (replacing the last one). */
export const savePriceBook = <T extends object>(tenantId: string, book: T) => run<void>(BOOKS, 'readwrite', (st) => st.put({ ...book, tenantId }))

/** The salon's last price book, or null when this device never had one. */
export async function loadPriceBook<T>(tenantId: string): Promise<T | null> {
  try {
    return ((await run<T | undefined>(BOOKS, 'readonly', (st) => st.get(tenantId))) ?? null) as T | null
  } catch {
    return null
  }
}
