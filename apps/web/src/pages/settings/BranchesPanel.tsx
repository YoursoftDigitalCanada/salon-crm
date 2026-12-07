import { type ChangeEvent, type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PROVINCES } from '@salon/domain'
import { branchCreateSchema, branchHoursSchema, branchUpdateSchema, closureCreateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal } from '../../components/typed'
import { WeekHours } from '../../components/WeekHours'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { copyMonday, type DayHours } from '../../lib/hours'
import '../../styles/pages/settings-salon.css'

interface Branch {
  id: string
  name: string
  address: string | null
  city: string | null
  phone: string | null
  timezone: string
  region: string | null
  isDefault: boolean
  isActive: boolean
}
interface Closure {
  id: string
  branchId: string | null
  startsOn: string
  endsOn: string
  reason: string | null
}

const KEYS = {
  list: ['settings', 'branches'] as const,
  one: (id: string) => ['settings', 'branches', id] as const,
  closures: (id: string) => ['settings', 'closures', id] as const,
}

function timeZones(current: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] }
  const list = intl.supportedValuesOf?.('timeZone') ?? []
  return list.includes(current) ? list : [current, ...list]
}

/** Settings → Branches: the salon's branches, each with its details, weekly hours and closures (PLAN.md §2 Settings). */
export default function BranchesPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const errorText = useErrorText()
  const canEdit = can('settings.manage')
  const list = useQuery({ queryKey: KEYS.list, queryFn: () => api<{ data: Branch[] }>('/branches').then((r) => r.data) })
  const [picked, setPicked] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  if (list.isPending) return <Card className="st-card" d={120}><p className="field-hint">{t('common.loading')}</p></Card>
  if (list.isError)
    return (
      <Card className="st-card" d={120}>
        <Alert tone="error">{errorText(list.error)}</Alert>
        <button type="button" className="btn soft" onClick={() => void list.refetch()}>
          {t('common.tryAgain')}
        </button>
      </Card>
    )
  const branches = list.data
  // The picked branch, or the main one (also when the picked one was just removed, here or by someone else).
  const current = branches.find((b) => b.id === picked) ?? branches.find((b) => b.isDefault) ?? branches[0]

  return (
    <>
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      <Card className="st-card" d={120}>
        <CardHead title={t('settings.branches.title')} sub={t('settings.branches.sub')}>
          {canEdit ? (
            <button type="button" className="btn accent sm" onClick={() => setAdding(true)}>
              <Icon name="plus" size={14} stroke={2.6} /> {t('settings.branches.add')}
            </button>
          ) : null}
        </CardHead>
        <div className="st-branches" role="tablist" aria-label={t('settings.branches.title')}>
          {branches.map((b) => (
            <button key={b.id} type="button" role="tab" aria-selected={b.id === current?.id} className={cx('st-branch', b.id === current?.id && 'on')} onClick={() => setPicked(b.id)}>
              <Icon name="building" size={18} />
              <span>
                <strong>{b.name}</strong>
                <small>{b.city ?? b.timezone.replace(/_/g, ' ')}</small>
              </span>
              {b.isDefault ? <Chip tone="accent">{t('settings.branches.main')}</Chip> : null}
              {!b.isActive ? <Chip>{t('settings.branches.closed')}</Chip> : null}
            </button>
          ))}
        </div>
      </Card>
      {current ? (
        <div key={current.id} style={{ display: 'contents' }}>
          <DetailsCard branch={current} canEdit={canEdit} onRemoved={() => setPicked(null)} />
          <HoursCard branch={current} canEdit={canEdit} />
          <ClosuresCard branch={current} branches={branches} canEdit={canEdit} />
        </div>
      ) : null}
      {adding ? <AddBranch onClose={() => setAdding(false)} onAdded={(id) => (setPicked(id), setAdding(false))} defaultTz={current?.timezone ?? 'Asia/Kolkata'} /> : null}
    </>
  )
}

function useInvalidate() {
  const qc = useQueryClient()
  return () => void qc.invalidateQueries({ queryKey: ['settings'] })
}

