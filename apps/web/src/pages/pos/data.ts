/** The POS screen's cart and what the API returns for it (apps/api/src/modules/sales). Money is text with 2 decimals. */

export type DiscountDraft = { type: 'percent'; value: string } | { type: 'fixed'; amount: string }

export interface CartLine {
  key: string
  /**
   * `wallet`: credit put on the client's wallet (`amount`; no quantity, stylist or discount). `package`: a package of
   * sessions sold to the client (no stylist or discount). `membership`: one period of a membership plan (one, no
   * stylist or discount). `gift_card`: a gift card for `amount` (no quantity, stylist or discount; no client needed).
   */
  type: 'service' | 'product' | 'wallet' | 'package' | 'membership' | 'gift_card'
  refId: string
  amount?: string
  /** A service paid for by one of the client's packages: it costs nothing and takes no discount. */
  clientPackageId?: string | null
  name: string
  qty: number
  staffId: string | null
  discount: DiscountDraft | null
}

export interface Cart {
  clientId: string | null
  appointmentId: string | null
  lines: CartLine[]
  cartDiscount: DiscountDraft | null
  /** A coupon code the API took (Apply checks it first). */
  coupon: string | null
  tip: string
}

export const emptyCart = (): Cart => ({ clientId: null, appointmentId: null, lines: [], cartDiscount: null, coupon: null, tip: '' })

export interface Product {
  id: string
  name: string
  brand: string | null
  sku: string | null
  barcode: string | null
  sellPrice: string
  taxRateId: string | null
}

export interface TaxLine {
  code: string
  name: string
  rate: string
  base: string
  amount: string
}

export interface Quote {
  /** `memberPct`: the client's membership percent taken off this line (0: none). */
  items: { name: string; qty: number; unitPrice: string; listPrice: string; discount: string; tax: string; taxRate: string; taxInclusive: boolean; total: string; memberPct: number }[]
  taxes: TaxLine[]
  subtotal: string
  discountTotal: string
  taxTotal: string
  tipTotal: string
  total: string
  deposit: string
  due: string
  coupon: { code: string; type: 'percent' | 'fixed'; value: string; discount: string } | null
  /** The client's membership now: what they get off and until when. */
  member: { plans: string[]; servicesPct: number; productsPct: number; until: string } | null
}

export interface Sale {
  id: string
  invoiceNo: string | null
  status: 'open' | 'paid' | 'partially_paid' | 'refunded' | 'void'
  total: string
  paidTotal: string
  balance: string
  change?: string
  appointmentStatus?: string
  client: { id: string; name: string | null; phone?: string | null } | null
  /** The lines (a gift card's name carries its code once paid). */
  items?: { type: string; name: string; total: string }[]
}

export const TILL_METHODS = ['cash', 'card', 'upi', 'bank'] as const
/**
 * `loyalty`: the client's points (offered only when the salon has loyalty on and the sale has a client); `wallet`: the
 * client's wallet credit (when they have some, and the sale doesn't top it up); `gift_card`: a gift card by its code
 * (`reference`), on any sale that doesn't sell one.
 */
export type TillMethod = (typeof TILL_METHODS)[number] | 'loyalty' | 'wallet' | 'gift_card'
export interface PaymentDraft {
  method: TillMethod
  amount: string
  /** A gift card's code. */
  reference?: string
}

let n = 0
const nextKey = () => `l${++n}`

/** Add a service, product or package: the same item with no stylist, discount or package of its own just counts up. */
export function addLine(cart: Cart, item: { type: CartLine['type']; refId: string; name: string }): Cart {
  // A membership is one period a line; the same plan twice in one cart is never what was meant.
  if (item.type === 'membership' && cart.lines.some((l) => l.type === 'membership' && l.refId === item.refId)) return cart
  const same = cart.lines.find((l) => l.type === item.type && l.refId === item.refId && !l.staffId && !l.discount && !l.clientPackageId)
  if (same) return { ...cart, lines: cart.lines.map((l) => (l === same ? { ...l, qty: Math.min(999, l.qty + 1) } : l)) }
  return { ...cart, lines: [...cart.lines, { key: nextKey(), ...item, qty: 1, staffId: null, discount: null }] }
}

/** A gift card, its amount typed on the line. */
export const addGiftCard = (cart: Cart, name: string): Cart => ({
  ...cart,
  lines: [...cart.lines, { key: nextKey(), type: 'gift_card', refId: '', amount: '', name, qty: 1, staffId: null, discount: null }],
})

/** Credit for the client's wallet, its amount typed on the line. */
export const addCredit = (cart: Cart, name: string): Cart => ({
  ...cart,
  lines: [...cart.lines, { key: nextKey(), type: 'wallet', refId: '', amount: '', name, qty: 1, staffId: null, discount: null }],
})

export const updateLine = (cart: Cart, key: string, patch: Partial<CartLine>): Cart => ({
  ...cart,
  lines: cart.lines.map((l) => (l.key === key ? { ...l, ...patch, qty: Math.max(1, Math.min(999, patch.qty ?? l.qty)) } : l)),
})

