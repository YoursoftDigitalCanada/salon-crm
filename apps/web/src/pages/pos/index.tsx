import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Empty, Icon, PageHead, SearchInput, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { type Appointment, useServices, useStaff } from '../calendar/data'
import { type Client, type Page, useNav } from '../clients/data'
import {
  addLine,
  type Cart,
  cartBody,
  type CartLine,
  type DiscountDraft,
  emptyCart,
  isMoney,
  type Product,
  type Quote,
  removeLine,
  type Sale,
  updateLine,
} from './data'
import { SalesHistory } from './History'
import { RegisterPage } from './Register'
import { useMoney } from './money'
import { ChargeModal, DoneModal, Row } from './Pay'
import './pos.css'

type Tab = 'services' | 'products'


/**
 * The POS terminal (PLAN.md §2G "POS & checkout", Phase 8): pick services and products (search, or scan a barcode
 * into the search box), the client, the stylist on each service, discounts per line or on the whole cart and a tip.
 * The totals come from the API's quote, worked out exactly as the sale will be; then split the payment over cash,
 * card, UPI or bank, and the sale gets its invoice number.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** /pos: the till; /pos/<appointment id>: checking out that booking; /pos/history: sales so far; /pos/register: the cash register. */
export default function Pos({ param }: { param?: string }) {
  if (param === 'history') return <SalesHistory />
  if (param === 'register') return <RegisterPage />
  const appointmentId = param && UUID.test(param) ? param : undefined
  return <PosPage key={appointmentId ?? 'new'} appointmentId={appointmentId} />
}