function AddBranch({ onClose, onAdded, defaultTz }: { onClose: () => void; onAdded: (id: string) => void; defaultTz: string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const invalidate = useInvalidate()
  const [v, setV] = useState({ name: '', city: '', timezone: defaultTz })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const zones = useMemo(() => timeZones(defaultTz), [defaultTz])
  const add = useMutation({ mutationFn: (body: unknown) => api<Branch>('/branches', { body }) })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = branchCreateSchema.safeParse(v)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    try {
      const b = await add.mutateAsync(p.data)
      invalidate()
      onAdded(b.id)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const err = add.error && !Object.keys(apiFields(add.error)).length ? errorText(add.error) : null
  return (
    <Modal open onClose={onClose} title={t('settings.branches.add')} sub={t('settings.branches.addSub')} icon="building">
      <form className="form" onSubmit={onSubmit} noValidate aria-label={t('settings.branches.add')}>
        {err ? <Alert tone="error">{err}</Alert> : null}
        <TextField label={t('settings.branches.name')} name="name" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} error={errors.name} maxLength={120} autoFocus />
        <TextField label={t('onboarding.business.city')} name="city" value={v.city} onChange={(e) => setV({ ...v, city: e.target.value })} error={errors.city} maxLength={100} />
        <div className="field">
          <label className="field-label" htmlFor="nb-tz">
            {t('onboarding.business.timezone')}
          </label>
          <select id="nb-tz" className="input" value={v.timezone} onChange={(e) => setV({ ...v, timezone: e.target.value })}>
            {zones.map((z) => (
              <option key={z} value={z}>
                {z.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </div>
        <p className="field-hint">{t('settings.branches.copiesHours')}</p>
        <div className="st-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" className="btn accent" disabled={add.isPending}>
            {t('settings.branches.add')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

type Form = { name: string; address: string; city: string; phone: string; timezone: string; region: string; isActive: boolean }
const formOf = (b: Branch): Form => ({ name: b.name, address: b.address ?? '', city: b.city ?? '', phone: b.phone ?? '', timezone: b.timezone, region: b.region ?? '', isActive: b.isActive })

function DetailsCard({ branch, canEdit, onRemoved }: { branch: Branch; canEdit: boolean; onRemoved: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const invalidate = useInvalidate()
  const base = useMemo(() => formOf(branch), [branch])
  const [edits, setEdits] = useState<Form | null>(null)
  const v = edits ?? base
  const dirty = (Object.keys(v) as (keyof Form)[]).some((k) => v[k] !== base[k])
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const zones = useMemo(() => timeZones(branch.timezone), [branch.timezone])
  const country = useAuth().session?.tenant?.country
  const qc = useQueryClient()
  const patch = useMutation({
    mutationFn: (body: unknown) => api<Branch>(`/branches/${branch.id}`, { method: 'PATCH', body }),
    // The saved branch shows at once instead of the old values until the list refetches.
    onSuccess: (saved) => (qc.setQueryData<Branch[]>(KEYS.list, (old) => old?.map((b) => (b.id === saved.id ? { ...b, ...saved } : b))), invalidate()),
  })
  const remove = useMutation({ mutationFn: () => api(`/branches/${branch.id}`, { method: 'DELETE' }), onSuccess: () => (invalidate(), onRemoved()) })
  const set = (k: keyof Form) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setSaved(false)
    setEdits({ ...v, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value })
  }
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const changed = Object.fromEntries((Object.keys(v) as (keyof Form)[]).filter((k) => v[k] !== base[k]).map((k) => [k, v[k]]))
    const p = branchUpdateSchema.safeParse(changed)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await patch.mutateAsync(p.data)
      setEdits(null)
      setSaved(true)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = [patch.error, remove.error].find((x) => x && !Object.keys(apiFields(x)).length)
  return (
    <Card className="st-card" d={200}>
      <CardHead title={branch.name} sub={t('settings.branches.detailsSub')}>
        {canEdit && !branch.isDefault && branch.isActive ? (
          <button type="button" className="btn soft sm" disabled={patch.isPending} onClick={() => patch.mutate({ isDefault: true })}>
            {t('settings.branches.makeMain')}
          </button>
        ) : null}
      </CardHead>
      <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.branches.details')}>
        {failure ? <Alert tone="error">{errorText(failure)}</Alert> : null}
        {saved && !dirty ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
        <fieldset disabled={!canEdit || patch.isPending} className="st-fieldset">
          <div className="field-row">
            <TextField label={t('settings.branches.name')} name="name" value={v.name} onChange={set('name')} error={errors.name} maxLength={120} />
            <TextField label={t('onboarding.business.phone')} name="phone" type="tel" placeholder="+919876543210" value={v.phone} onChange={set('phone')} error={errors.phone} />
          </div>
          <TextField label={t('onboarding.business.address')} name="address" value={v.address} onChange={set('address')} error={errors.address} maxLength={300} />
          <div className="field-row">
            <TextField label={t('onboarding.business.city')} name="city" value={v.city} onChange={set('city')} error={errors.city} maxLength={100} />
            <div className="field">
              <label className="field-label" htmlFor="br-tz">
                {t('onboarding.business.timezone')}
              </label>
              <select id="br-tz" className="input" value={v.timezone} onChange={set('timezone')}>
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {country === 'CA' ? (
            <div className="field">
              <label className="field-label" htmlFor="br-region">
                {t('settings.branches.province')}
              </label>
              <select id="br-region" className="input" value={v.region} onChange={set('region')} aria-describedby="br-region-hint">
                <option value="">{t('settings.branches.regionNone')}</option>
                {PROVINCES.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.name}
                  </option>
                ))}
              </select>
              {errors.region ? (
                <small className="field-error">{errors.region}</small>
              ) : (
                <small id="br-region-hint" className="field-hint">
                  {t('settings.branches.regionHint')}
                </small>
              )}
            </div>
          ) : (
            <TextField label={t('settings.branches.state')} name="region" placeholder="KA" maxLength={2} value={v.region} onChange={set('region')} error={errors.region} hint={t('settings.branches.stateHint')} />
          )}
          <label className="st-check">
            <input type="checkbox" checked={v.isActive} onChange={set('isActive')} disabled={branch.isDefault} />
            <span>
              {t('settings.branches.open')}
              <small className="field-hint">{branch.isDefault ? t('settings.branches.mainAlwaysOpen') : t('settings.branches.openHint')}</small>
            </span>
          </label>
          {errors.isActive ? <small className="field-error">{errors.isActive}</small> : null}
        </fieldset>
        {canEdit ? (
          <div className="st-actions">
            {!branch.isDefault ? (
              <button type="button" className="btn ghost danger-text" onClick={() => setConfirming(true)}>
                <Icon name="trash" size={14} /> {t('settings.branches.remove')}
              </button>
            ) : null}
            <span style={{ flex: 1 }} />
            <button type="button" className="btn ghost" disabled={!dirty || patch.isPending} onClick={() => (setEdits(null), setErrors({}))}>
              {t('settings.reset')}
            </button>
            <button type="submit" className="btn accent" disabled={!dirty || patch.isPending}>
              <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
            </button>
          </div>
        ) : null}
      </form>
      {confirming ? (
        <Modal
          open
          onClose={() => setConfirming(false)}
          title={t('settings.branches.removeTitle', { name: branch.name })}
          sub={t('settings.branches.removeBody')}
          icon="trash"
          footer={
            <>
              <button type="button" className="btn ghost" onClick={() => setConfirming(false)}>
                {t('settings.cancel')}
              </button>
              <button type="button" className="btn danger" disabled={remove.isPending} onClick={() => remove.mutate(undefined, { onSettled: () => setConfirming(false) })}>
                {t('settings.branches.remove')}
              </button>
            </>
          }
        />
      ) : null}
    </Card>
  )
}

function HoursCard({ branch, canEdit }: { branch: Branch; canEdit: boolean }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const q = useQuery({ queryKey: KEYS.one(branch.id), queryFn: () => api<Branch & { hours: DayHours[] }>(`/branches/${branch.id}`) })
  const [edits, setEdits] = useState<DayHours[] | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const qc = useQueryClient()
  const save = useMutation({
    mutationFn: (body: unknown) => api<{ hours: DayHours[] }>(`/branches/${branch.id}/hours`, { method: 'PUT', body }),
    // Show what was saved right away (no flash of the old week while the list refetches).
    onSuccess: (r) => qc.setQueryData(KEYS.one(branch.id), (old: (Branch & { hours: DayHours[] }) | undefined) => (old ? { ...old, hours: r.hours } : old)),
  })
  const base = q.data?.hours
  const days = edits ?? base
  const dirty = !!edits && JSON.stringify(edits) !== JSON.stringify(base)
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = branchHoursSchema.safeParse({ days })
    if (!p.success) {
      const f: Record<string, string> = {}
      for (const i of p.error.issues) f[i.path.join('.')] ??= i.message
      return setErrors(f)
    }
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setEdits(null)
      setSaved(true)
    } catch (err) {
      setErrors(Object.fromEntries(Object.entries((err as { fields?: Record<string, string[]> }).fields ?? {}).map(([k, m]) => [k, m[0]!])))
    }
  }
  return (
    <Card className="st-card" d={280}>
      <CardHead title={t('settings.branches.hours')} sub={t('settings.branches.hoursSub')} />
      {!days ? (
        q.isError ? <Alert tone="error">{errorText(q.error)}</Alert> : <p className="field-hint">{t('common.loading')}</p>
      ) : (
        <form className="form" onSubmit={onSubmit} noValidate aria-label={t('settings.branches.hours')}>
          {save.error && !Object.keys(apiFields(save.error)).length ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
          {saved && !dirty ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
          <WeekHours days={days} onChange={(d) => (setSaved(false), setEdits(d))} errors={errors} disabled={!canEdit || save.isPending} />
          {canEdit ? (
            <div className="st-actions">
              <button type="button" className="btn soft" onClick={() => (setSaved(false), setEdits(copyMonday(days)))}>
                {t('onboarding.hours.copyAll')}
              </button>
              <span style={{ flex: 1 }} />
              <button type="button" className="btn ghost" disabled={!dirty || save.isPending} onClick={() => (setEdits(null), setErrors({}))}>
                {t('settings.reset')}
              </button>
              <button type="submit" className="btn accent" disabled={!dirty || save.isPending}>
                <Icon name="check" size={16} stroke={2.4} /> {t('settings.branches.saveHours')}
              </button>
            </div>
          ) : null}
        </form>
      )}
    </Card>
  )
}

function ClosuresCard({ branch, branches, canEdit }: { branch: Branch; branches: Branch[]; canEdit: boolean }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const invalidate = useInvalidate()
  // Past closures don't matter for booking: list from today (in this branch's time zone).
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: branch.timezone }).format(new Date())
  const q = useQuery({ queryKey: KEYS.closures(branch.id), queryFn: () => api<{ data: Closure[] }>(`/closures?branchId=${branch.id}&from=${today}`).then((r) => r.data) })
  const [v, setV] = useState({ startsOn: '', endsOn: '', reason: '', allBranches: false })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const add = useMutation({ mutationFn: (body: unknown) => api<Closure>('/closures', { body }), onSuccess: invalidate })
  const remove = useMutation({ mutationFn: (id: string) => api(`/closures/${id}`, { method: 'DELETE' }), onSuccess: invalidate })
  const fmt = (d: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`))
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const body = { branchId: v.allBranches ? null : branch.id, startsOn: v.startsOn, endsOn: v.endsOn || v.startsOn, reason: v.reason }
    const p = closureCreateSchema.safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await add.mutateAsync(p.data)
      setV({ startsOn: '', endsOn: '', reason: '', allBranches: false })
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = [add.error, remove.error].find((x) => x && !Object.keys(apiFields(x)).length)
  return (
    <Card className="st-card" d={360}>
      <CardHead title={t('settings.closures.title')} sub={t('settings.closures.sub', { name: branch.name })} />
      {failure ? <Alert tone="error">{errorText(failure)}</Alert> : null}
      {q.isPending ? (
        <p className="field-hint">{t('common.loading')}</p>
      ) : q.isError ? (
        <Alert tone="error">{errorText(q.error)}</Alert>
      ) : q.data.length === 0 ? (
        <p className="field-hint">{t('settings.closures.none')}</p>
      ) : (
        <ul className="st-closures" aria-label={t('settings.closures.title')}>
          {q.data.map((c) => (
            <li key={c.id} className="st-row">
              <span className="st-row-ic">
                <Icon name="calendar" size={18} />
              </span>
              <div>
                <strong>{c.startsOn === c.endsOn ? fmt(c.startsOn) : `${fmt(c.startsOn)} – ${fmt(c.endsOn)}`}</strong>
                <small>
                  {c.reason ?? t('settings.closures.noReason')} · {c.branchId === null ? t('settings.closures.allBranches') : (branches.find((b) => b.id === c.branchId)?.name ?? branch.name)}
                </small>
              </div>
              {canEdit ? (
                <button type="button" className="btn ghost sm" disabled={remove.isPending} aria-label={t('settings.closures.removeOne', { date: fmt(c.startsOn) })} onClick={() => remove.mutate(c.id)}>
                  <Icon name="trash" size={14} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canEdit ? (
        <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.closures.add')}>
          <div className="field-row">
            <TextField label={t('settings.closures.from')} name="startsOn" type="date" min={today} value={v.startsOn} onChange={(e) => setV({ ...v, startsOn: e.target.value })} error={errors.startsOn} />
            <TextField label={t('settings.closures.to')} name="endsOn" type="date" min={v.startsOn || today} value={v.endsOn} onChange={(e) => setV({ ...v, endsOn: e.target.value })} error={errors.endsOn} hint={t('settings.closures.toHint')} />
          </div>
          <TextField label={t('settings.closures.reason')} name="reason" placeholder={t('settings.closures.reasonExample')} value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })} error={errors.reason} maxLength={200} />
          {branches.length > 1 ? (
            <label className="st-check">
              <input type="checkbox" checked={v.allBranches} onChange={(e) => setV({ ...v, allBranches: e.target.checked })} />
              <span>{t('settings.closures.allBranchesCheck')}</span>
            </label>
          ) : null}
          <div className="st-actions">
            <button type="submit" className="btn accent" disabled={add.isPending}>
              <Icon name="plus" size={14} stroke={2.6} /> {t('settings.closures.add')}
            </button>
          </div>
        </form>
      ) : null}
    </Card>
  )
}
