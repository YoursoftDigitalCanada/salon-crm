import { type FormEvent, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Alert, apiFields, useErrorText } from '../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead } from '../components/typed'
import { api } from '../lib/api'
import { type AdminAnnouncement, fromLocalInput, toLocalInput } from './data'

const TONE = { live: 'green', scheduled: 'blue', ended: 'muted' } as const

/**
 * Global announcements: a banner every signed-in user sees in the dashboard from its start until its end (or until
 * they close it). Plain text only: what is typed is shown as typed, never as HTML.
 */
export default function AnnouncementsPage() {
  const { t, i18n } = useTranslation()
  const lang = i18n.resolvedLanguage ?? 'en'
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['admin', 'announcements'], queryFn: () => api<{ data: AdminAnnouncement[] }>('/admin/announcements') })
  const [editing, setEditing] = useState<AdminAnnouncement | 'new' | null>(null)
  const remove = useMutation({
    mutationFn: (id: string) => api(`/admin/announcements/${id}`, { method: 'DELETE' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['admin', 'announcements'] }),
  })
  const when = (iso: string | null) => (iso ? new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : t('admin.announcements.noEnd'))
  const rows = q.data?.data ?? []

  return (
    <>
      <PageHead title={t('admin.announcements.title')} sub={t('admin.announcements.sub')}>
        <button type="button" className="btn accent" onClick={() => setEditing('new')}>
          <Icon name="plus" size={16} /> {t('admin.announcements.new')}
        </button>
      </PageHead>
      {q.isError ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {remove.isError ? <Alert tone="error">{errorText(remove.error)}</Alert> : null}
      {q.isSuccess && !rows.length ? <Empty icon="bell" title={t('admin.announcements.none')} /> : null}
      <div className="admin-stack" data-testid="admin-announcements">
        {rows.map((a) => (
          <Card key={a.id} className="admin-card admin-ann">
            <header>
              <h3>{a.title}</h3>
              <Chip tone={TONE[a.state ?? 'live']} dot={a.state === 'live'}>
                {t(`admin.announcements.state.${a.state ?? 'live'}`)}
              </Chip>
            </header>
            <p className="admin-ann-body">{a.body}</p>
            <small className="muted">
              {when(a.startsAt)} → {when(a.endsAt)} · {t('admin.announcements.dismissals', { count: a.dismissals ?? 0 })}
            </small>
            <div className="admin-actions">
              <button type="button" className="btn soft sm" onClick={() => setEditing(a)}>
                <Icon name="edit" size={14} /> {t('admin.announcements.edit')}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => window.confirm(t('admin.announcements.confirmDelete')) && remove.mutate(a.id)}>
                <Icon name="trash" size={14} /> {t('admin.announcements.delete')}
              </button>
            </div>
          </Card>
        ))}
      </div>
      {editing ? <AnnouncementModal value={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

function AnnouncementModal({ value, onClose }: { value: AdminAnnouncement | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [title, setTitle] = useState(value?.title ?? '')
  const [body, setBody] = useState(value?.body ?? '')
  const [startsAt, setStartsAt] = useState(toLocalInput(value?.startsAt ?? new Date().toISOString()))
  const [endsAt, setEndsAt] = useState(toLocalInput(value?.endsAt))
  const [fields, setFields] = useState<Record<string, string>>({})
  const m = useMutation({
    mutationFn: () => {
      const payload = { title: title.trim(), body: body.trim(), startsAt: fromLocalInput(startsAt), endsAt: fromLocalInput(endsAt) }
      return value ? api(`/admin/announcements/${value.id}`, { method: 'PATCH', body: payload }) : api('/admin/announcements', { body: payload })
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'announcements'] })
      onClose()
    },
    onError: (err) => setFields(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const f: Record<string, string> = {}
    if (!title.trim()) f.title = t('admin.required')
    if (!body.trim()) f.body = t('admin.required')
    if (!startsAt) f.startsAt = t('admin.required')
    if (startsAt && endsAt && (fromLocalInput(endsAt) ?? '') <= (fromLocalInput(startsAt) ?? '')) f.endsAt = t('admin.announcements.endAfterStart')
    setFields(f)
    if (!Object.keys(f).length) m.mutate()
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={value ? t('admin.announcements.edit') : t('admin.announcements.new')}
      sub={t('admin.announcements.plain')}
      icon="bell"
      width={560}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button type="submit" form="admin-ann" className="btn accent" disabled={m.isPending}>
            {t('admin.save')}
          </button>
        </>
      }
    >
      <form id="admin-ann" className="form" onSubmit={submit} noValidate>
        {m.isError && !Object.keys(fields).length ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
        <div className="field">
          <label className="field-label" htmlFor="ann-title">
            {t('admin.announcements.titleField')}
          </label>
          <input id="ann-title" className={`input${fields.title ? ' invalid' : ''}`} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
          {fields.title ? <small className="field-error">{fields.title}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="ann-body">
            {t('admin.announcements.body')}
          </label>
          <textarea id="ann-body" className={`input${fields.body ? ' invalid' : ''}`} rows={4} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} />
          {fields.body ? <small className="field-error">{fields.body}</small> : null}
        </div>
        <div className="field-row">
          <div className="field">
            <label className="field-label" htmlFor="ann-start">
              {t('admin.announcements.starts')}
            </label>
            <input id="ann-start" type="datetime-local" className={`input${fields.startsAt ? ' invalid' : ''}`} value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
            {fields.startsAt ? <small className="field-error">{fields.startsAt}</small> : null}
          </div>
          <div className="field">
            <label className="field-label" htmlFor="ann-end">
              {t('admin.announcements.ends')}
            </label>
            <input id="ann-end" type="datetime-local" className={`input${fields.endsAt ? ' invalid' : ''}`} value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            {fields.endsAt ? <small className="field-error">{fields.endsAt}</small> : null}
          </div>
        </div>
      </form>
    </Modal>
  )
}
