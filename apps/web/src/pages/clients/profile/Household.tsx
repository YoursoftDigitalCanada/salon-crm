// A client's household (Phase 17, acceptance #24): everyone on the same phone number, the number's holder first.
// "Add family member on this number" makes a new profile without a number of its own in the holder's household; the
// WhatsApp bot and the phone receptionist then ask which of them a booking is for. Unlinking takes one person out.
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type HouseholdView, householdMemberCreateSchema } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../../auth/kit'
import { Avatar, Chip, Empty, Icon } from '../../../components/typed'
import { api } from '../../../lib/api'
import { Confirm } from '../../settings/common'
import { clientKeys, hueOf, useNav } from '../data'

export function Household({ clientId, canEdit, hasPhone }: { clientId: string; canEdit: boolean; hasPhone: boolean }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { go } = useNav()
  const key = ['clients', 'household', clientId]
  const q = useQuery({ queryKey: key, queryFn: () => api<HouseholdView>(`/clients/${clientId}/household`) })
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [unlinking, setUnlinking] = useState<{ id: string; name: string } | null>(null)
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key })
    void qc.invalidateQueries({ queryKey: clientKeys.all })
  }

  const add = useMutation({
    mutationFn: (b: unknown) => api<HouseholdView & { added: string }>(`/clients/${clientId}/household`, { body: b }),
    onSuccess: (v) => {
      qc.setQueryData(key, v)
      setFirstName('')
      setLastName('')
      refresh()
    },
    onError: (err) => setErrors(apiFields(err)),
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = householdMemberCreateSchema.safeParse({ firstName, lastName })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    add.mutate(p.data)
  }

  if (q.error) return <Alert tone="error">{errorText(q.error)}</Alert>
  if (!q.data) return null
  const h = q.data
  const shared = h.members.length > 1
  const canAdd = canEdit && (hasPhone || Boolean(h.phone))
  return (
    <div className="cl-notes" data-testid="household">
      {shared ? (
        <ul className="cl-household">
          {h.members.map((m) => (
            <li key={m.id} className="cl-dupe" data-testid="household-member">
              <Avatar name={m.name} hue={hueOf(m.id)} size={36} />
              <div className="cl-dupe-who">
                {m.id === clientId ? (
                  <strong>{m.name}</strong>
                ) : (
                  <button type="button" className="btn ghost sm" onClick={() => go('contacts', m.id)}>
                    {m.name}
                  </button>
                )}
                <span className="cl-tags">{m.holdsNumber ? <Chip tone="accent">{t('clients.household.holder', { phone: h.phone })}</Chip> : <small className="muted">{t('clients.household.sharesNumber')}</small>}</span>
              </div>
              {canEdit && !m.holdsNumber ? (
                <div className="cl-dupe-actions">
                  <button type="button" className="btn sm ghost" onClick={() => setUnlinking({ id: m.id, name: m.name })}>
                    <Icon name="close" size={15} /> {t('clients.household.unlink')}
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <Empty icon="users" title={t('clients.household.alone')} body={canAdd ? t('clients.household.aloneBody') : hasPhone || h.phone ? undefined : t('clients.household.noNumber')} />
      )}
      {canAdd ? (
        <form className="cl-note-form" onSubmit={submit} noValidate aria-label={t('clients.household.add')}>
          <strong>{t('clients.household.add')}</strong>
          <TextField label={t('clients.fields.firstName')} value={firstName} onChange={(e) => setFirstName(e.target.value)} error={errors.firstName} />
          <TextField label={t('clients.fields.lastName')} value={lastName} onChange={(e) => setLastName(e.target.value)} error={errors.lastName} />
          {add.error && !Object.keys(apiFields(add.error)).length ? <Alert tone="error">{errorText(add.error)}</Alert> : null}
          <div>
            <button type="submit" className="btn accent" disabled={add.isPending}>
              <Icon name="plus" size={15} /> {t('clients.household.addButton')}
            </button>
          </div>
        </form>
      ) : null}
      {unlinking ? (
        <Confirm
          title={t('clients.household.unlinkTitle', { name: unlinking.name })}
          body={t('clients.household.unlinkBody', { name: unlinking.name })}
          action={t('clients.household.unlink')}
          run={async () => {
            const v = await api<HouseholdView>(`/clients/${clientId}/household/${unlinking.id}`, { method: 'DELETE' })
            qc.setQueryData(key, v)
            refresh()
          }}
          onClose={() => setUnlinking(null)}
        />
      ) : null}
    </div>
  )
}
