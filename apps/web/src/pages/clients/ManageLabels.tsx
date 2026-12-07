import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { segmentUpdateSchema, tagCreateSchema, tagUpdateSchema } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { type Segment, type Tag, useSegments, useTags } from './data'

const DEFAULT_COLOR = '#7c5cff'

/** One name (and, for tags, a colour) edited in place; used for adding a tag too. */
type Check = (v: unknown) => { success: true; data: unknown } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }

function NameForm({
  label,
  start,
  withColor,
  submitText,
  check,
  save,
  onCancel,
}: {
  label: string
  start: { name: string; color?: string | null }
  withColor: boolean
  submitText: string
  check: Check
  save: (body: unknown) => Promise<unknown>
  onCancel?: () => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [name, setName] = useState(start.name)
  const [color, setColor] = useState(start.color ?? DEFAULT_COLOR)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setFailure(null)
    const p = check(withColor ? { name, color } : { name })
    if (!p.success) return setErrors(zodFields(p.error.issues.map((i) => ({ path: i.path.map(String), message: i.message }))))
    setBusy(true)
    try {
      const sent = name
      await save(p.data)
      setErrors({})
      // The list shows the new name before save() returns: keep anything typed since then.
      if (!onCancel) setName((now) => (now === sent ? '' : now))
    } catch (err) {
      const f = apiFields(err)
      setErrors(f)
      if (!Object.keys(f).length) setFailure(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="cl-label-form" onSubmit={submit} noValidate aria-label={label}>
      <TextField label={t('clients.labels.name')} value={name} onChange={(e) => setName(e.target.value)} error={errors.name} maxLength={80} autoFocus={Boolean(onCancel)} />
      {withColor ? (
        <div className="field">
          <label className="field-label" htmlFor={`${label}-color`}>
            {t('clients.labels.color')}
          </label>
          <input id={`${label}-color`} type="color" className="cl-color" value={color} onChange={(e) => setColor(e.target.value)} />
        </div>
      ) : null}
      {onCancel ? (
        <button type="button" className="btn ghost" onClick={onCancel}>
          {t('settings.cancel')}
        </button>
      ) : null}
      <button type="submit" className="btn accent" disabled={busy}>
        {submitText}
      </button>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
    </form>
  )
}

function Row({
  icon,
  color,
  name,
  meta,
  editLabel,
  removeLabel,
  onEdit,
  onRemove,
}: {
  icon: string
  color?: string | null
  name: string
  meta: string
  editLabel: string
  removeLabel: string
  onEdit: () => void
  onRemove: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [confirm, setConfirm] = useState(false)
  const remove = useMutation({ mutationFn: onRemove })
  return (
    <li className="cl-label-row">
      <span className="cl-label-ic" style={color ? { color } : undefined}>
        <Icon name={icon} size={16} />
      </span>
      <span className="grow">
        <strong>{name}</strong>
        <small className="muted">{meta}</small>
      </span>
      {confirm ? (
        <>
          <span className="muted">{t('clients.labels.sure')}</span>
          <button type="button" className="btn sm ghost" onClick={() => setConfirm(false)}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn sm danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {t('clients.labels.remove')}
          </button>
        </>
      ) : (
        <>
          <button type="button" className="btn sm ghost" onClick={onEdit} aria-label={editLabel}>
            <Icon name="pencil" size={14} />
          </button>
          <button type="button" className="btn sm ghost" onClick={() => setConfirm(true)} aria-label={removeLabel}>
            <Icon name="trash" size={14} />
          </button>
        </>
      )}
      {remove.error ? <small className="field-error">{errorText(remove.error)}</small> : null}
    </li>
  )
}

/**
 * Tags (with a colour) and saved segments: add, rename, remove. Removing a tag takes it off every client; removing a
 * segment leaves the clients alone.
 */
export function ManageLabels({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const tags = useTags()
  const segments = useSegments()
  const [editing, setEditing] = useState<string | null>(null)
  const refresh = () => qc.invalidateQueries({ queryKey: ['clients'] })
  const done = async () => {
    await refresh()
    setEditing(null)
  }
  const checkTag = (v: unknown) => tagCreateSchema.safeParse(v)
  const checkTagEdit = (v: unknown) => tagUpdateSchema.safeParse(v)
  const checkSegment = (v: unknown) => segmentUpdateSchema.safeParse(v)

  const tagRow = (g: Tag) =>
    editing === g.id ? (
      <li key={g.id}>
        <NameForm
          label={t('clients.labels.editTag', { name: g.name })}
          start={g}
          withColor
          submitText={t('settings.saveChanges')}
          onCancel={() => setEditing(null)}
          check={checkTagEdit}
          save={(body) => api(`/tags/${g.id}`, { method: 'PATCH', body }).then(done)}
        />
      </li>
    ) : (
      <Row
        key={g.id}
        icon="tag"
        color={g.color}
        name={g.name}
        meta={t('clients.labels.clients', { count: g.clients ?? 0 })}
        editLabel={t('clients.labels.editTag', { name: g.name })}
        removeLabel={t('clients.labels.removeTag', { name: g.name })}
        onEdit={() => setEditing(g.id)}
        onRemove={() => api(`/tags/${g.id}`, { method: 'DELETE' }).then(refresh)}
      />
    )
  const segmentRow = (s: Segment) =>
    editing === s.id ? (
      <li key={s.id}>
        <NameForm
          label={t('clients.labels.editSegment', { name: s.name })}
          start={s}
          withColor={false}
          submitText={t('settings.saveChanges')}
          onCancel={() => setEditing(null)}
          check={checkSegment}
          save={(body) => api(`/segments/${s.id}`, { method: 'PATCH', body }).then(done)}
        />
      </li>
    ) : (
      <Row
        key={s.id}
        icon="filter"
        name={s.name}
        meta={t('clients.labels.clients', { count: s.clients })}
        editLabel={t('clients.labels.editSegment', { name: s.name })}
        removeLabel={t('clients.labels.removeSegment', { name: s.name })}
        onEdit={() => setEditing(s.id)}
        onRemove={() => api(`/segments/${s.id}`, { method: 'DELETE' }).then(refresh)}
      />
    )

  return (
    <Modal open onClose={onClose} title={t('clients.labels.title')} sub={t('clients.labels.sub')} icon="tag" width={620}>
      <div className="cl-labels">
        <section aria-labelledby="labels-tags">
          <h3 id="labels-tags">{t('clients.labels.tags')}</h3>
          {tags.data?.length ? <ul className="cl-label-list">{tags.data.map(tagRow)}</ul> : <p className="muted">{t('clients.labels.noTags')}</p>}
          <NameForm label={t('clients.labels.addTag')} start={{ name: '', color: DEFAULT_COLOR }} withColor submitText={t('clients.labels.addTag')} check={checkTag} save={(body) => api('/tags', { body }).then(done)} />
        </section>
        <section aria-labelledby="labels-segments">
          <h3 id="labels-segments">{t('clients.labels.segments')}</h3>
          {segments.data?.length ? <ul className="cl-label-list">{segments.data.map(segmentRow)}</ul> : <p className="muted">{t('clients.labels.noSegments')}</p>}
        </section>
      </div>
    </Modal>
  )
}