/** A different client (or none): their packages can't pay for these lines any more. */
export const dropPackageUses = (cart: Cart): Cart =>
  cart.lines.some((l) => l.clientPackageId) ? { ...cart, lines: cart.lines.map((l) => (l.clientPackageId ? { ...l, clientPackageId: null } : l)) } : cart

/** A package on sale (GET /packages). */
export interface SessionPackage {
  id: string
  name: string
  description: string | null
  price: string
  validityDays: number | null
  items: { serviceId: string; name: string | null; qty: number }[]
  sessions: number
  /** What the sessions would cost one by one. */
  worth: string
  isActive: boolean
  sold: number
  createdAt: string
}

// Under 'settings': a change made anywhere (settings.changed) refreshes this list, the till's included.
export const PACKAGES_KEY = ['settings', 'packages'] as const

/** A gift card (GET /gift-cards). */
export interface GiftCard {
  id: string
  code: string
  initialAmount: string
  balance: string
  status: 'active' | 'used_up' | 'refunded'
  client: { id: string; name: string } | null
  saleId: string | null
  invoiceNo: string | null
  createdAt: string
}
/** GET /gift-cards/:code: the card with what it paid for. */
export interface GiftCardDetail extends GiftCard {
  uses: { saleId: string; invoiceNo: string | null; amount: string; givenBack: string; at: string }[]
}

/** A membership plan (GET /membership-plans). */
export interface MembershipPlan {
  id: string
  name: string
  description: string | null
  price: string
  interval: 'month' | 'year'
  benefits: { servicesPct: number; productsPct: number }
  isActive: boolean
  /** Clients with a period running now. */
  members: number
  createdAt: string
}
// Under 'settings': a change made anywhere (settings.changed) refreshes it, the till's list included.
export const MEMBERSHIPS_KEY = ['settings', 'membership-plans'] as const

/** A client's memberships (GET /clients/:id/memberships). */
export interface ClientMemberships {
  current: { servicesPct: number; productsPct: number; plans: string[]; until: string } | null
  data: {
    id: string
    planId: string
    name: string
    interval: 'month' | 'year'
    benefits: { servicesPct: number; productsPct: number }
    startsAt: string | null
    endsAt: string | null
    saleId: string | null
    invoiceNo: string | null
    status: 'active' | 'upcoming' | 'ended' | 'refunded'
    createdAt: string
  }[]
}

/** A client's package (GET /clients/:id/packages). */
export interface ClientPackage {
  id: string
  packageId: string
  name: string
  remaining: { serviceId: string; name: string; total: number; left: number }[]
  left: number
  expiresAt: string | null
  saleId: string | null
  invoiceNo: string | null
  status: 'active' | 'expired' | 'used_up' | 'refunded'
  createdAt: string
}

/** Sessions of this service the package has left, less what other lines of this cart already take off it. */
export function sessionsLeft(cart: Cart, pkg: ClientPackage, serviceId: string, exceptKey?: string): number {
  const left = pkg.remaining.find((r) => r.serviceId === serviceId)?.left ?? 0
  const taken = cart.lines.filter((l) => l.key !== exceptKey && l.clientPackageId === pkg.id && l.refId === serviceId).reduce((a, l) => a + l.qty, 0)
  return Math.max(0, left - taken)
}

export const removeLine = (cart: Cart, key: string): Cart => ({ ...cart, lines: cart.lines.filter((l) => l.key !== key) })

/** A money field as typed: "12", "12.5", "12.50" are fine; anything else is not. */
export const isMoney = (v: string) => /^\d{1,8}(?:\.\d{1,2})?$/.test(v.trim())
const isPercent = (v: string) => /^\d{1,3}(?:\.\d{1,2})?$/.test(v.trim()) && Number(v) <= 100

/** A discount ready to send, or null when it's empty or not valid yet (the field shows the error). */
export function discountBody(d: DiscountDraft | null) {
  if (!d) return null
  if (d.type === 'percent') return isPercent(d.value) && Number(d.value) > 0 ? { type: 'percent' as const, value: d.value.trim() } : null
  return isMoney(d.amount) && Number(d.amount) > 0 ? { type: 'fixed' as const, amount: d.amount.trim() } : null
}

/** POST /sales/quote and POST /sales take the same cart. */
export function cartBody(cart: Cart, branchId?: string) {
  return {
    ...(branchId ? { branchId } : {}),
    clientId: cart.clientId,
    appointmentId: cart.appointmentId,
    items: cart.lines.map((l) =>
      l.type === 'wallet' || l.type === 'gift_card'
        ? { type: l.type, amount: (l.amount ?? '').trim() }
        : l.type === 'membership'
          ? { type: l.type, refId: l.refId }
          : l.type === 'package'
          ? { type: l.type, refId: l.refId, qty: l.qty }
          : l.clientPackageId
            ? { type: l.type, refId: l.refId, qty: l.qty, staffId: l.staffId, discount: null, clientPackageId: l.clientPackageId }
            : { type: l.type, refId: l.refId, qty: l.qty, staffId: l.staffId, discount: discountBody(l.discount) },
    ),
    cartDiscount: discountBody(cart.cartDiscount),
    ...(cart.coupon ? { couponCode: cart.coupon } : {}),
    ...(isMoney(cart.tip) && Number(cart.tip) > 0 ? { tip: cart.tip.trim() } : {}),
  }
}