function PosPage({ appointmentId }: { appointmentId?: string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const { go, toast } = useNav()
  const services = useServices()
  const staff = useStaff()
  const [tab, setTab] = useState<Tab>('services')
  const [search, setSearch] = useState('')
  const [cart, setCart] = useState<Cart>(emptyCart)
  const [client, setClient] = useState<Client | null>(null)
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
    if (a.client) setClient({ id: a.client.id, name: a.client.name, phone: a.client.phone } as Client)
  }, [appt.data])

  const products = useQuery({
    queryKey: ['pos', 'products', search],
    queryFn: () => api<{ data: Product[] }>(`/products?limit=40${search.trim() ? `&q=${encodeURIComponent(search.trim())}` : ''}`).then((r) => r.data),
    enabled: tab === 'products',
    placeholderData: keepPreviousData,
  })
  const body = cartBody({ ...cart, clientId: client?.id ?? null })
  const quote = useQuery({
    queryKey: ['pos', 'quote', JSON.stringify(body)],
    queryFn: () => api<Quote>('/sales/quote', { body }),
    enabled: cart.lines.length > 0,
    placeholderData: keepPreviousData,
    retry: false,
  })
  const q = cart.lines.length ? quote.data : undefined

  const needle = search.trim().toLowerCase()
  const shownServices = (services.data ?? []).filter((s) => s.isActive && (!needle || s.name.toLowerCase().includes(needle)))
  const stylists = (staff.data ?? []).filter((s) => s.isActive)
  const add = (item: { type: CartLine['type']; refId: string; name: string }) => setCart((c) => addLine(c, item))

  /** A scanner types the barcode and presses Enter: add that product straight away. */
  const scan = async (e: FormEvent) => {
    e.preventDefault()
    const code = search.trim()
    if (!code) return
    if (tab === 'services') {
      if (shownServices.length === 1) {
        add({ type: 'service', refId: shownServices[0]!.id, name: shownServices[0]!.name })
        setSearch('')
      }
      return
    }
    const hit = await api<{ data: Product[] }>(`/products?barcode=${encodeURIComponent(code)}`).then((r) => r.data[0])
    if (hit) {
      add({ type: 'product', refId: hit.id, name: hit.name })
      setSearch('')
    } else if (products.data?.length === 1) {
      add({ type: 'product', refId: products.data[0]!.id, name: products.data[0]!.name })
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
        <button type="button" className="btn ghost" onClick={() => go('pos', 'register')}>
          <Icon name="dollar" size={16} /> {t('pos.register.title')}
        </button>
        <button type="button" className="btn ghost" onClick={() => go('pos', 'history')}>
          <Icon name="receipt" size={16} /> {t('pos.history.open')}
        </button>
      </PageHead>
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
              ]}
            />
            <form onSubmit={(e) => void scan(e)} className="grow" role="search">
              <SearchInput value={search} onChange={setSearch} placeholder={tab === 'products' ? t('pos.searchProducts') : t('pos.searchServices')} />
            </form>
          </div>
          {tab === 'services' ? (
            shownServices.length ? (
              <ul className="pos-tiles" aria-label={t('pos.services')}>
                {shownServices.map((s) => (
                  <li key={s.id}>
                    <button type="button" className="pos-tile" onClick={() => add({ type: 'service', refId: s.id, name: s.name })} style={s.color ? { borderLeftColor: s.color } : undefined}>
                      <strong>{s.name}</strong>
                      <span className="muted">
                        {money(s.price)} · {t('calendar.minutes', { count: s.durationMin })}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty icon="search" title={services.isSuccess ? t('pos.noServices') : t('common.loading')} />
            )
          ) : products.data?.length ? (
            <ul className="pos-tiles" aria-label={t('pos.products')}>
              {products.data.map((p) => (
                <li key={p.id}>
                  <button type="button" className="pos-tile" onClick={() => add({ type: 'product', refId: p.id, name: p.name })}>
                    <strong>{p.name}</strong>
                    <span className="muted">{[money(p.sellPrice), p.brand, p.sku].filter(Boolean).join(' · ')}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <Empty icon="tag" title={products.isSuccess ? (needle ? t('pos.noProductsFound') : t('pos.noProducts')) : t('common.loading')} body={products.isSuccess && !needle ? t('pos.noProductsBody') : undefined} />
          )}
        </Card>

        <Card className="pos-cart" aria-label={t('pos.cart')}>
          <ClientPick client={client} onPick={setClient} />
          {cart.lines.length ? (
            <ul className="pos-lines" aria-label={t('pos.lines')}>
              {cart.lines.map((l, i) => (
                <LineRow
                  key={l.key}
                  line={l}
                  quoted={q?.items[i]}
                  stylists={stylists}
                  money={money}
                  onChange={(patch) => setCart((c) => updateLine(c, l.key, patch))}
                  onRemove={() => setCart((c) => removeLine(c, l.key))}
                />
              ))}
            </ul>
          ) : (
            <Empty icon="receipt" title={t('pos.emptyCart')} body={t('pos.emptyCartBody')} />
          )}

          {cart.lines.length ? (
            <div className="pos-extras">
              <DiscountField label={t('pos.cartDiscount')} value={cart.cartDiscount} onChange={(d) => setCart((c) => ({ ...c, cartDiscount: d }))} />
              <div className="field pos-tip">
                <label className="field-label" htmlFor="pos-tip">
                  {t('pos.tip')}
                </label>
                <input id="pos-tip" className={cx('input', cart.tip && !isMoney(cart.tip) && 'invalid')} inputMode="decimal" value={cart.tip} placeholder="0.00" onChange={(e) => setCart((c) => ({ ...c, tip: e.target.value }))} />
              </div>
            </div>
          ) : null}

          {quote.error && cart.lines.length ? <Alert tone="error">{errorText(quote.error)}</Alert> : null}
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
            <button type="button" className="btn accent grow" disabled={!q || quote.isFetching || Boolean(quote.error)} onClick={() => setCharging(true)}>
              <Icon name="dollar" size={16} /> {q ? t('pos.charge', { amount: money(q.due) }) : t('pos.chargeEmpty')}
            </button>
          </div>
        </Card>
      </div>

      {charging && q ? (
        <ChargeModal
          due={q.due}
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

function LineRow({
  line,
  quoted,
  stylists,
  money,
  onChange,
  onRemove,
}: {
  line: CartLine
  quoted?: Quote['items'][number]
  stylists: { id: string; name: string }[]
  money: (v: string | number) => string
  onChange: (patch: Partial<CartLine>) => void
  onRemove: () => void
}) {
  const { t } = useTranslation()
  const [discounting, setDiscounting] = useState(Boolean(line.discount))
  return (
    <li className="pos-line" data-testid="pos-line" aria-label={line.name}>
      <div className="pos-line-main">
        <div className="grow">
          <strong>{line.name}</strong>
          <small className="muted">
            {quoted ? `${money(quoted.unitPrice)}${Number(quoted.discount) > 0 ? ` · −${money(quoted.discount)}` : ''}` : ''}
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
        {discounting ? (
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
