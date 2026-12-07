import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, useErrorText } from '../../auth/kit'
import { Card, Empty, Icon, PageHead, SearchInput, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { type Appointment, useServices, useStaff } from '../calendar/data'
import { type Client, type Page, useNav } from '../clients/data'
import {
  addCredit,
  addGiftCard,
  addLine,
  type Cart,
  cartBody,
  type CartLine,
  type ClientPackage,
  type DiscountDraft,
  dropPackageUses,
  emptyCart,
  MEMBERSHIPS_KEY,
  type MembershipPlan,
  PACKAGES_KEY,
  isMoney,
  type Product,
  type Quote,
  removeLine,
  type Sale,
  type SessionPackage,
  sessionsLeft,
  updateLine,
} from './data'
import { CouponsPage } from './Coupons'
import { useBenefits } from './benefits'
import { GiftCardsPage } from './GiftCards'
import { MembershipsPage } from './Memberships'
import { PackagesPage } from './Packages'
import { SalesHistory } from './History'
import { RegisterPage } from './Register'
import { useMoney } from './money'
import { ChargeModal, DoneModal, Row } from './Pay'
import { OfflineBanner } from './OfflineBanner'
import { offlineQuote, offlineSaleBody, queueOfflineSale, useAutoSync, useOfflineQueue, useOnline, usePriceBook } from './tillOffline'
import './pos.css'

type Tab = 'services' | 'products' | 'packages' | 'memberships'


/**
 * The POS terminal (PLAN.md §2G "POS & checkout", Phase 8): pick services and products (search, or scan a barcode
 * into the search box), the client, the stylist on each service, discounts per line or on the whole cart and a tip.
 * The totals come from the API's quote, worked out exactly as the sale will be; then split the payment over cash,
 * card, UPI or bank, and the sale gets its invoice number.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * /pos: the till; /pos/<appointment id>: checking out that booking; /pos/history: sales so far; /pos/register: the
 * cash register; /pos/coupons: the salon's coupon codes; /pos/packages: its packages of sessions; /pos/memberships: its membership plans; /pos/gift-cards: gift cards sold.
 */
export default function Pos({ param }: { param?: string }) {
  if (param === 'history') return <SalesHistory />
  if (param === 'register') return <RegisterPage />
  if (param === 'coupons') return <CouponsPage />
  if (param === 'packages') return <PackagesPage />
  if (param === 'memberships') return <MembershipsPage />
  if (param === 'gift-cards') return <GiftCardsPage />
  const appointmentId = param && UUID.test(param) ? param : undefined
  return <PosPage key={appointmentId ?? 'new'} appointmentId={appointmentId} />
}

function PosPage({ appointmentId }: { appointmentId?: string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const { go, toast } = useNav()
  const { can, session } = useAuth()
  const qc = useQueryClient()
  const services = useServices()
  const benefits = useBenefits()
  const staff = useStaff()
  // Offline (PLAN.md §2G "Offline POS"): services and products from the price book saved on the device, worked out
  // here, queued, and synced when the connection is back.
  const tenantId = session?.tenant?.id
  const online = useOnline()
  const offline = !online
  const book = usePriceBook(tenantId, online)
  const queue = useOfflineQueue(tenantId)
  const synced = (count: number) => toast({ title: t('pos.offline.synced', { count }), icon: 'checkCircle' })
  useAutoSync(tenantId, online, (queue.data ?? []).filter((s) => s.status === 'pending').length, synced)
  const [tabPicked, setTab] = useState<Tab>('services')
  const tab: Tab = offline && (tabPicked === 'packages' || tabPicked === 'memberships') ? 'services' : tabPicked
  const [search, setSearch] = useState('')
  const [cart, setCart] = useState<Cart>(emptyCart)
  const [client, setClientOnly] = useState<Client | null>(null)
  const setClient = (c: Client | null) => {
    setClientOnly(c)
    setCart(dropPackageUses)
  }
  const [charging, setCharging] = useState(false)
  const [done, setDone] = useState<Sale | null>(null)

  // Checking out a booking: its services with their stylists, and its client. Filled in once; then it's a normal cart.
  const appt = useQuery({ queryKey: ['pos', 'appointment', appointmentId], queryFn: () => api<Appointment>(`/appointments/${appointmentId}`), enabled: Boolean(appointmentId) })
  const filled = useRef(false)
  useEffect(() => {
    const a = appt.data
    if (!a || filled.current) return
    filled.current = true
    let c: Cart = { ...emptyCart(), appointmentId: a.id }
    for (const it of a.items.filter((x) => x.status !== 'cancelled' && x.status !== 'no_show')) {
      c = addLine(c, { type: 'service', refId: it.serviceId, name: it.serviceName })
      const last = c.lines[c.lines.length - 1]!
      if (!last.staffId && it.staffId) c = updateLine(c, last.key, { staffId: it.staffId })
    }
    setCart(c)
    if (a.client) setClientOnly({ id: a.client.id, name: a.client.name, phone: a.client.phone } as Client)
  }, [appt.data])

  const products = useQuery({
    queryKey: ['pos', 'products', search],
    queryFn: () => api<{ data: Product[] }>(`/products?limit=40${search.trim() ? `&q=${encodeURIComponent(search.trim())}` : ''}`).then((r) => r.data),
    enabled: tab === 'products' && online,
    placeholderData: keepPreviousData,
  })
  const packages = useQuery({
    queryKey: [...PACKAGES_KEY, 'till'],
    queryFn: () => api<{ data: SessionPackage[] }>('/packages?status=active').then((r) => r.data),
    enabled: tab === 'packages',
  })
  const plans = useQuery({
    queryKey: [...MEMBERSHIPS_KEY, 'till'],
    queryFn: () => api<{ data: MembershipPlan[] }>('/membership-plans?status=active').then((r) => r.data),
    enabled: tab === 'memberships',
  })
  // The client's packages with sessions left: a service line can be paid for from one.
  const owned = useQuery({
    queryKey: ['clients', client?.id, 'packages'],
    queryFn: () => api<{ data: ClientPackage[] }>(`/clients/${client!.id}/packages`).then((r) => r.data.filter((p) => p.status === 'active')),
    enabled: Boolean(client && can('clients.view')),
    retry: false,
  })
  const body = cartBody({ ...cart, clientId: client?.id ?? null })
  const quote = useQuery({
    queryKey: ['pos', 'quote', JSON.stringify(body)],
    queryFn: () => api<Quote>('/sales/quote', { body }),
    enabled: cart.lines.length > 0 && online,
    placeholderData: keepPreviousData,
    retry: false,
  })
  const local = offline && book.data && cart.lines.length ? offlineQuote(book.data, cart) : null
  const q = !cart.lines.length ? undefined : offline ? (local ?? undefined) : quote.data

  const needle = search.trim().toLowerCase()
  const shownServices: { id: string; name: string; price: string; color?: string | null; durationMin?: number }[] = offline
    ? (book.data?.services ?? []).filter((s) => !needle || s.name.toLowerCase().includes(needle))
    : (services.data ?? []).filter((s) => s.isActive && (!needle || s.name.toLowerCase().includes(needle)))
  const shownProducts = offline
    ? (book.data?.products ?? []).filter((p) => !needle || p.name.toLowerCase().includes(needle) || p.sku?.toLowerCase().includes(needle) || p.barcode === search.trim()).map((p) => ({ id: p.id, name: p.name, sellPrice: p.price, brand: null, sku: p.sku }))
    : products.data
  const stylists = offline ? (book.data?.staff ?? []) : (staff.data ?? []).filter((s) => s.isActive)
  const add = (item: { type: CartLine['type']; refId: string; name: string }) => setCart((c) => addLine(c, item))

  /** A scanner types the barcode and presses Enter: add that product straight away. */
  const scan = async (e: FormEvent) => {
    e.preventDefault()
    const code = search.trim()
    if (!code) return
    if (tab === 'packages' || tab === 'memberships') return
    if (tab === 'services') {
      if (shownServices.length === 1) {
        add({ type: 'service', refId: shownServices[0]!.id, name: shownServices[0]!.name })
        setSearch('')
      }
      return
    }
    if (offline) {
      const p = book.data?.products.find((x) => x.barcode === code) ?? (shownProducts?.length === 1 ? shownProducts[0] : null)
      if (p) {
        add({ type: 'product', refId: p.id, name: p.name })
        setSearch('')
      } else toast({ title: t('pos.noBarcode'), body: code, icon: 'search' })
      return
    }
    const hit = await api<{ data: Product[] }>(`/products?barcode=${encodeURIComponent(code)}`).then((r) => r.data[0])
    // Not a barcode: the one product these words find. Asked afresh: the list on screen may still be the last search's
    // (a scanner types faster than the list refreshes), and its one product isn't this code's.
    const only = hit ? null : await api<{ data: Product[] }>(`/products?limit=2&q=${encodeURIComponent(code)}`).then((r) => (r.data.length === 1 ? r.data[0]! : null))
    const pick = hit ?? only
    if (pick) {
      add({ type: 'product', refId: pick.id, name: pick.name })
      setSearch('')
    } else toast({ title: t('pos.noBarcode'), body: code, icon: 'search' })
  }

  const reset = () => {
    setCart(emptyCart())
    setClient(null)
    setDone(null)
    setSearch('')
    if (appointmentId) go('pos')
  }

  return (
    <>
      <PageHead title={t('pos.title')} sub={t('pos.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('pos', 'coupons')}>
          <Icon name="tag" size={16} /> {t('pos.coupons.title')}
        </button>
        <button type="button" className="btn ghost" onClick={() => go('pos', 'packages')}>
          <Icon name="layers" size={16} /> {t('pos.packages.title')}
        </button>
        <button type="button" className="btn ghost" onClick={() => go('pos', 'memberships')}>
          <Icon name="crown" size={16} /> {t('pos.memberships.title')}
        </button>
        <button type="button" className="btn ghost" onClick={() => go('pos', 'gift-cards')}>
          <Icon name="gift" size={16} /> {t('pos.giftCards.title')}
        </button>
        <button type="button" className="btn ghost" onClick={() => go('pos', 'register')}>
          <Icon name="dollar" size={16} /> {t('pos.register.title')}
        </button>
        <button type="button" className="btn ghost" onClick={() => go('pos', 'history')}>
          <Icon name="receipt" size={16} /> {t('pos.history.open')}
        </button>
      </PageHead>
      {tenantId ? <OfflineBanner online={online} hasBook={Boolean(book.data)} tenantId={tenantId} queue={queue.data ?? []} money={money} onSynced={synced} /> : null}
      {appointmentId ? (
        <div className="pos-booking" data-testid="pos-booking">
          {appt.data ? (
            <>
              <Icon name="calendar" size={16} />
              <span>{t('pos.booking', { ref: appt.data.refCode, name: appt.data.client?.name ?? t('calendar.noClient') })}</span>
              {appt.data.status === 'cancelled' || appt.data.status === 'no_show' ? (
                <Alert tone="error">{t(appt.data.status === 'cancelled' ? 'pos.bookingCancelled' : 'pos.bookingNoShow')}</Alert>
              ) : null}
            </>
          ) : appt.error ? (
            <Alert tone="error">{errorText(appt.error)}</Alert>
          ) : (
            <span className="muted">{t('common.loading')}</span>
          )}
          <button type="button" className="btn sm ghost" onClick={() => go('pos')}>
            {t('pos.notThisBooking')}
          </button>
        </div>
      ) : null}
      <div className="pos-grid">
        <Card className="pos-catalog" aria-label={t('pos.catalog')}>
          <div className="pos-catalog-head">
            <Segmented
              label={t('pos.catalog')}
              value={tab}
              onChange={(v) => (setTab(v), setSearch(''))}
              items={[
                { value: 'services', label: t('pos.services') },
                { value: 'products', label: t('pos.products') },
                // Sold to a client, checked by the server: not offline.
                ...(offline
                  ? []
                  : [
                      { value: 'packages' as const, label: t('pos.packagesTab') },
                      { value: 'memberships' as const, label: t('pos.membershipsTab') },
                    ]),
              ]}
            />
            <form onSubmit={(e) => void scan(e)} className="grow" role="search">
              <SearchInput value={search} onChange={setSearch} placeholder={tab === 'products' ? t('pos.searchProducts') : tab === 'packages' ? t('pos.searchPackages') : tab === 'memberships' ? t('pos.searchMemberships') : t('pos.searchServices')} />
            </form>
          </div>
          {tab === 'memberships' ? (
            <PlanTiles list={(plans.data ?? []).filter((p) => !needle || p.name.toLowerCase().includes(needle))} loading={!plans.isSuccess} hasClient={Boolean(client)} money={money} onAdd={(p) => add({ type: 'membership', refId: p.id, name: p.name })} />
          ) : tab === 'packages' ? (
            <PackageTiles list={(packages.data ?? []).filter((p) => !needle || p.name.toLowerCase().includes(needle))} loading={!packages.isSuccess} hasClient={Boolean(client)} money={money} onAdd={(p) => add({ type: 'package', refId: p.id, name: p.name })} />
          ) : tab === 'services' ? (
            shownServices.length ? (
              <ul className="pos-tiles" aria-label={t('pos.services')}>
                {shownServices.map((s) => (
                  <li key={s.id}>
                    <button type="button" className="pos-tile" onClick={() => add({ type: 'service', refId: s.id, name: s.name })} style={s.color ? { borderLeftColor: s.color } : undefined}>
                      <strong>{s.name}</strong>
                      <span className="muted">
                        {money(s.price)}
                        {s.durationMin ? ` · ${t('calendar.minutes', { count: s.durationMin })}` : ''}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty icon="search" title={(offline ? book.isSuccess : services.isSuccess) ? t('pos.noServices') : t('common.loading')} />
            )
          ) : shownProducts?.length ? (
            <ul className="pos-tiles" aria-label={t('pos.products')}>
              {shownProducts.map((p) => (
                <li key={p.id}>
                  <button type="button" className="pos-tile" onClick={() => add({ type: 'product', refId: p.id, name: p.name })}>
                    <strong>{p.name}</strong>
                    <span className="muted">{[money(p.sellPrice), p.brand, p.sku].filter(Boolean).join(' · ')}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <Empty
              icon="tag"
              title={(offline ? book.isSuccess : products.isSuccess) ? (needle ? t('pos.noProductsFound') : t('pos.noProducts')) : t('common.loading')}
              body={(offline ? book.isSuccess : products.isSuccess) && !needle ? t('pos.noProductsBody') : undefined}
            />
          )}
        </Card>

        <Card className="pos-cart" aria-label={t('pos.cart')}>
          {offline ? (
            <Alert tone="info">{t('pos.offline.walkInOnly')}</Alert>
          ) : (
            <ClientPick client={client} onPick={setClient} />
          )}
          <div className="pos-add-extras">
            {client && online ? (
              <button type="button" className="btn sm ghost pos-add-credit" onClick={() => setCart((c) => addCredit(c, t('pos.walletLine')))}>
                <Icon name="plus" size={14} /> {t('pos.addCredit')}
              </button>
            ) : null}
            {online ? (
              <button type="button" className="btn sm ghost pos-add-credit" onClick={() => setCart((c) => addGiftCard(c, t('pos.giftCard.line')))}>
                <Icon name="gift" size={14} /> {t('pos.giftCard.sell')}
              </button>
            ) : null}
          </div>
          {cart.lines.length ? (
            <ul className="pos-lines" aria-label={t('pos.lines')}>
              {cart.lines.map((l, i) => (
                <LineRow
                  key={l.key}
                  line={l}
                  quoted={q?.items[i]}
                  stylists={stylists}
                  packages={l.type === 'service' && online ? (owned.data ?? []).filter((p) => p.remaining.some((r) => r.serviceId === l.refId)).map((p) => ({ id: p.id, name: p.name, left: sessionsLeft(cart, p, l.refId, l.key) })) : []}
                  money={money}
                  onChange={(patch) => setCart((c) => updateLine(c, l.key, patch))}
                  onRemove={() => setCart((c) => removeLine(c, l.key))}
                />
              ))}
            </ul>
          ) : (
            <Empty icon="receipt" title={t('pos.emptyCart')} body={t('pos.emptyCartBody')} />
          )}

          {q?.member ? (
            <p className="pos-member" data-testid="pos-member">
              <Icon name="crown" size={15} /> <strong>{q.member.plans.join(', ')}</strong> <span className="muted">{benefits(q.member)}</span>
            </p>
          ) : null}
          {cart.lines.some((l) => l.type === 'package') && !client ? <Alert tone="info">{t('pos.packageNeedsClient')}</Alert> : null}
          {cart.lines.some((l) => l.type === 'membership') && !client ? <Alert tone="info">{t('pos.membershipNeedsClient')}</Alert> : null}
          {cart.lines.length ? (
            <div className="pos-extras">
              {cart.coupon ? null : <DiscountField label={t('pos.cartDiscount')} value={cart.cartDiscount} onChange={(d) => setCart((c) => ({ ...c, cartDiscount: d }))} />}
              <div className="field pos-tip">
                <label className="field-label" htmlFor="pos-tip">
                  {t('pos.tip')}
                </label>
                <input id="pos-tip" className={cx('input', cart.tip && !isMoney(cart.tip) && 'invalid')} inputMode="decimal" value={cart.tip} placeholder="0.00" onChange={(e) => setCart((c) => ({ ...c, tip: e.target.value }))} />
              </div>
            </div>
          ) : null}

          {cart.lines.length && online ? (
            <CouponField
              applied={cart.coupon}
              quoted={q?.coupon ?? null}
              problem={quote.error ? (apiFields(quote.error).couponCode ?? null) : null}
              check={(code) => api<Quote>('/sales/quote', { body: { ...body, couponCode: code } })}
              money={money}
              onChange={(code) => setCart((c) => ({ ...c, coupon: code, ...(code ? { cartDiscount: null } : {}) }))}
            />
          ) : null}
          {online && quote.error && cart.lines.length && !apiFields(quote.error).couponCode ? <Alert tone="error">{errorText(quote.error)}</Alert> : null}
          {offline && cart.lines.length && !local ? <Alert tone="error">{t(book.data ? 'pos.offline.cantSell' : 'pos.offline.noBook')}</Alert> : null}
          {q ? (
            <dl className="pos-totals" data-testid="totals">
              <Row label={t('pos.subtotal')} value={money(q.subtotal)} />
              {Number(q.discountTotal) > 0 ? <Row label={t('pos.discounts')} value={`−${money(q.discountTotal)}`} /> : null}
              {q.taxes.map((x) => (
                <Row key={`${x.code}${x.rate}`} label={`${x.name} ${x.rate} %${q.items.some((it) => it.taxInclusive) ? ` ${t('pos.included')}` : ''}`} value={money(x.amount)} />
              ))}
              {Number(q.tipTotal) > 0 ? <Row label={t('pos.tip')} value={money(q.tipTotal)} /> : null}
              <Row grand label={t('pos.total')} value={money(q.total)} testId="total" />
              {Number(q.deposit) > 0 ? (
                <>
                  <Row label={t('pos.depositPaid')} value={`−${money(q.deposit)}`} />
                  <Row grand label={t('pos.due')} value={money(q.due)} testId="due" />
                </>
              ) : null}
            </dl>
          ) : null}

          <div className="pos-actions">
            {cart.lines.length ? (
              <button type="button" className="btn ghost" onClick={reset}>
                {t('pos.clear')}
              </button>
            ) : null}
            <button type="button" className="btn accent grow" disabled={!q || (online && (quote.isFetching || Boolean(quote.error)))} onClick={() => setCharging(true)}>
              <Icon name="dollar" size={16} /> {q ? t('pos.charge', { amount: money(q.due) }) : t('pos.chargeEmpty')}
            </button>
          </div>
        </Card>
      </div>

      {charging && q && offline && book.data && tenantId ? (
        <ChargeModal
          due={q.due}
          offline
          submit={(payments) => queueOfflineSale(qc, tenantId, offlineSaleBody(book.data!, cart, payments), q.total, q.items.map((i) => i.name).join(', '))}
          money={money}
          onClose={() => setCharging(false)}
          onDone={() => {
            setCharging(false)
            toast({ title: t('pos.offline.saved'), body: t('pos.offline.savedBody', { amount: money(q.total) }), icon: 'clock' })
            reset()
          }}
        />
      ) : charging && q ? (
        <ChargeModal
          due={q.due}
          total={q.total}
          clientId={body.clientId}
          topsUp={cart.lines.some((l) => l.type === 'wallet')}
          sellsGiftCard={cart.lines.some((l) => l.type === 'gift_card')}
          submit={(payments, key) => api<Sale>('/sales', { body: { ...body, payments }, headers: { 'Idempotency-Key': key } })}
          money={money}
          onClose={() => setCharging(false)}
          onDone={(sale) => {
            setCharging(false)
            setDone(sale)
          }}
        />
      ) : null}
      {done ? <DoneModal sale={done} money={money} onNext={reset} /> : null}
    </>
  )
}

function ClientPick({ client, onPick }: { client: Client | null; onPick: (c: Client | null) => void }) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const found = useQuery({
    queryKey: ['clients', 'pick', search],
    queryFn: () => api<Page<Client>>(`/clients?q=${encodeURIComponent(search)}&limit=6`).then((r) => r.data),
    enabled: search.trim().length > 1 && !client,
    placeholderData: keepPreviousData,
  })
  if (client)
    return (
      <p className="pos-client" data-testid="pos-client">
        <Icon name="user" size={16} /> <strong>{client.name}</strong> <span className="muted">{client.phone ?? client.email ?? ''}</span>
        <button type="button" className="btn sm ghost" onClick={() => onPick(null)}>
          {t('pos.changeClient')}
        </button>
      </p>
    )
  return (
    <div className="pos-client-find">
      <SearchInput value={search} onChange={setSearch} placeholder={t('pos.findClient')} />
      {found.data?.length && search.trim().length > 1 ? (
        <ul className="pos-pick-list" aria-label={t('pos.clientsFound')}>
          {found.data.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => (onPick(c), setSearch(''))}>
                <strong>{c.name}</strong> <span className="muted">{c.phone ?? c.email ?? ''}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <small className="muted">{search.trim().length > 1 && found.isSuccess ? t('pos.noClients') : t('pos.walkIn')}</small>
      )}
    </div>
  )
}

/** The salon's membership plans on sale: one tap puts one period in the cart (the chosen client's once paid). */
function PlanTiles({ list, loading, hasClient, money, onAdd }: { list: MembershipPlan[]; loading: boolean; hasClient: boolean; money: (v: string) => string; onAdd: (p: MembershipPlan) => void }) {
  const { t } = useTranslation()
  const benefits = useBenefits()
  if (!list.length) return <Empty icon="crown" title={loading ? t('common.loading') : t('pos.noPlans')} body={loading ? undefined : t('pos.noPlansBody')} />
  return (
    <>
      {hasClient ? null : <small className="muted">{t('pos.membershipNeedsClient')}</small>}
      <ul className="pos-tiles" aria-label={t('pos.membershipsTab')}>
        {list.map((p) => (
          <li key={p.id}>
            <button type="button" className="pos-tile" onClick={() => onAdd(p)}>
              <strong>{p.name}</strong>
              <span className="muted">
                {t(`pos.memberships.per.${p.interval}`, { price: money(p.price) })} · {benefits(p.benefits)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}

/** The salon's packages on sale: one tap puts one in the cart (it's the chosen client's once paid). */
function PackageTiles({ list, loading, hasClient, money, onAdd }: { list: SessionPackage[]; loading: boolean; hasClient: boolean; money: (v: string) => string; onAdd: (p: SessionPackage) => void }) {
  const { t } = useTranslation()
  if (!list.length) return <Empty icon="layers" title={loading ? t('common.loading') : t('pos.noPackages')} body={loading ? undefined : t('pos.noPackagesBody')} />
  return (
    <>
      {hasClient ? null : <small className="muted">{t('pos.packageNeedsClient')}</small>}
      <ul className="pos-tiles" aria-label={t('pos.packagesTab')}>
        {list.map((p) => (
          <li key={p.id}>
            <button type="button" className="pos-tile" onClick={() => onAdd(p)}>
              <strong>{p.name}</strong>
              <span className="muted">
                {money(p.price)} · {t('pos.packages.sessionsCount', { count: p.sessions })}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}

function LineRow({
  line,
  quoted,
  stylists,
  packages,
  money,
  onChange,
  onRemove,
}: {
  line: CartLine
  quoted?: Quote['items'][number]
  stylists: { id: string; name: string }[]
  /** The client's packages holding this service, with how many sessions each has left for this line. */
  packages: { id: string; name: string; left: number }[]
  money: (v: string | number) => string
  onChange: (patch: Partial<CartLine>) => void
  onRemove: () => void
}) {
  const { t } = useTranslation()
  const [discounting, setDiscounting] = useState(Boolean(line.discount))
  if (line.type === 'package' || line.type === 'membership')
    return (
      <li className="pos-line" data-testid="pos-line" aria-label={line.name}>
        <div className="pos-line-main">
          <div className="grow">
            <strong>{line.name}</strong>
            <small className="muted">{[quoted ? money(quoted.unitPrice) : null, t(line.type === 'membership' ? 'pos.membershipLine' : 'pos.packageLine')].filter(Boolean).join(' · ')}</small>
          </div>
          {line.type === 'package' ? (
            <div className="pos-qty" role="group" aria-label={t('pos.qtyOf', { name: line.name })}>
              <button type="button" className="btn sm ghost" aria-label={t('pos.less')} disabled={line.qty <= 1} onClick={() => onChange({ qty: line.qty - 1 })}>
                <Icon name="minus" size={14} />
              </button>
              <span data-testid="qty">{line.qty}</span>
              <button type="button" className="btn sm ghost" aria-label={t('pos.more')} disabled={line.qty >= 20} onClick={() => onChange({ qty: line.qty + 1 })}>
                <Icon name="plus" size={14} />
              </button>
            </div>
          ) : null}
          <strong className="pos-line-total">{quoted ? money(quoted.total) : '…'}</strong>
          <button type="button" className="btn sm ghost" aria-label={t('pos.remove', { name: line.name })} onClick={onRemove}>
            <Icon name="close" size={14} />
          </button>
        </div>
      </li>
    )
  if (line.type === 'wallet' || line.type === 'gift_card')
    return (
      <li className="pos-line" data-testid="pos-line" aria-label={line.name}>
        <div className="pos-line-main">
          <div className="grow">
            <strong>{line.name}</strong>
            <small className="muted">{t(line.type === 'gift_card' ? 'pos.giftCard.hint' : 'pos.creditHint')}</small>
          </div>
          <input
            className={cx('input sm pos-credit', line.amount && !isMoney(line.amount) && 'invalid')}
            inputMode="decimal"
            placeholder="0.00"
            aria-label={t(line.type === 'gift_card' ? 'pos.giftCard.amount' : 'pos.creditAmount')}
            value={line.amount ?? ''}
            onChange={(e) => onChange({ amount: e.target.value })}
          />
          <strong className="pos-line-total">{quoted ? money(quoted.total) : '…'}</strong>
          <button type="button" className="btn sm ghost" aria-label={t('pos.remove', { name: line.name })} onClick={onRemove}>
            <Icon name="close" size={14} />
          </button>
        </div>
      </li>
    )
  return (
    <li className="pos-line" data-testid="pos-line" aria-label={line.name}>
      <div className="pos-line-main">
        <div className="grow">
          <strong>{line.name}</strong>
          <small className="muted">
            {quoted ? `${money(quoted.unitPrice)}${Number(quoted.discount) > 0 ? ` · −${money(quoted.discount)}` : ''}${quoted.memberPct > 0 ? ` · ${t('pos.memberOff', { pct: quoted.memberPct })}` : ''}` : ''}
          </small>
        </div>
        <div className="pos-qty" role="group" aria-label={t('pos.qtyOf', { name: line.name })}>
          <button type="button" className="btn sm ghost" aria-label={t('pos.less')} disabled={line.qty <= 1} onClick={() => onChange({ qty: line.qty - 1 })}>
            <Icon name="minus" size={14} />
          </button>
          <span data-testid="qty">{line.qty}</span>
          <button type="button" className="btn sm ghost" aria-label={t('pos.more')} onClick={() => onChange({ qty: line.qty + 1 })}>
            <Icon name="plus" size={14} />
          </button>
        </div>
        <strong className="pos-line-total">{quoted ? money(quoted.total) : '…'}</strong>
        <button type="button" className="btn sm ghost" aria-label={t('pos.remove', { name: line.name })} onClick={onRemove}>
          <Icon name="close" size={14} />
        </button>
      </div>
      <div className="pos-line-more">
        <select
          className="input sm"
          aria-label={line.type === 'service' ? t('pos.stylistFor', { name: line.name }) : t('pos.soldBy', { name: line.name })}
          value={line.staffId ?? ''}
          onChange={(e) => onChange({ staffId: e.target.value || null })}
        >
          <option value="">{line.type === 'service' ? t('pos.noStylist') : t('pos.noSeller')}</option>
          {stylists.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {packages.length || line.clientPackageId ? (
          <select
            className="input sm"
            aria-label={t('pos.payWithPackage', { name: line.name })}
            value={line.clientPackageId ?? ''}
            onChange={(e) => {
              const id = e.target.value || null
              onChange({ clientPackageId: id, ...(id ? { discount: null } : {}) })
              if (id) setDiscounting(false)
            }}
          >
            <option value="">{t('pos.noPackage')}</option>
            {packages.map((p) => (
              <option key={p.id} value={p.id} disabled={p.left <= 0 && p.id !== line.clientPackageId}>
                {t('pos.fromPackage', { name: p.name, count: p.left })}
              </option>
            ))}
          </select>
        ) : null}
        {line.clientPackageId ? null : discounting ? (
          <DiscountField
            label={t('pos.discountOn', { name: line.name })}
            value={line.discount}
            onChange={(d) => {
              onChange({ discount: d })
              if (!d) setDiscounting(false)
            }}
            compact
          />
        ) : (
          <button type="button" className="btn sm ghost" onClick={() => (setDiscounting(true), onChange({ discount: { type: 'percent', value: '' } }))}>
            <Icon name="percent" size={14} /> {t('pos.addDiscount')}
          </button>
        )}
      </div>
    </li>
  )
}

/** A discount as a percent or an amount of money; empty removes it. */
/**
 * A coupon the client brings: Apply checks it against the cart (the API says why one doesn't work); once applied it
 * shows what it takes off, and says so if the cart changes so that it no longer works (Charge waits until it's removed).
 */
function CouponField({
  applied,
  quoted,
  problem,
  check,
  money,
  onChange,
}: {
  applied: string | null
  quoted: Quote['coupon']
  problem: string | null
  check: (code: string) => Promise<Quote>
  money: (v: string) => string
  onChange: (code: string | null) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const apply = async (e: FormEvent) => {
    e.preventDefault()
    const c = code.replace(/\s+/g, '').toUpperCase()
    if (!c) return setError(t('pos.coupon.enter'))
    setBusy(true)
    try {
      const r = await check(c)
      onChange(r.coupon?.code ?? c)
      setCode('')
      setError(null)
    } catch (err) {
      setError(apiFields(err).couponCode ?? errorText(err))
    } finally {
      setBusy(false)
    }
  }
  if (applied)
    return (
      <div className="pos-coupon" role="group" aria-label={t('pos.coupon.label')}>
        <p className="pos-coupon-applied" data-testid="coupon-applied">
          <Icon name="tag" size={15} /> <strong>{applied}</strong>
          {quoted ? <span className="muted">{t('pos.coupon.off', { amount: money(quoted.discount) })}</span> : null}
          <button type="button" className="btn sm ghost" aria-label={t('pos.coupon.remove', { code: applied })} onClick={() => onChange(null)}>
            <Icon name="close" size={14} />
          </button>
        </p>
        {problem ? <small className="field-error">{problem}</small> : null}
      </div>
    )
  return (
    <form className="pos-coupon" onSubmit={(e) => void apply(e)} noValidate aria-label={t('pos.coupon.label')}>
      <label className="field-label" htmlFor="pos-coupon">
        {t('pos.coupon.label')}
      </label>
      <div className="pos-discount-row">
        <input
          id="pos-coupon"
          className={cx('input sm', error && 'invalid')}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          value={code}
          placeholder={t('pos.coupon.placeholder')}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'pos-coupon-error' : undefined}
          onChange={(e) => (setCode(e.target.value), setError(null))}
        />
        <button type="submit" className="btn sm" disabled={busy}>
          {t('pos.coupon.apply')}
        </button>
      </div>
      {error ? (
        <small id="pos-coupon-error" className="field-error">
          {error}
        </small>
      ) : null}
    </form>
  )
}

function DiscountField({ label, value, onChange, compact }: { label: string; value: DiscountDraft | null; onChange: (d: DiscountDraft | null) => void; compact?: boolean }) {
  const { t } = useTranslation()
  const type = value?.type ?? 'percent'
  const text = value ? (value.type === 'percent' ? value.value : value.amount) : ''
  const bad = text !== '' && (type === 'percent' ? !(/^\d{1,3}(?:\.\d{1,2})?$/.test(text) && Number(text) <= 100) : !isMoney(text))
  const set = (ty: 'percent' | 'fixed', v: string) => onChange(ty === 'percent' ? { type: 'percent', value: v } : { type: 'fixed', amount: v })
  return (
    <div className={cx('pos-discount', compact && 'compact')} role="group" aria-label={label}>
      {compact ? null : <span className="field-label">{label}</span>}
      <div className="pos-discount-row">
        <Segmented
          label={t('pos.discountType')}
          size="sm"
          value={type}
          onChange={(ty) => set(ty, text)}
          items={[
            { value: 'percent', label: '%' },
            { value: 'fixed', label: t('pos.amount') },
          ]}
        />
        <input className={cx('input sm', bad && 'invalid')} inputMode="decimal" aria-label={t('pos.discountValue', { what: label })} aria-invalid={bad} value={text} placeholder={type === 'percent' ? '10' : '0.00'} onChange={(e) => set(type, e.target.value)} />
        {value ? (
          <button type="button" className="btn sm ghost" aria-label={t('pos.removeDiscount', { what: label })} onClick={() => onChange(null)}>
            <Icon name="close" size={14} />
          </button>
        ) : null}
      </div>
      {bad ? <small className="field-error">{type === 'percent' ? t('pos.badPercent') : t('pos.badAmount')}</small> : null}
    </div>
  )
}
