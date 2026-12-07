import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { cashMovementSchema, registerCloseSchema, registerOpenSchema } from '@salon/shared'
import { Alert, apiFields, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Empty, Icon, Modal, PageHead, Select } from '../../components/typed'
import { api } from '../../lib/api'
import { useBranches } from '../calendar/data'
import { useNav } from '../clients/data'
import { overShort, type RegisterList, type RegisterSession, type ZReport } from './data'
import { useMoney } from './money'
import { Row } from './Pay'

const KEY = ['register'] as const
/** Ways of paying the till already has words for; the others (gift card, wallet, loyalty) are named here. */
const TILL = ['cash', 'card', 'upi', 'bank', 'online']

/**
 * The cash register of a branch (PLAN.md §2G "day-end cash register close (Z-report)"): open it with the float, put
 * cash in or take it out with a reason, then count the drawer at the end of the day. The Z-report adds up what the
 * branch took by way of paying, what went back, the sales and their taxes; closing keeps it as it was, over or short.
 */
export function RegisterPage() {
  const { t } = useTranslation()
  const { go } = useNav()
  const errorText = useErrorText()
  const branches = useBranches()
  const live = (branches.data ?? []).filter((b) => (b as { isActive?: boolean }).isActive !== false)
  const [picked, setPicked] = useState<string | null>(null)
  const branchId = picked ?? live.find((b) => b.isDefault)?.id ?? live[0]?.id ?? null
  const current = useQuery({
    queryKey: [...KEY, 'current', branchId],
    queryFn: () => api<{ session: RegisterSession | null }>(`/register-sessions/current?branchId=${branchId}`).then((r) => r.session),
    enabled: Boolean(branchId),
    refetchInterval: 60_000,
  })
  const [shown, setShown] = useState<RegisterSession | null>(null)

  return (
    <>
      <PageHead title={t('pos.register.title')} sub={t('pos.register.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('pos')}>
          <Icon name="arrowLeft" size={16} /> {t('pos.history.back')}
        </button>
      </PageHead>
      {live.length > 1 ? (
        <div className="pos-filters">
          <Select label={t('pos.register.branch')} icon="pin" value={branchId ?? ''} onChange={setPicked} options={live.map((b) => ({ value: b.id, label: b.name }))} />
        </div>
      ) : null}
      {current.error ? <Alert tone="error">{errorText(current.error)}</Alert> : null}
      {current.isSuccess && branchId ? current.data ? <OpenRegister session={current.data} onClosed={setShown} /> : <OpenForm branchId={branchId} /> : null}
      {branchId ? <ClosedList branchId={branchId} onOpen={setShown} /> : null}
      {shown ? <ZModal session={shown} onClose={() => setShown(null)} /> : null}
    </>
  )
}

function OpenForm({ branchId }: { branchId: string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [float, setFloat] = useState('')
  const [error, setError] = useState<string | null>(null)
  const run = useMutation({
    mutationFn: (body: unknown) => api<RegisterSession>('/register-sessions', { body }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
    onError: (err) => setError(apiFields(err).openingCash ?? null),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = registerOpenSchema.safeParse({ branchId, openingCash: float })
    if (!p.success) return setError(zodFields(p.error.issues).openingCash ?? null)
    setError(null)
    run.mutate(p.data)
  }
  const failure = run.error && !apiFields(run.error).openingCash ? errorText(run.error) : null
  return (
    <Card className="pos-register-card">
      <CardHead title={t('pos.register.closedTitle')} sub={t('pos.register.closedSub')} />
      <form className="pos-register-open" onSubmit={submit} noValidate aria-label={t('pos.register.open')}>
        <div className="field">
          <label className="field-label" htmlFor="reg-float">
            {t('pos.register.float')}
          </label>
          <div className="st-inline">
            <input id="reg-float" className={error ? 'input invalid' : 'input'} inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} placeholder="0.00" aria-invalid={error ? true : undefined} aria-describedby="reg-float-msg" />
            <button type="submit" className="btn accent" disabled={run.isPending}>
              <Icon name="key" size={16} /> {t('pos.register.open')}
            </button>
          </div>
          <small id="reg-float-msg" className={error ? 'field-error' : 'field-hint'}>
            {error ?? t('pos.register.floatHint')}
          </small>
        </div>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
      </form>
    </Card>
  )
}

function OpenRegister({ session: s, onClosed }: { session: RegisterSession; onClosed: (s: RegisterSession) => void }) {
  const { t, i18n } = useTranslation()
  const money = useMoney()
  const [step, setStep] = useState<null | 'cash_in' | 'cash_out' | 'close'>(null)
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))
  return (
    <>
      <Card className="pos-register-card" aria-label={t('pos.register.openTitle')}>
        <CardHead
          title={t('pos.register.openTitle')}
          sub={s.openedByName ? t('pos.register.openSince', { when: when(s.openedAt), name: s.openedByName }) : t('pos.register.openSinceNoName', { when: when(s.openedAt) })}
        />
        <dl className="pos-totals" data-testid="drawer">
          <Row label={t('pos.register.float')} value={money(s.openingCash)} />
          <Row label={t('pos.register.cashTaken')} value={money(cashOf(s.report).taken)} />
          {Number(cashOf(s.report).refunded) > 0 ? <Row label={t('pos.register.cashBack')} value={`-${money(cashOf(s.report).refunded)}`} /> : null}
          {Number(s.report.cashIn) > 0 ? <Row label={t('pos.register.cashIn')} value={money(s.report.cashIn)} /> : null}
          {Number(s.report.cashOut) > 0 ? <Row label={t('pos.register.cashOut')} value={`-${money(s.report.cashOut)}`} /> : null}
          <Row grand label={t('pos.register.expected')} value={money(s.report.expectedCash)} testId="expected" />
        </dl>
        <div className="pos-register-actions">
          <button type="button" className="btn outline" onClick={() => setStep('cash_in')}>
            <Icon name="plus" size={15} /> {t('pos.register.cashIn')}
          </button>
          <button type="button" className="btn outline" onClick={() => setStep('cash_out')}>
            <Icon name="minus" size={15} /> {t('pos.register.cashOut')}
          </button>
          <button type="button" className="btn accent" onClick={() => setStep('close')}>
            <Icon name="lock" size={15} /> {t('pos.register.close')}
          </button>
        </div>
        {s.movements.length ? (
          <ul className="pos-moves" aria-label={t('pos.register.moves')}>
            {s.movements.map((m) => (
              <li key={m.id}>
                <span className="grow">
                  <span>{m.reason}</span>
                  <small className="muted">
                    {when(m.createdAt)}
                    {m.createdByName ? ` · ${m.createdByName}` : ''}
                  </small>
                </span>
                <strong>{m.type === 'cash_out' ? `-${money(m.amount)}` : money(m.amount)}</strong>
              </li>
            ))}
          </ul>
        ) : null}
      </Card>
      <Card className="pos-register-card">
        <CardHead title={t('pos.register.soFar')} />
        <ZReportView report={s.report} />
      </Card>
      {step === 'cash_in' || step === 'cash_out' ? <CashModal session={s} type={step} onClose={() => setStep(null)} /> : null}
      {step === 'close' ? <CloseModal session={s} onClose={() => setStep(null)} onClosed={(x) => (setStep(null), onClosed(x))} /> : null}
    </>
  )
}

const cashOf = (r: ZReport) => r.methods.find((m) => m.method === 'cash') ?? { taken: '0', refunded: '0' }

function CashModal({ session, type, onClose }: { session: RegisterSession; type: 'cash_in' | 'cash_out'; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const run = useMutation({
    mutationFn: (body: unknown) => api<RegisterSession>(`/register-sessions/${session.id}/cash`, { body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: KEY })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = cashMovementSchema.safeParse({ type, amount, reason })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    run.mutate(p.data)
  }
  const failure = run.error && !Object.keys(apiFields(run.error)).length ? errorText(run.error) : null
  const title = t(type === 'cash_in' ? 'pos.register.cashInTitle' : 'pos.register.cashOutTitle')
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      sub={t('pos.register.inDrawer', { amount: money(session.report.expectedCash) })}
      icon={type === 'cash_in' ? 'plus' : 'minus'}
      width={420}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="cash-form" className="btn accent" disabled={run.isPending}>
            {title}
          </button>
        </>
      }
    >
      <form id="cash-form" className="form" onSubmit={submit} noValidate aria-label={title}>
        <div className="field">
          <label className="field-label" htmlFor="cash-amount">
            {t('pos.register.amount')}
          </label>
          <input id="cash-amount" className={errors.amount ? 'input invalid' : 'input'} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
          {errors.amount ? <small className="field-error">{errors.amount}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="cash-reason">
            {t('pos.register.reason')}
          </label>
          <input id="cash-reason" className={errors.reason ? 'input invalid' : 'input'} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t(type === 'cash_in' ? 'pos.register.cashInExample' : 'pos.register.cashOutExample')} />
          {errors.reason ? <small className="field-error">{errors.reason}</small> : null}
        </div>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
      </form>
    </Modal>
  )
}

function CloseModal({ session, onClose, onClosed }: { session: RegisterSession; onClose: () => void; onClosed: (s: RegisterSession) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const [counted, setCounted] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const diff = overShort(counted, session.report.expectedCash)
  const run = useMutation({
    mutationFn: (body: unknown) => api<RegisterSession>(`/register-sessions/${session.id}/close`, { body }),
    onSuccess: (x) => {
      void qc.invalidateQueries({ queryKey: KEY })
      onClosed(x)
    },
    onError: (err) => setError(apiFields(err).closingCash ?? null),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = registerCloseSchema.safeParse({ closingCash: counted, note })
    if (!p.success) return setError(zodFields(p.error.issues).closingCash ?? null)
    setError(null)
    run.mutate(p.data)
  }
  const failure = run.error && !apiFields(run.error).closingCash ? errorText(run.error) : null
  return (
    <Modal
      open
      onClose={onClose}
      title={t('pos.register.closeTitle')}
      sub={t('pos.register.closeSub')}
      icon="lock"
      width={460}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="close-form" className="btn accent" disabled={run.isPending}>
            {t('pos.register.closeAction')}
          </button>
        </>
      }
    >
      <form id="close-form" className="form" onSubmit={submit} noValidate aria-label={t('pos.register.closeTitle')}>
        <dl className="pos-totals">
          <Row label={t('pos.register.expected')} value={money(session.report.expectedCash)} />
        </dl>
        <div className="field">
          <label className="field-label" htmlFor="close-counted">
            {t('pos.register.counted')}
          </label>
          <input id="close-counted" className={error ? 'input invalid' : 'input'} inputMode="decimal" value={counted} onChange={(e) => setCounted(e.target.value)} aria-invalid={error ? true : undefined} autoFocus />
          {error ? <small className="field-error">{error}</small> : null}
        </div>
        {diff !== null ? (
          <p className={diff === 0 ? 'pos-diff even' : diff > 0 ? 'pos-diff over' : 'pos-diff short'} data-testid="over-short" role="status">
            {diff === 0 ? t('pos.register.even') : t(diff > 0 ? 'pos.register.over' : 'pos.register.short', { amount: money(Math.abs(diff) / 100) })}
          </p>
        ) : null}
        <div className="field">
          <label className="field-label" htmlFor="close-note">
            {t('pos.register.note')}
          </label>
          <input id="close-note" className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('pos.register.noteExample')} />
        </div>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
      </form>
    </Modal>
  )
}

/** The Z-report: what the branch took by way of paying, the sales and their taxes, and the drawer. */
export function ZReportView({ report: r }: { report: ZReport }) {
  const { t } = useTranslation()
  const money = useMoney()
  const label = (m: string) => (TILL.includes(m) ? t(`pos.method.${m}`) : t(`pos.register.method.${m}`))
  return (
    <div className="pos-z" data-testid="z-report">
      <h4>{t('pos.register.byMethod')}</h4>
      {r.methods.length ? (
        <table className="pos-z-table">
          <thead>
            <tr>
              <th scope="col">{t('pos.register.method.title')}</th>
              <th scope="col">{t('pos.register.payments')}</th>
              <th scope="col">{t('pos.register.taken')}</th>
              <th scope="col">{t('pos.register.givenBack')}</th>
              <th scope="col">{t('pos.register.net')}</th>
            </tr>
          </thead>
          <tbody>
            {r.methods.map((m) => (
              <tr key={m.method}>
                <th scope="row">{label(m.method)}</th>
                <td>{m.payments}</td>
                <td>{money(m.taken)}</td>
                <td>{Number(m.refunded) ? `-${money(m.refunded)}` : '—'}</td>
                <td>{money(m.net)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted">{t('pos.register.noPayments')}</p>
      )}
      <h4>{t('pos.register.sales')}</h4>
      <dl className="pos-totals">
        <Row label={t('pos.register.salesCount')} value={String(r.sales.count)} />
        {r.sales.voided ? <Row label={t('pos.register.voided')} value={String(r.sales.voided)} /> : null}
        <Row label={t('pos.subtotal')} value={money(r.sales.subtotal)} />
        {Number(r.sales.discounts) ? <Row label={t('pos.register.discounts')} value={`-${money(r.sales.discounts)}`} /> : null}
        {r.sales.taxes.map((x) => (
          <Row key={`${x.code}${x.rate}`} label={`${x.name} ${x.rate} %`} value={money(x.amount)} />
        ))}
        {Number(r.sales.tips) ? <Row label={t('pos.tip')} value={money(r.sales.tips)} /> : null}
        <Row grand label={t('pos.total')} value={money(r.sales.total)} />
      </dl>
      <h4>{t('pos.register.drawer')}</h4>
      <dl className="pos-totals">
        <Row label={t('pos.register.float')} value={money(r.openingCash)} />
        <Row label={t('pos.register.cashIn')} value={money(r.cashIn)} />
        <Row label={t('pos.register.cashOut')} value={`-${money(r.cashOut)}`} />
        <Row label={t('pos.register.expected')} value={money(r.expectedCash)} />
        {r.countedCash !== undefined ? <Row label={t('pos.register.counted')} value={money(r.countedCash)} /> : null}
        {r.difference !== undefined ? (
          <Row grand label={Number(r.difference) === 0 ? t('pos.register.evenShort') : Number(r.difference) > 0 ? t('pos.register.overShort') : t('pos.register.shortShort')} value={money(r.difference)} testId="difference" />
        ) : null}
      </dl>
    </div>
  )
}

function ZModal({ session: s, onClose }: { session: RegisterSession; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
  return (
    <Modal
      open
      onClose={onClose}
      title={t('pos.register.zTitle')}
      sub={`${when(s.openedAt)} – ${s.closedAt ? when(s.closedAt) : ''}${s.closedByName ? ` · ${s.closedByName}` : ''}`}
      icon="receipt"
      width={560}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={() => window.print()}>
            <Icon name="receipt" size={15} /> {t('pos.receipt.print')}
          </button>
          <button type="button" className="btn accent" onClick={onClose} autoFocus>
            {t('pos.history.done')}
          </button>
        </>
      }
    >
      <div className="pos-z-print">
        <ZReportView report={s.report} />
        {s.note ? <p className="muted">{s.note}</p> : null}
      </div>
    </Modal>
  )
}

function ClosedList({ branchId, onOpen }: { branchId: string; onOpen: (s: RegisterSession) => void }) {
  const { t, i18n } = useTranslation()
  const money = useMoney()
  const list = useInfiniteQuery({
    queryKey: [...KEY, 'closed', branchId],
    queryFn: ({ pageParam }) => api<RegisterList>(`/register-sessions?status=closed&branchId=${branchId}&limit=20${pageParam ? `&before=${pageParam}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
  })
  const rows = list.data?.pages.flatMap((p) => p.data) ?? []
  const day = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso))
  return (
    <Card className="pos-register-card">
      <CardHead title={t('pos.register.past')} />
      {list.isSuccess && !rows.length ? (
        <Empty icon="receipt" title={t('pos.register.noneClosed')} />
      ) : (
        <ul className="pos-sales" aria-label={t('pos.register.past')}>
          {rows.map((s) => {
            const d = Number(s.difference ?? 0)
            return (
              <li key={s.id}>
                <button type="button" className="pos-sale" onClick={() => onOpen(s)} data-testid="register-row">
                  <span className="grow">
                    <span>{day(s.openedAt)}</span>
                    <small className="muted">{t('pos.register.rowSub', { count: s.report.sales.count, name: s.closedByName ?? '' })}</small>
                  </span>
                  <Chip tone={d === 0 ? 'green' : d > 0 ? 'blue' : 'red'} dot>
                    {d === 0 ? t('pos.register.evenShort') : `${d > 0 ? '+' : '-'}${money(Math.abs(d))}`}
                  </Chip>
                  <strong className="pos-sale-total">{money(s.report.takenTotal)}</strong>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {list.hasNextPage ? (
        <button type="button" className="btn ghost block" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          {t('pos.history.more')}
        </button>
      ) : null}
    </Card>
  )
}
