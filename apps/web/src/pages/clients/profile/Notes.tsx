import { type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { clientNoteCreateSchema, NOTE_KINDS } from '@salon/shared'
import { Alert, apiFields, useErrorText, zodFields } from '../../../auth/kit'
import { Chip, Empty, Icon, Menu } from '../../../components/typed'
import { api } from '../../../lib/api'
import { cx } from '../../../lib/format'
import { Pick } from '../../settings/common'

interface Note {
  id: string
  body: string
  kind: (typeof NOTE_KINDS)[number]
  isPinned: boolean
  author: { id: string; name: string } | null
  createdAt: string
}
const TONE: Record<Note['kind'], string | undefined> = {
  note: undefined,
  formula: 'accent',
  allergy: 'danger',
  medical: 'warning',
}

/** Notes, colour formulas, allergies and medical notes; pinned ones first. */
export function Notes({ clientId, canEdit }: { clientId: string; canEdit: boolean }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const key = ['clients', 'notes', clientId]
  const notes = useQuery({
    queryKey: key,
    queryFn: () => api<{ data: Note[] }>(`/clients/${clientId}/notes`).then((r) => r.data),
  })
  const [body, setBody] = useState('')
  const [kind, setKind] = useState<Note['kind']>('note')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const when = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }), [i18n.resolvedLanguage])
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key })
    void qc.invalidateQueries({ queryKey: ['clients', 'timeline', clientId] })
  }

  const add = useMutation({
    mutationFn: (b: unknown) => api(`/clients/${clientId}/notes`, { body: b }),
    onSuccess: () => {
      setBody('')
      setKind('note')
      refresh()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const change = useMutation({
    mutationFn: ({ id, b }: { id: string; b: unknown }) => api(`/clients/${clientId}/notes/${id}`, { method: 'PATCH', body: b }),
    onSuccess: refresh,
  })
  const remove = useMutation({
    mutationFn: (id: string) => api(`/clients/${clientId}/notes/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = clientNoteCreateSchema.safeParse({ body, kind })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    add.mutate(p.data)
  }

  return (
    <div className="cl-notes">
      {canEdit ? (
        <form className="cl-note-form" onSubmit={submit} noValidate>
          <div className="field">
            <label className="field-label" htmlFor="note-body">
              {t('clients.notes.new')}
            </label>
            <textarea id="note-body" className={cx('input', errors.body && 'invalid')} rows={3} value={body} onChange={(e) => setBody(e.target.value)} aria-invalid={errors.body ? true : undefined} />
            {errors.body ? <small className="field-error">{errors.body}</small> : null}
          </div>
          <div className="cl-note-actions">
            <Pick label={t('clients.notes.kindLabel')} value={kind} onChange={(v) => setKind(v as Note['kind'])}>
              {NOTE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(`clients.notes.kind.${k}`)}
                </option>
              ))}
            </Pick>
            <button type="submit" className="btn accent" disabled={add.isPending}>
              <Icon name="plus" size={16} /> {t('clients.notes.add')}
            </button>
          </div>
          {add.error && !Object.keys(errors).length ? <Alert tone="error">{errorText(add.error)}</Alert> : null}
        </form>
      ) : null}
      {notes.data?.length ? (
        <ul className="cl-note-list">
          {notes.data.map((n) => (
            <li key={n.id} className={cx('cl-note', n.isPinned && 'pinned', `k-${n.kind}`)}>
              <div className="cl-note-head">
                <Chip tone={TONE[n.kind]}>{t(`clients.notes.kind.${n.kind}`)}</Chip>
                {n.isPinned ? <Icon name="pin" size={14} title={t('clients.notes.pinned')} /> : null}
                <small className="muted">
                  {n.author?.name ?? t('clients.notes.someone')} · {when.format(new Date(n.createdAt))}
                </small>
                <span className="grow" />
                {canEdit ? (
                  <Menu
                    label={t('clients.notes.actions')}
                    items={[
                      {
                        label: n.isPinned ? t('clients.notes.unpin') : t('clients.notes.pin'),
                        icon: 'pin',
                        run: () => change.mutate({ id: n.id, b: { isPinned: !n.isPinned } }),
                      },
                      {
                        label: t('clients.notes.delete'),
                        icon: 'trash',
                        tone: 'danger',
                        run: () => remove.mutate(n.id),
                      },
                    ]}
                  />
                ) : null}
              </div>
              <p>{n.body}</p>
            </li>
          ))}
        </ul>
      ) : notes.isPending ? null : (
        <Empty icon="note" title={t('clients.notes.empty')} />
      )}
    </div>
  )
}
