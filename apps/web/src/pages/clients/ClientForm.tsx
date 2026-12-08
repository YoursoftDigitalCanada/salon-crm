import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { clientCreateSchema, GENDERS, phoneExample } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Icon, Modal } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { Pick } from '../settings/common'
import { type Client, clientKeys } from './data'

interface Draft {
  firstName: string
  lastName: string
  phone: string
  email: string
  gender: (typeof GENDERS)[number]
  birthday: string
}
const EMPTY: Draft = {
  firstName: '',
  lastName: '',
  phone: '',
  email: '',
  gender: 'unspecified',
  birthday: '',
}

/** Add a client. A phone that already belongs to someone offers to open that client instead. */
export function AddClient({ onClose, onCreated, onOpen }: { onClose: () => void; onCreated: (c: Client) => void; onOpen: (id: string) => void }) {
  const { t } = useTranslation()
  const { session } = useAuth()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [d, setD] = useState<Draft>(EMPTY)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [taken, setTaken] = useState<string | null>(null)
  const set = (k: keyof Draft) => (v: string) => setD((x) => ({ ...x, [k]: v }))

  const save = useMutation({
    mutationFn: (body: unknown) => api<Client>('/clients', { body }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: clientKeys.all })
      onCreated(c)
    },
    onError: (err) => {
      setErrors(apiFields(err))
      if (err instanceof ApiError && err.code === 'PHONE_TAKEN' && typeof err.details.clientId === 'string') setTaken(err.details.clientId)
    },
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTaken(null)
    const body = {
      ...d,
      phone: d.phone.replace(/[\s()-]/g, ''),
      lastName: d.lastName || null,
      email: d.email || null,
      birthday: d.birthday || null,
    }
    const p = clientCreateSchema.safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t('clients.add.title')}
      icon="userPlus"
      width={520}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="add-client" className="btn accent" disabled={save.isPending}>
            <Icon name="userPlus" size={16} /> {t('clients.add.save')}
          </button>
        </>
      }
    >
      <form id="add-client" className="cl-form" onSubmit={submit} noValidate>
        {save.error && !Object.keys(errors).length ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
        <div className="cl-form-row">
          <TextField label={t('clients.fields.firstName')} value={d.firstName} onChange={(e) => set('firstName')(e.target.value)} error={errors.firstName} autoFocus autoComplete="off" />
          <TextField label={t('clients.fields.lastName')} value={d.lastName} onChange={(e) => set('lastName')(e.target.value)} error={errors.lastName} autoComplete="off" />
        </div>
        <TextField label={t('clients.fields.phone')} value={d.phone} onChange={(e) => set('phone')(e.target.value)} error={errors.phone} hint={t('clients.fields.phoneHintLocal', { example: phoneExample(session?.tenant?.country) })} inputMode="tel" autoComplete="off" />
        {taken ? (
          <button type="button" className="btn sm soft cl-taken" onClick={() => onOpen(taken)}>
            <Icon name="eye" size={15} /> {t('clients.add.openExisting')}
          </button>
        ) : null}
        <TextField label={t('clients.fields.email')} type="email" value={d.email} onChange={(e) => set('email')(e.target.value)} error={errors.email} autoComplete="off" />
        <div className="cl-form-row">
          <Pick label={t('clients.fields.gender')} value={d.gender} onChange={set('gender')} error={errors.gender}>
            {GENDERS.map((g) => (
              <option key={g} value={g}>
                {t(`clients.gender.${g}`)}
              </option>
            ))}
          </Pick>
          <TextField label={t('clients.fields.birthday')} type="date" value={d.birthday} onChange={(e) => set('birthday')(e.target.value)} error={errors.birthday} />
        </div>
      </form>
    </Modal>
  )
}