const toCents = (v: string) => Math.round(Number(v) * 100)
const fromCents = (c: number) => (c / 100).toFixed(2)

/** Where the payments stand against what's due: still to pay, and cash change (only cash can go over). */
export function tally(due: string, payments: PaymentDraft[]) {
  const dueC = toCents(due)
  const valid = payments.filter((p) => isMoney(p.amount) && Number(p.amount) > 0)
  const all = valid.reduce((a, p) => a + toCents(p.amount), 0)
  const nonCash = valid.filter((p) => p.method !== 'cash').reduce((a, p) => a + toCents(p.amount), 0)
  return {
    paid: fromCents(all),
    left: fromCents(Math.max(0, dueC - all)),
    change: fromCents(Math.max(0, all - dueC)),
    /** Card, UPI or bank over what's due would need a refund: the API refuses it. */
    tooMuchNonCash: nonCash > dueC,
    complete: all >= dueC,
  }
}

/** GET /sales/:id (apps/api/src/modules/sales/sales.service.ts presentSale). */
export interface SaleDetail extends Sale {
  branchId: string
  appointmentId: string | null
  subtotal: string
  discountTotal: string
  taxTotal: string
  tipTotal: string
  refundedTotal: string
  taxes: TaxLine[]
  items: { id: string; type: 'service' | 'product' | 'wallet' | 'package' | 'membership' | 'gift_card'; name: string; qty: number; unitPrice: string; discount: string; tax: string; total: string; staffId: string | null; refundedQty: number }[]
  payments: { id: string; method: string; amount: string; reference: string | null; status: string; refunded: string; createdAt: string }[]
  refunds: { id: string; paymentId: string; itemId: string | null; qty: number; amount: string; reason: string | null; restock: boolean; createdAt: string }[]
  note: string | null
  createdAt: string
  closedAt: string | null
}
export interface SaleList {
  data: SaleDetail[]
  next: string | null
}
export const SALE_STATUSES = ['open', 'partially_paid', 'paid', 'refunded', 'void'] as const

/** ?q=…&status=…&from=…&to=… — only what is set. */
export function saleQuery(f: { q: string; status: string; from: string; to: string }, before?: string): string {
  const p = new URLSearchParams({ limit: '25' })
  if (f.q.trim()) p.set('q', f.q.trim())
  if (f.status) p.set('status', f.status)
  if (f.from) p.set('from', f.from)
  if (f.to) p.set('to', f.to)
  if (before) p.set('before', before)
  return `?${p.toString()}`
}

/** What a refund form sends: everything left (no lines), or the lines picked with how many. */
export function refundBody(mode: 'all' | 'lines', picked: Record<string, number>, o: { tip: boolean; restock: boolean; reason: string }) {
  const items = Object.entries(picked)
    .filter(([, q]) => q > 0)
    .map(([itemId, qty]) => ({ itemId, qty }))
  return mode === 'all' ? { reason: o.reason.trim(), restock: o.restock } : { items, tip: o.tip, restock: o.restock, reason: o.reason.trim() }
}

/* ---------------- cash register (GET /register-sessions…) ---------------- */

export interface ZReport {
  from: string
  to: string
  openingCash: string
  methods: { method: string; payments: number; taken: string; refunded: string; net: string }[]
  takenTotal: string
  refundedTotal: string
  cashIn: string
  cashOut: string
  expectedCash: string
  sales: { count: number; voided: number; subtotal: string; discounts: string; tax: string; tips: string; total: string; taxes: { code: string; name: string; rate: string; amount: string }[] }
  countedCash?: string
  difference?: string
}
export interface RegisterSession {
  id: string
  branchId: string
  status: 'open' | 'closed'
  openingCash: string
  closingCash: string | null
  expectedCash: string | null
  difference: string | null
  openedByName: string | null
  openedAt: string
  closedByName: string | null
  closedAt: string | null
  note: string | null
  movements: { id: string; type: 'cash_in' | 'cash_out'; amount: string; reason: string; createdByName: string | null; createdAt: string }[]
  report: ZReport
}
export interface RegisterList {
  data: RegisterSession[]
  next: string | null
}

/** Counted minus expected, exactly (in cents): + is over, − is short. Null until the count is a valid amount. */
export function overShort(counted: string, expected: string): number | null {
  if (!isMoney(counted)) return null
  return Math.round(Number(counted) * 100) - Math.round(Number(expected) * 100)
}
