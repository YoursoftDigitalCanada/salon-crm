import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { staffCreateSchema, staffServicesSchema, staffShiftsSchema, staffUpdateSchema, timeOffCreateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { WEEK_ORDER } from '../../lib/hours'
import { zonedToIso } from '../../lib/zoned'
import { Confirm, PanelPending, Pick } from './common'
import '../../styles/pages/settings-salon.css'

interface Staff {
  id: string
  name: string
  title: string | null
  phone: string | null
  email: string | null
  color: string | null
  bio: string | null
  branchId: string | null
  isBookable: boolean
  isActive: boolean
  memberId: string | null
  commissionServicePct?: string
  commissionProductPct?: string
}
interface Shift {
  weekday: number
  startTime: string
  endTime: string
  breakStart: string | null
  breakEnd: string | null
  validFrom: string | null
  validTo: string | null
}
interface StaffService {
  serviceId: string
  priceOverride: string | null
  durationOverride: number | null
}
type StaffDetail = Staff & { shifts: Shift[]; services: StaffService[] }
interface TimeOff {
  id: string
  startsAt: string
  endsAt: string
  reason: string | null
}
interface Branch {
  id: string
  name: string
  timezone: string
  isDefault: boolean
}
interface Service {
  id: string
  name: string
  durationMin: number
  price: string
  priceType: string
  isActive: boolean
}
interface Member {
  id: string
  name: string
  email: string
  role: string
  staffId: string | null
}

const K = {
  staff: ['settings', 'staff'] as const,
  one: (id: string) => ['settings', 'staff', id] as const,
  timeOff: (id: string) => ['settings', 'staff', id, 'time-off'] as const,
  feed: (id: string) => ['settings', 'staff', id, 'ics'] as const,
  gcal: (id: string) => ['settings', 'staff', id, 'gcal'] as const,
  branches: ['settings', 'branches'] as const,
  services: ['settings', 'services'] as const,
  members: ['settings', 'members'] as const,
}
const list =
  <T,>(path: string) =>
  () =>
    api<{ data: T[] }>(path).then((r) => r.data)
const SWATCHES = ['#7c5cff', '#4f7cff', '#14b8a6', '#22c55e', '#f59e0b', '#f43f5e', '#ec4899', '#64748b']
/** API field errors keyed by their full path ("shifts.2.startTime"), as the server sends them. */
const pathFields = (issues: { path: (string | number)[]; message: string }[]) => {
  const out: Record<string, string> = {}
  for (const i of issues) out[i.path.join('.')] ??= i.message
  return out
}

type Ctx = { staff: Staff[]; branches: Branch[]; services: Service[]; members: Member[] | null; canEdit: boolean }

/** Settings → Staff: the people who take bookings, their weekly shifts, the services they do and their time off (PLAN.md §6 "Staff"). */
export default function StaffPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  // Linking a profile to a login lists the team, which only people who manage the team can read.
  const canLink = canEdit && can('team.manage')
  // Google sends the browser back here after connecting a stylist's calendar (?gcal=connected|denied|expired|failed&staff=…).
  const [params, setParams] = useSearchParams()
  const gcalOutcome = params.get('gcal')
  const staff = useQuery({ queryKey: K.staff, queryFn: list<Staff>('/staff') })
  const branches = useQuery({ queryKey: K.branches, queryFn: list<Branch>('/branches') })
  const services = useQuery({ queryKey: K.services, queryFn: list<Service>('/services') })
  const members = useQuery({ queryKey: K.members, queryFn: list<Member>('/members'), enabled: canLink })
  const all = canLink ? [staff, branches, services, members] : [staff, branches, services]
  const failed = all.find((q) => q.isError)
  if (all.some((q) => !q.data)) return <PanelPending error={failed?.error} retry={() => all.forEach((q) => void q.refetch())} />
  const ctx: Ctx = { staff: staff.data!, branches: branches.data!, services: services.data!, members: canLink ? members.data! : null, canEdit }
  return (
    <>
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      {gcalOutcome && ['connected', 'denied', 'expired', 'failed'].includes(gcalOutcome) ? (
        <div className="st-gcal-result">
          <Alert tone={gcalOutcome === 'connected' ? 'success' : 'error'}>{t(`settings.staff.gcal.result.${gcalOutcome}`, { name: staff.data!.find((x) => x.id === params.get('staff'))?.name ?? '' })}</Alert>
          <button type="button" className="btn ghost sm" onClick={() => setParams({}, { replace: true })} aria-label={t('settings.staff.gcal.dismiss')}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : null}
      <StaffCard {...ctx} />
    </>
  )
}

/** The zone a person's times are typed in: their branch's, else the main branch's, else the salon's. */
function useZone(branches: Branch[]) {
  const { session } = useAuth()
  return (s: Staff) => branches.find((b) => b.id === s.branchId)?.timezone ?? branches.find((b) => b.isDefault)?.timezone ?? session?.tenant?.timezone ?? 'UTC'
}

type Open = { kind: 'edit' | 'shifts' | 'services' | 'timeOff' | 'feed' | 'remove'; staff: Staff } | { kind: 'new' } | null

function StaffCard(ctx: Ctx) {
  const { staff, branches, canEdit } = ctx
  const { t } = useTranslation()
  const zone = useZone(branches)
  const [open, setOpen] = useState<Open>(null)
  const branchName = (id: string | null) => (id ? (branches.find((b) => b.id === id)?.name ?? '') : t('settings.staff.everyBranch'))
  const close = () => setOpen(null)
  const actions = (s: Staff) =>
    [
      { kind: 'edit', icon: 'pencil', label: t('settings.staff.editOne', { name: s.name }) },
      { kind: 'shifts', icon: 'clock', label: t('settings.staff.shiftsFor', { name: s.name }) },
      { kind: 'services', icon: 'tag', label: t('settings.staff.servicesFor', { name: s.name }) },
      { kind: 'timeOff', icon: 'calendar', label: t('settings.staff.timeOffFor', { name: s.name }) },
      { kind: 'feed', icon: 'link', label: t('settings.staff.calendars.for', { name: s.name }) },
      { kind: 'remove', icon: 'trash', label: t('settings.staff.removeOne', { name: s.name }) },
    ] as const
  return (
    <Card className="st-card" d={120}>
      <CardHead title={t('settings.staff.title')} sub={t('settings.staff.sub')}>
        {canEdit ? (
          <button type="button" className="btn accent sm" onClick={() => setOpen({ kind: 'new' })}>
            <Icon name="userPlus" size={14} stroke={2.4} /> {t('settings.staff.add')}
          </button>
        ) : null}
      </CardHead>
      {staff.length === 0 ? <p className="field-hint">{t('settings.staff.none')}</p> : null}
      <ul className="st-list" aria-label={t('settings.staff.title')}>
        {staff.map((s) => (
          <li key={s.id} className="st-row" data-testid="staff-row">
            <span className="st-dot" style={{ background: s.color ?? 'var(--soft-2)' }} aria-hidden="true" />
            <div>
              <strong>{s.name}</strong>
              <small>{[s.title, branchName(s.branchId)].filter(Boolean).join(' · ')}</small>
            </div>
            {!s.isActive ? <Chip>{t('settings.staff.inactive')}</Chip> : !s.isBookable ? <Chip>{t('settings.staff.notBookable')}</Chip> : null}
            {s.memberId ? <Chip tone="accent">{t('settings.staff.hasLogin')}</Chip> : null}
            {canEdit ? (
              <div className="st-actions">
                {actions(s).map((a) => (
                  <button key={a.kind} type="button" className="btn ghost sm" onClick={() => setOpen({ kind: a.kind, staff: s })} aria-label={a.label} title={a.label}>
                    <Icon name={a.icon} size={14} />
                  </button>
                ))}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {open?.kind === 'new' ? <StaffForm person={null} {...ctx} onClose={close} /> : null}
      {open?.kind === 'edit' ? <StaffForm person={open.staff} {...ctx} onClose={close} /> : null}
      {open?.kind === 'shifts' ? <ShiftsForm person={open.staff} onClose={close} /> : null}
      {open?.kind === 'services' ? <ServicesForm person={open.staff} services={ctx.services} onClose={close} /> : null}
      {open?.kind === 'timeOff' ? <TimeOffDialog person={open.staff} zone={zone(open.staff)} onClose={close} /> : null}
      {open?.kind === 'feed' ? <FeedDialog person={open.staff} onClose={close} /> : null}
      {open?.kind === 'remove' ? (
        <Confirm
          title={t('settings.staff.removeTitle', { name: open.staff.name })}
          body={t('settings.staff.removeBody')}
          action={t('settings.staff.remove')}
          run={() => api(`/staff/${open.staff.id}`, { method: 'DELETE' })}
          onClose={close}
        />
      ) : null}
    </Card>
  )
}

/** Put a saved row into a cached list (or append it) so a dialog reopened right away shows what was saved. */
function upsert<T extends { id: string }>(old: T[] | undefined, saved: T) {
  return old ? (old.some((x) => x.id === saved.id) ? old.map((x) => (x.id === saved.id ? saved : x)) : [...old, saved]) : old
}

/* ---------------- profile ---------------- */

interface ProfileForm {
  name: string
  title: string
  phone: string
  email: string
  color: string | null
  bio: string
  branchId: string
  commissionServicePct: string
  commissionProductPct: string
  isBookable: boolean
  isActive: boolean
  memberId: string
}

function StaffForm({ person, branches, members, staff, onClose }: Ctx & { person: Staff | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [v, setV] = useState<ProfileForm>(() => ({
    name: person?.name ?? '',
    title: person?.title ?? '',
    phone: person?.phone ?? '',
    email: person?.email ?? '',
    color: person?.color ?? SWATCHES[staff.length % SWATCHES.length]!,
    bio: person?.bio ?? '',
    branchId: person?.branchId ?? '',
    commissionServicePct: person?.commissionServicePct !== undefined ? String(Number(person.commissionServicePct)) : '0',
    commissionProductPct: person?.commissionProductPct !== undefined ? String(Number(person.commissionProductPct)) : '0',
    isBookable: person?.isBookable ?? true,
    isActive: person?.isActive ?? true,
    memberId: person?.memberId ?? '',
  }))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const set = <F extends keyof ProfileForm>(k: F, value: ProfileForm[F]) => setV((cur) => ({ ...cur, [k]: value }))
  const save = useMutation({
    mutationFn: (body: unknown) => (person ? api<Staff>(`/staff/${person.id}`, { method: 'PATCH', body }) : api<Staff>('/staff', { body })),
    onSuccess: (saved) => {
      qc.setQueryData<Staff[]>(K.staff, (old) => upsert(old, saved))
      void qc.invalidateQueries({ queryKey: ['settings'] })
      onClose()
    },
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const body = {
      name: v.name,
      title: v.title,
      phone: v.phone,
      email: v.email,
      color: v.color,
      bio: v.bio,
      branchId: v.branchId || null,
      commissionServicePct: v.commissionServicePct,
      commissionProductPct: v.commissionProductPct,
      isBookable: v.isBookable,
      isActive: v.isActive,
      // Only sent when the login list could be read; otherwise the link stays as it is.
      ...(members ? { memberId: v.memberId || null } : {}),
    }
    const p = (person ? staffUpdateSchema : staffCreateSchema).safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = person ? t('settings.staff.editOne', { name: person.name }) : t('settings.staff.add')
  return (
    <Modal open onClose={onClose} title={title} icon="user" width={640}>
      <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={title}>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <div className="field-row">
          <TextField label={t('settings.staff.name')} name="name" value={v.name} onChange={(e) => set('name', e.target.value)} error={errors.name} maxLength={100} autoFocus />
          <TextField
            label={t('settings.staff.jobTitle')}
            name="title"
            placeholder={t('settings.staff.jobTitleExample')}
            value={v.title}
            onChange={(e) => set('title', e.target.value)}
            error={errors.title}
            maxLength={80}
          />
        </div>
        <div className="field-row">
          <TextField label={t('settings.staff.phone')} name="phone" type="tel" inputMode="tel" placeholder="+919876543210" value={v.phone} onChange={(e) => set('phone', e.target.value)} error={errors.phone} />
          <TextField label={t('settings.staff.email')} name="email" type="email" value={v.email} onChange={(e) => set('email', e.target.value)} error={errors.email} maxLength={254} />
        </div>
        <div className="field-row">
          <Pick label={t('settings.staff.branch')} value={v.branchId} onChange={(x) => set('branchId', x)} error={errors.branchId}>
            <option value="">{t('settings.staff.everyBranch')}</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </Pick>
          {members ? (
            <Pick label={t('settings.staff.login')} value={v.memberId} onChange={(x) => set('memberId', x)} error={errors.memberId}>
              <option value="">{t('settings.staff.noLogin')}</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} · {m.email}
                </option>
              ))}
            </Pick>
          ) : (
            <span />
          )}
        </div>
        <div className="field-row">
          <TextField
            label={t('settings.staff.commissionService')}
            name="commissionServicePct"
            inputMode="decimal"
            value={v.commissionServicePct}
            onChange={(e) => set('commissionServicePct', e.target.value)}
            error={errors.commissionServicePct}
          />
          <TextField
            label={t('settings.staff.commissionProduct')}
            name="commissionProductPct"
            inputMode="decimal"
            value={v.commissionProductPct}
            onChange={(e) => set('commissionProductPct', e.target.value)}
            error={errors.commissionProductPct}
            hint={t('settings.staff.commissionHint')}
          />
        </div>
        <div className="field">
          <span className="field-label">{t('settings.staff.colour')}</span>
          <div className="swatches">
            {SWATCHES.map((c) => (
              <button key={c} type="button" className="swatch" style={{ background: c }} aria-label={c} aria-pressed={v.color === c} onClick={() => set('color', c)} />
            ))}
          </div>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="sf-bio">
            {t('settings.staff.bio')}
          </label>
          <textarea id="sf-bio" className="input" rows={3} maxLength={1000} value={v.bio} onChange={(e) => set('bio', e.target.value)} />
        </div>
        <label className="st-check">
          <input type="checkbox" checked={v.isBookable} onChange={(e) => set('isBookable', e.target.checked)} />
          <span>
            {t('settings.staff.bookable')}
            <small className="field-hint">{t('settings.staff.bookableHint')}</small>
          </span>
        </label>
        <label className="st-check">
          <input type="checkbox" checked={v.isActive} onChange={(e) => set('isActive', e.target.checked)} />
          <span>
            {t('settings.staff.active')}
            <small className="field-hint">{t('settings.staff.activeHint')}</small>
          </span>
        </label>
        <div className="st-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" className="btn accent" disabled={save.isPending}>
            <Icon name="check" size={16} stroke={2.4} /> {person ? t('settings.saveChanges') : t('settings.staff.add')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

/* ---------------- weekly shifts ---------------- */

type ShiftRow = { [F in keyof Shift]: string }
const toRow = (s: Shift): ShiftRow => ({
  weekday: String(s.weekday),
  startTime: s.startTime,
  endTime: s.endTime,
  breakStart: s.breakStart ?? '',
  breakEnd: s.breakEnd ?? '',
  validFrom: s.validFrom ?? '',
  validTo: s.validTo ?? '',
})
const SHIFT_FIELDS = ['startTime', 'endTime', 'breakStart', 'breakEnd', 'validFrom', 'validTo'] as const

function ShiftsForm({ person, onClose }: { person: Staff; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: K.one(person.id), queryFn: () => api<StaffDetail>(`/staff/${person.id}`) })
  const [edits, setEdits] = useState<ShiftRow[] | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const rows = edits ?? (q.data?.shifts ?? []).map(toRow)
  const dayName = (wd: number) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: 'long' }).format(new Date(Date.UTC(2024, 0, 7 + wd)))
  const save = useMutation({
    mutationFn: (body: unknown) => api<{ shifts: Shift[] }>(`/staff/${person.id}/shifts`, { method: 'PUT', body }),
    onSuccess: (r) => {
      qc.setQueryData<StaffDetail>(K.one(person.id), (old) => (old ? { ...old, shifts: r.shifts } : old))
      void qc.invalidateQueries({ queryKey: ['settings'] })
      onClose()
    },
  })
  const patch = (i: number, p: Partial<ShiftRow>) => setEdits(rows.map((r, j) => (j === i ? { ...r, ...p } : r)))
  const add = () => {
    const last = rows[rows.length - 1]
    // The next working day after the last row, Monday first; same hours, so a week fills in a few clicks.
    const next = last ? WEEK_ORDER[(WEEK_ORDER.indexOf(Number(last.weekday)) + 1) % 7]! : 1
    setEdits([...rows, { weekday: String(next), startTime: last?.startTime ?? '10:00', endTime: last?.endTime ?? '19:00', breakStart: last?.breakStart ?? '', breakEnd: last?.breakEnd ?? '', validFrom: '', validTo: '' }])
  }
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const body = {
      shifts: rows.map((r) => ({
        weekday: Number(r.weekday),
        startTime: r.startTime,
        endTime: r.endTime,
        breakStart: r.breakStart || null,
        breakEnd: r.breakEnd || null,
        validFrom: r.validFrom || null,
        validTo: r.validTo || null,
      })),
    }
    const p = staffShiftsSchema.safeParse(body)
    if (!p.success) return setErrors(pathFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : (errors.shifts ?? null)
  const title = t('settings.staff.shiftsFor', { name: person.name })
  const label = (i: number, f: string) => t('settings.staff.shiftField', { n: i + 1, field: t(`settings.staff.shiftFields.${f}`) })
  return (
    <Modal open onClose={onClose} title={title} sub={t('settings.staff.shiftsSub')} icon="clock" width={860}>
      {!q.data ? (
        q.error ? (
          <Alert tone="error">{errorText(q.error)}</Alert>
        ) : (
          <p className="field-hint">{t('common.loading')}</p>
        )
      ) : (
        <form className="form" onSubmit={onSubmit} noValidate aria-label={title}>
          {failure ? <Alert tone="error">{failure}</Alert> : null}
          {rows.length === 0 ? <p className="field-hint">{t('settings.staff.noShifts')}</p> : null}
          <div className="st-shifts">
            {rows.map((r, i) => {
              const rowError = SHIFT_FIELDS.map((f) => errors[`shifts.${i}.${f}`]).find(Boolean) ?? errors[`shifts.${i}.weekday`]
              return (
                <div key={i} className="st-shift" data-testid="shift-row">
                  <select className="input" aria-label={label(i, 'weekday')} value={r.weekday} onChange={(e) => patch(i, { weekday: e.target.value })}>
                    {WEEK_ORDER.map((wd) => (
                      <option key={wd} value={wd}>
                        {dayName(wd)}
                      </option>
                    ))}
                  </select>
                  {SHIFT_FIELDS.map((f) => (
                    <input
                      key={f}
                      className={errors[`shifts.${i}.${f}`] ? 'input invalid' : 'input'}
                      type={f.startsWith('valid') ? 'date' : 'time'}
                      aria-label={label(i, f)}
                      title={t(`settings.staff.shiftFields.${f}`)}
                      value={r[f]}
                      onChange={(e) => patch(i, { [f]: e.target.value })}
                    />
                  ))}
                  <button type="button" className="btn ghost sm" aria-label={t('settings.staff.removeShift', { n: i + 1 })} onClick={() => setEdits(rows.filter((_, j) => j !== i))}>
                    <Icon name="trash" size={14} />
                  </button>
                  {rowError ? <small className="field-error">{rowError}</small> : null}
                </div>
              )
            })}
          </div>
          <p className="field-hint">{t('settings.staff.shiftsHint')}</p>
          <div className="st-actions">
            <button type="button" className="btn soft" onClick={add}>
              <Icon name="plus" size={14} stroke={2.6} /> {t('settings.staff.addShift')}
            </button>
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            <button type="submit" className="btn accent" disabled={save.isPending}>
              <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}

/* ---------------- services they do ---------------- */

type Offered = Record<string, { price: string; duration: string }>

function ServicesForm({ person, services, onClose }: { person: Staff; services: Service[]; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const { session } = useAuth()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: K.one(person.id), queryFn: () => api<StaffDetail>(`/staff/${person.id}`) })
  const [edits, setEdits] = useState<Offered | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const base: Offered = Object.fromEntries(
    (q.data?.services ?? []).map((s) => [s.serviceId, { price: s.priceOverride === null ? '' : String(Number(s.priceOverride)), duration: s.durationOverride === null ? '' : String(s.durationOverride) }]),
  )
  const offered = edits ?? base
  const money = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'currency', currency: session?.tenant?.currency ?? 'INR' })
  // Inactive services stay listed if they are ticked, so saving never drops them silently.
  const shown = services.filter((s) => s.isActive || offered[s.id])
  const save = useMutation({
    mutationFn: (body: unknown) => api<{ services: StaffService[] }>(`/staff/${person.id}/services`, { method: 'PUT', body }),
    onSuccess: (r) => {
      qc.setQueryData<StaffDetail>(K.one(person.id), (old) => (old ? { ...old, services: r.services } : old))
      void qc.invalidateQueries({ queryKey: ['settings'] })
      onClose()
    },
  })
  const ids = Object.keys(offered)
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const body = {
      services: ids.map((id) => ({
        serviceId: id,
        priceOverride: offered[id]!.price.trim() === '' ? null : offered[id]!.price,
        durationOverride: offered[id]!.duration.trim() === '' ? null : Number(offered[id]!.duration),
      })),
    }
    const p = staffServicesSchema.safeParse(body)
    if (!p.success) return setErrors(pathFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const err = (id: string, f: string) => errors[`services.${ids.indexOf(id)}.${f}`]
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : (errors.services ?? null)
  const title = t('settings.staff.servicesFor', { name: person.name })
  return (
    <Modal open onClose={onClose} title={title} sub={t('settings.staff.servicesSub')} icon="tag" width={680}>
      {!q.data ? (
        q.error ? (
          <Alert tone="error">{errorText(q.error)}</Alert>
        ) : (
          <p className="field-hint">{t('common.loading')}</p>
        )
      ) : (
        <form className="form" onSubmit={onSubmit} noValidate aria-label={title}>
          {failure ? <Alert tone="error">{failure}</Alert> : null}
          {shown.length === 0 ? <p className="field-hint">{t('settings.staff.noServices')}</p> : null}
          {shown.length ? (
            <div className="st-actions st-start">
              <button type="button" className="btn ghost sm" onClick={() => setEdits(Object.fromEntries(shown.map((s) => [s.id, offered[s.id] ?? { price: '', duration: '' }])))}>
                {t('settings.staff.tickAll')}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => setEdits({})}>
                {t('settings.staff.tickNone')}
              </button>
            </div>
          ) : null}
          <ul className="st-list">
            {shown.map((s) => {
              const o = offered[s.id]
              return (
                <li key={s.id} className="st-offer" data-testid="offer-row">
                  <label className="st-check">
                    <input
                      type="checkbox"
                      checked={!!o}
                      onChange={(e) => {
                        const next = { ...offered }
                        if (e.target.checked) next[s.id] = { price: '', duration: '' }
                        else delete next[s.id]
                        setEdits(next)
                      }}
                    />
                    <span>
                      {s.name}
                      <small className="field-hint">
                        {t('settings.services.minutes', { count: s.durationMin })} · {money.format(Number(s.price))}
                      </small>
                    </span>
                  </label>
                  {o ? (
                    <div className="st-offer-own">
                      <TextField
                        label={t('settings.staff.ownPrice', { service: s.name })}
                        name={`price-${s.id}`}
                        inputMode="decimal"
                        placeholder={String(Number(s.price))}
                        value={o.price}
                        onChange={(e) => setEdits({ ...offered, [s.id]: { ...o, price: e.target.value } })}
                        error={err(s.id, 'priceOverride')}
                      />
                      <TextField
                        label={t('settings.staff.ownDuration', { service: s.name })}
                        name={`duration-${s.id}`}
                        type="number"
                        inputMode="numeric"
                        min={5}
                        max={720}
                        step={5}
                        placeholder={String(s.durationMin)}
                        value={o.duration}
                        onChange={(e) => setEdits({ ...offered, [s.id]: { ...o, duration: e.target.value } })}
                        error={err(s.id, 'durationOverride')}
                      />
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
          <p className="field-hint">{t('settings.staff.ownHint')}</p>
          <div className="st-actions">
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            <button type="submit" className="btn accent" disabled={save.isPending}>
              <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}

/* ---------------- time off ---------------- */

function TimeOffDialog({ person, zone, onClose }: { person: Staff; zone: string; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  // Upcoming and current time off; what already ended is history, not something to manage here.
  const [from] = useState(() => new Date().toISOString())
  const q = useQuery({ queryKey: K.timeOff(person.id), queryFn: list<TimeOff>(`/staff/${person.id}/time-off?from=${encodeURIComponent(from)}`) })
  const [v, setV] = useState({ startsAt: '', endsAt: '', reason: '' })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [removing, setRemoving] = useState<TimeOff | null>(null)
  const when = new Intl.DateTimeFormat(i18n.resolvedLanguage, { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' })
  const range = (o: TimeOff) => `${when.format(new Date(o.startsAt))} – ${when.format(new Date(o.endsAt))}`
  const add = useMutation({
    mutationFn: (body: unknown) => api<TimeOff>(`/staff/${person.id}/time-off`, { body }),
    onSuccess: (saved) => {
      qc.setQueryData<TimeOff[]>(K.timeOff(person.id), (old) => upsert(old, saved)?.sort((a, b) => a.startsAt.localeCompare(b.startsAt)))
      void qc.invalidateQueries({ queryKey: K.timeOff(person.id) })
      setV({ startsAt: '', endsAt: '', reason: '' })
    },
  })
  const remove = useMutation({
    mutationFn: (offId: string) => api(`/staff/${person.id}/time-off/${offId}`, { method: 'DELETE' }),
    onSuccess: (_, offId) => {
      qc.setQueryData<TimeOff[]>(K.timeOff(person.id), (old) => old?.filter((x) => x.id !== offId))
      setRemoving(null)
      void qc.invalidateQueries({ queryKey: K.timeOff(person.id) })
    },
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const body = { startsAt: zonedToIso(v.startsAt, zone) ?? '', endsAt: zonedToIso(v.endsAt, zone) ?? '', reason: v.reason }
    const p = timeOffCreateSchema.safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues.map((i) => (i.message.includes('ISO') ? { ...i, message: t('settings.staff.pickTime') } : i))))
    setErrors({})
    try {
      await add.mutateAsync(p.data)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = add.error && !Object.keys(apiFields(add.error)).length ? errorText(add.error) : null
  const title = t('settings.staff.timeOffFor', { name: person.name })
  // The end defaults to the end of the start's day, so a one-day absence needs only the start.
  const setStart = (x: string) => setV((cur) => ({ ...cur, startsAt: x, endsAt: cur.endsAt || (x ? `${x.slice(0, 10)}T23:59` : '') }))
  return (
    <Modal open onClose={onClose} title={title} sub={t('settings.staff.timeOffSub', { zone })} icon="calendar" width={620}>
      {!q.data ? (
        q.error ? (
          <Alert tone="error">{errorText(q.error)}</Alert>
        ) : (
          <p className="field-hint">{t('common.loading')}</p>
        )
      ) : (
        <>
          {q.data.length === 0 ? <p className="field-hint">{t('settings.staff.noTimeOff')}</p> : null}
          {remove.error ? <Alert tone="error">{errorText(remove.error)}</Alert> : null}
          <ul className="st-list" aria-label={t('settings.staff.upcoming')}>
            {q.data.map((o) => (
              <li key={o.id} className="st-row" data-testid="time-off-row">
                <span className="st-row-ic">
                  <Icon name="calendar" size={18} />
                </span>
                <div>
                  <strong>{range(o)}</strong>
                  {o.reason ? <small>{o.reason}</small> : null}
                </div>
                <div className="st-actions">
                  {removing?.id === o.id ? (
                    <>
                      <button type="button" className="btn ghost sm" onClick={() => setRemoving(null)}>
                        {t('settings.staff.keep')}
                      </button>
                      <button type="button" className="btn danger sm" disabled={remove.isPending} onClick={() => remove.mutate(o.id)}>
                        {t('settings.staff.removeTimeOffAction')}
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn ghost sm" aria-label={t('settings.staff.removeTimeOff', { range: range(o) })} onClick={() => setRemoving(o)}>
                      <Icon name="trash" size={14} />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <form className="form st-inline-form" onSubmit={onSubmit} noValidate aria-label={t('settings.staff.addTimeOff')}>
            {failure ? <Alert tone="error">{failure}</Alert> : null}
            <div className="field-row">
              <TextField label={t('settings.staff.starts')} name="startsAt" type="datetime-local" value={v.startsAt} onChange={(e) => setStart(e.target.value)} error={errors.startsAt} />
              <TextField label={t('settings.staff.ends')} name="endsAt" type="datetime-local" value={v.endsAt} onChange={(e) => setV({ ...v, endsAt: e.target.value })} error={errors.endsAt} />
            </div>
            <TextField
              label={t('settings.staff.reason')}
              name="reason"
              placeholder={t('settings.staff.reasonExample')}
              value={v.reason}
              onChange={(e) => setV({ ...v, reason: e.target.value })}
              error={errors.reason}
              maxLength={200}
            />
            <div className="st-actions">
              <button type="button" className="btn ghost" onClick={onClose}>
                {t('settings.staff.done')}
              </button>
              <button type="submit" className="btn accent" disabled={add.isPending}>
                <Icon name="plus" size={14} stroke={2.6} /> {t('settings.staff.addTimeOff')}
              </button>
            </div>
          </form>
        </>
      )}
    </Modal>
  )
}

/* ---------------- calendar feed ---------------- */

/**
 * A stylist's calendar feed: a secret link their phone, Google, Apple or Outlook calendar subscribes to. Only a hash is
 * stored, so the link is shown once, right after it's made; a new link stops the old one working.
 */
function FeedDialog({ person, onClose }: { person: Staff; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: K.feed(person.id), queryFn: () => api<{ enabled: boolean }>(`/staff/${person.id}/ics`) })
  const [url, setUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [turningOff, setTurningOff] = useState(false)
  const make = useMutation({
    mutationFn: () => api<{ enabled: boolean; url: string }>(`/staff/${person.id}/ics`, { method: 'POST' }),
    onSuccess: (r) => {
      setUrl(r.url)
      setCopied(false)
      qc.setQueryData(K.feed(person.id), { enabled: true })
    },
  })
  const off = useMutation({
    mutationFn: () => api(`/staff/${person.id}/ics`, { method: 'DELETE' }),
    onSuccess: () => {
      setUrl(null)
      setTurningOff(false)
      qc.setQueryData(K.feed(person.id), { enabled: false })
    },
  })
  const copy = async () => {
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  const failure = make.error ?? off.error ?? q.error
  return (
    <Modal open onClose={onClose} title={t('settings.staff.calendars.for', { name: person.name })} sub={t('settings.staff.calendars.sub')} icon="calendar" width={600}>
      <GcalSection person={person} />
      <h3 className="st-section-title">{t('settings.staff.feed.title')}</h3>
      <p className="field-hint">{t('settings.staff.feed.sub')}</p>
      {failure ? <Alert tone="error">{errorText(failure)}</Alert> : null}
      {!q.data ? (
        q.error ? null : (
          <p className="field-hint">{t('common.loading')}</p>
        )
      ) : (
        <div className="form">
          <p className="field-hint">{q.data.enabled ? t('settings.staff.feed.on') : t('settings.staff.feed.off')}</p>
          {url ? (
            <>
              <TextField label={t('settings.staff.feed.link')} name="feed-url" value={url} readOnly onFocus={(e) => e.target.select()} />
              <p className="field-hint">{t('settings.staff.feed.once')}</p>
            </>
          ) : null}
          <div className="st-actions">
            {url ? (
              <button type="button" className="btn outline" onClick={() => void copy()}>
                <Icon name={copied ? 'check' : 'copy'} size={14} /> {copied ? t('settings.staff.feed.copied') : t('settings.staff.feed.copy')}
              </button>
            ) : null}
            {q.data.enabled && !turningOff ? (
              <button type="button" className="btn ghost" onClick={() => setTurningOff(true)}>
                {t('settings.staff.feed.turnOff')}
              </button>
            ) : null}
            {turningOff ? (
              <button type="button" className="btn danger" disabled={off.isPending} onClick={() => off.mutate()}>
                {t('settings.staff.feed.confirmOff')}
              </button>
            ) : null}
            <button type="button" className="btn accent" disabled={make.isPending} onClick={() => make.mutate()}>
              <Icon name={q.data.enabled ? 'refresh' : 'link'} size={14} /> {q.data.enabled ? t('settings.staff.feed.renew') : t('settings.staff.feed.make')}
            </button>
          </div>
          {turningOff ? <p className="field-hint">{t('settings.staff.feed.offWarn')}</p> : null}
        </div>
      )}
    </Modal>
  )
}

interface GcalStatus {
  configured: boolean
  connected: boolean
  calendarId: string | null
  syncedAt: string | null
  live: boolean
  error: string | null
}

/**
 * Google Calendar two-way sync for one stylist: bookings are copied to their Google Calendar and their own events there
 * block those times here. Connecting sends the browser to Google's consent page and back to this panel.
 */
function GcalSection({ person }: { person: Staff }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: K.gcal(person.id), queryFn: () => api<GcalStatus>(`/staff/${person.id}/gcal`) })
  const [leaving, setLeaving] = useState(false)
  const connect = useMutation({
    mutationFn: () => api<{ url: string }>(`/staff/${person.id}/gcal/connect`, { method: 'POST' }),
    onSuccess: ({ url }) => window.location.assign(url),
  })
  const disconnect = useMutation({
    mutationFn: () => api(`/staff/${person.id}/gcal`, { method: 'DELETE' }),
    onSuccess: () => {
      setLeaving(false)
      void qc.invalidateQueries({ queryKey: K.gcal(person.id) })
    },
  })
  const when = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' })
  const g = q.data
  const failure = q.error ?? connect.error ?? disconnect.error
  return (
    <section className="st-gcal" aria-label={t('settings.staff.gcal.title')}>
      <h3 className="st-section-title">{t('settings.staff.gcal.title')}</h3>
      {failure ? <Alert tone="error">{errorText(failure)}</Alert> : null}
      {!g ? (
        q.error ? null : (
          <p className="field-hint">{t('common.loading')}</p>
        )
      ) : (
        <>
          <p className="field-hint">
            {!g.configured
              ? t('settings.staff.gcal.notSetUp')
              : g.connected
                ? g.syncedAt
                  ? t('settings.staff.gcal.connectedAt', { when: when.format(new Date(g.syncedAt)) })
                  : t('settings.staff.gcal.connecting')
                : t('settings.staff.gcal.off')}
          </p>
          {g.connected && !g.live ? <p className="field-hint">{t('settings.staff.gcal.polling')}</p> : null}
          {g.error ? <Alert tone="error">{g.error}</Alert> : null}
          <div className="st-actions">
            {g.connected ? (
              leaving ? (
                <>
                  <button type="button" className="btn ghost" onClick={() => setLeaving(false)}>
                    {t('settings.staff.keep')}
                  </button>
                  <button type="button" className="btn danger" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>
                    {t('settings.staff.gcal.confirmDisconnect')}
                  </button>
                </>
              ) : (
                <button type="button" className="btn ghost" onClick={() => setLeaving(true)}>
                  {t('settings.staff.gcal.disconnect')}
                </button>
              )
            ) : (
              <button type="button" className="btn accent" disabled={!g.configured || connect.isPending} onClick={() => connect.mutate()}>
                <Icon name="calendar" size={14} /> {t('settings.staff.gcal.connect')}
              </button>
            )}
          </div>
          {leaving ? <p className="field-hint">{t('settings.staff.gcal.disconnectWarn')}</p> : null}
        </>
      )}
    </section>
  )
}
