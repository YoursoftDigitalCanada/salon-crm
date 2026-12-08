import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { clientUpdateSchema, GENDERS, OPT_IN_CHANNELS, phoneExample } from '@salon/shared'
import { useAuth } from '../../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../../auth/kit'
import { Modal } from '../../../components/typed'
import { api } from '../../../lib/api'
import { Pick } from '../../settings/common'
import { type Client, clientKeys } from '../data'

const OPT_KEY = {
  marketing: 'optInMarketing',
  whatsapp: 'optInWhatsapp',
  sms: 'optInSms',
  email: 'optInEmail',
} as const

/** Every field of the client record. Only what changed is sent, so the audit log shows just that. */
export function EditClient({ client, onClose }: { client: Client; onClose: () => void }) {
  const { t } = useTranslation()
  const { session } = useAuth()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [d, setD] = useState({
    firstName: client.firstName,
    lastName: client.lastName ?? '',
    phone: client.phone ?? '',
    email: client.email ?? '',
    gender: client.gender,
    birthday: client.birthday ?? '',
    address: client.address ?? '',
    source: client.source ?? '',
    notes: client.notes ?? '',
    optInMarketing: client.optInMarketing,
    optInWhatsapp: client.optInWhatsapp,
    optInSms: client.optInSms,
    optInEmail: client.optInEmail,
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<Client>(`/clients/${client.id}`, { method: 'PATCH', body }),
    onSuccess: (c) => {
      qc.setQueryData(clientKeys.one(client.id), c)
      void qc.invalidateQueries({ queryKey: clientKeys.all })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const next: Record<string, unknown> = { ...d, phone: d.phone.replace(/[\s()-]/g, '') }
    const before: Record<string, unknown> = {
      ...client,
      lastName: client.lastName ?? '',
      phone: client.phone ?? '',
      email: client.email ?? '',
      birthday: client.birthday ?? '',
      address: client.address ?? '',
      source: client.source ?? '',
      notes: client.notes ?? '',
    }
    const changed = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== before[k]))
    if (!Object.keys(changed).length) return onClose()
    const p = clientUpdateSchema.safeParse(changed)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const text = (k: 'firstName' | 'lastName' | 'phone' | 'email' | 'birthday' | 'address' | 'source', extra: Record<string, unknown> = {}) => (
    <TextField label={t(`clients.fields.${k}`)} value={d[k]} onChange={(e) => setD({ ...d, [k]: e.target.value })} error={errors[k]} autoComplete="off" {...extra} />
  )

  return (
    <Modal
      open
      onClose={onClose}
      title={t('clients.edit.title', { name: client.name })}
      icon="edit"
      width={620}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="edit-client" className="btn accent" disabled={save.isPending}>
            {t('settings.saveChanges')}
          </button>
        </>
      }
    >
      <form id="edit-client" className="cl-form" onSubmit={submit} noValidate>
        {save.error && !Object.keys(errors).length ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
        <div className="cl-form-row">
          {text('firstName')}
          {text('lastName')}
        </div>
        <div className="cl-form-row">
          {text('phone', { hint: t('clients.fields.phoneHintLocal', { example: phoneExample(session?.tenant?.country) }), inputMode: 'tel' })}
          {text('email', { type: 'email' })}
        </div>
        <div className="cl-form-row">
          <Pick label={t('clients.fields.gender')} value={d.gender} onChange={(v) => setD({ ...d, gender: v as Client['gender'] })} error={errors.gender}>
            {GENDERS.map((g) => (
              <option key={g} value={g}>
                {t(`clients.gender.${g}`)}
              </option>
            ))}
          </Pick>
          {text('birthday', { type: 'date' })}
        </div>
        {text('address')}
        {text('source', { hint: t('clients.fields.sourceHint') })}
        <div className="field">
          <label className="field-label" htmlFor="client-about">
            {t('clients.fields.notes')}
          </label>
          <textarea id="client-about" className="input" rows={3} value={d.notes} onChange={(e) => setD({ ...d, notes: e.target.value })} />
          {errors.notes ? <small className="field-error">{errors.notes}</small> : null}
        </div>
        <fieldset className="cl-optins">
          <legend className="field-label">{t('clients.fields.optIns')}</legend>
          <small className="field-hint">{t('clients.fields.optInsHint')}</small>
          {OPT_IN_CHANNELS.map((c) => (
            <label key={c} className="cl-check">
              <input type="checkbox" checked={d[OPT_KEY[c]]} onChange={(e) => setD({ ...d, [OPT_KEY[c]]: e.target.checked })} /> {t(`clients.channel.${c}`)}
            </label>
          ))}
        </fieldset>
      </form>
    </Modal>
  )
}
