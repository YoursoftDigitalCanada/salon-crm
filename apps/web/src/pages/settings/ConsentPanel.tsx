import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { consentFormCreateSchema, consentFormUpdateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { PanelPending } from './common'
import '../../styles/pages/settings-salon.css'

interface ConsentForm {
  id: string
  name: string
  body: string
  bodyHtml: string
  isActive: boolean
  signatures: number
  locked: boolean
}
const KEY = ['settings', 'consent-forms'] as const
type Draft = { name: string; body: string; isActive: boolean }

/**
 * Settings → Consent forms: what clients sign before a treatment. Once anyone has signed a form its text is locked,
 * so every signature keeps showing exactly what was agreed; to change the wording, copy it and turn the old one off.
 */
export default function ConsentPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: KEY, queryFn: () => api<{ data: ConsentForm[] }>('/consent-forms').then((r) => r.data), enabled: can('clients.edit') })
  const [editing, setEditing] = useState<string | null>(null)
  const [removing, setRemoving] = useState<ConsentForm | null>(null)
  const [copyOf, setCopyOf] = useState<Draft | null>(null)
  if (!can('clients.edit')) return <Alert>{t('settings.readOnly')}</Alert>
  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  return (
    <>
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      <Card className="st-card" d={120}>
        <CardHead title={t('settings.consent.title')} sub={t('settings.consent.sub')} />
        {q.data.length === 0 ? <p className="field-hint">{t('settings.consent.none')}</p> : null}
        <ul className="st-list" aria-label={t('settings.consent.title')}>
          {q.data.map((f) =>
            editing === f.id ? (
              <li key={f.id}>
                <FormEditor form={f} onDone={() => setEditing(null)} />
              </li>
            ) : (
              <li key={f.id} className={cx('st-row', !f.isActive && 'off')}>
                <span className="st-row-ic">
                  <Icon name="file" size={18} />
                </span>
                <div>
                  <strong>{f.name}</strong>
                  <small>{f.locked ? t('settings.consent.signed', { count: f.signatures }) : t('settings.consent.unsigned')}</small>
                </div>
                <Chip tone={f.isActive ? 'success' : undefined}>{f.isActive ? t('settings.consent.on') : t('settings.consent.off')}</Chip>
                {canEdit ? (
                  <div className="st-actions">
                    {f.locked ? (
                      <button type="button" className="btn ghost sm" onClick={() => setCopyOf({ name: t('settings.consent.copyName', { name: f.name }).slice(0, 120), body: f.body, isActive: true })}>
                        <Icon name="copy" size={14} /> {t('settings.consent.copy')}
                      </button>
                    ) : null}
                    <button type="button" className="btn ghost sm" onClick={() => setEditing(f.id)} aria-label={t('settings.consent.editOne', { name: f.name })}>
                      <Icon name="pencil" size={14} />
                    </button>
                    <button type="button" className="btn ghost sm" onClick={() => setRemoving(f)} aria-label={t('settings.consent.removeOne', { name: f.name })}>
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                ) : null}
              </li>
            ),
          )}
        </ul>
      </Card>
      {canEdit ? (
        <Card className="st-card" d={200}>
          <CardHead title={t('settings.consent.add')} sub={t('settings.consent.addSub')} />
          <FormEditor key={copyOf ? `copy-${copyOf.name}` : 'new'} start={copyOf ?? undefined} onDone={() => setCopyOf(null)} />
        </Card>
      ) : null}
      {removing ? <RemoveForm form={removing} onClose={() => setRemoving(null)} /> : null}
    </>
  )
}

/** Add a form (no `form`) or edit one in place. A signed form keeps its text: only the name and on/off change. */
function FormEditor({ form, start, onDone }: { form?: ConsentForm; start?: Draft; onDone: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const empty: Draft = { name: '', body: '', isActive: true }
  const [v, setV] = useState<Draft>(form ? { name: form.name, body: form.body, isActive: form.isActive } : (start ?? empty))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => (form ? api<ConsentForm>(`/consent-forms/${form.id}`, { method: 'PATCH', body }) : api<ConsentForm>('/consent-forms', { body })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const changed = form ? Object.fromEntries(Object.entries(v).filter(([k, x]) => x !== form[k as keyof Draft])) : v
    if (form && !Object.keys(changed).length) return onDone()
    const p = form ? consentFormUpdateSchema.safeParse(changed) : consentFormCreateSchema.safeParse(v)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      if (!form) setV(empty)
      onDone()
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const label = form ? t('settings.consent.editOne', { name: form.name }) : t('settings.consent.add')
  const id = form ? `cf-body-${form.id}` : 'cf-body-new'
  return (
    <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={label}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      <TextField label={t('settings.consent.name')} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} error={errors.name} maxLength={120} autoFocus={!!form} />
      <div className="field">
        <label className="field-label" htmlFor={id}>
          {t('settings.consent.body')}
        </label>
        <textarea
          id={id}
          className={cx('input', errors.body && 'invalid')}
          rows={8}
          value={v.body}
          disabled={form?.locked}
          onChange={(e) => setV({ ...v, body: e.target.value })}
          aria-invalid={errors.body ? true : undefined}
          aria-describedby={`${id}-hint`}
        />
        {errors.body ? <small className="field-error">{errors.body}</small> : null}
        <small id={`${id}-hint`} className="field-hint">
          {form?.locked ? t('settings.consent.lockedHint') : t('settings.consent.bodyHint')}
        </small>
      </div>
      <label className="st-check">
        <input type="checkbox" checked={v.isActive} onChange={(e) => setV({ ...v, isActive: e.target.checked })} />
        <span>
          {t('settings.consent.active')}
          <small className="field-hint">{t('settings.consent.activeHint')}</small>
        </span>
      </label>
      <div className="st-actions">
        {form || start ? (
          <button type="button" className="btn ghost" onClick={onDone}>
            {t('settings.cancel')}
          </button>
        ) : null}
        <button type="submit" className="btn accent" disabled={save.isPending}>
          {form ? (
            <>
              <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
            </>
          ) : (
            <>
              <Icon name="plus" size={14} stroke={2.6} /> {t('settings.consent.add')}
            </>
          )}
        </button>
      </div>
    </form>
  )
}

function RemoveForm({ form, onClose }: { form: ConsentForm; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const remove = useMutation({ mutationFn: () => api(`/consent-forms/${form.id}`, { method: 'DELETE' }), onSuccess: () => (qc.invalidateQueries({ queryKey: ['settings'] }), onClose()) })
  return (
    <Modal
      open
      onClose={onClose}
      title={t('settings.consent.removeTitle', { name: form.name })}
      sub={t('settings.consent.removeBody')}
      icon="trash"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {t('settings.consent.remove')}
          </button>
        </>
      }
    >
      {remove.error ? <Alert tone="error">{errorText(remove.error)}</Alert> : null}
    </Modal>
  )
}
