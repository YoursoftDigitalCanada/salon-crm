import { type DragEvent, type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Empty, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { useWhen } from './hooks'
import {
  KB_KEY,
  type KbNote,
  type KbNotes,
  type KbUpload,
  type KbUploads,
  type KbWebsite,
  NOTES_KEY,
  sourceBusy,
  type SourceStatus,
  UPLOAD_ACCEPT,
  UPLOAD_MAX_BYTES,
  uploadKindOk,
  UPLOADS_KEY,
  WEBSITE_KEY,
} from './data'

/**
 * Phase 18D: the owner's own knowledge for the AI, besides what the salon's records give it. Documents (PDF, Word,
 * text, Markdown) read in the background; the salon's website, imported in the background with Refresh; and short
 * notes edited in place. Each becomes knowledge documents in the list below, searched like the rest.
 */
const STATUS_TONE: Record<SourceStatus, string> = { queued: 'blue', running: 'blue', completed: 'green', failed: 'red' }

/** When a source's background work ends, its sync has been queued: look at the knowledge overview again, so its
 * documents and the sync's status show up without a reload. */
function useWhenDone(working: boolean) {
  const qc = useQueryClient()
  const was = useRef(working)
  useEffect(() => {
    if (was.current && !working) void qc.invalidateQueries({ queryKey: KB_KEY })
    was.current = working
  }, [working, qc])
}

function useNumber() {
  const { i18n } = useTranslation()
  return new Intl.NumberFormat(i18n.resolvedLanguage)
}
const size = (n: number, fmt: Intl.NumberFormat) => (n >= 1024 * 1024 ? `${fmt.format(Math.round((n / 1024 / 1024) * 10) / 10)} MB` : `${fmt.format(Math.max(1, Math.round(n / 1024)))} KB`)

export function UploadsCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const fmt = useNumber()
  const qc = useQueryClient()
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const [sending, setSending] = useState<string[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const [removing, setRemoving] = useState<KbUpload | null>(null)
  const uploads = useQuery({
    queryKey: UPLOADS_KEY,
    queryFn: () => api<KbUploads>('/kb/uploads'),
    // While a document is being read, look again every few seconds.
    refetchInterval: (q) => (q.state.data?.data.some((u) => sourceBusy(u.status)) ? 2000 : false),
  })
  useWhenDone(!!uploads.data?.data.some((u) => sourceBusy(u.status)))
  const refresh = () => void qc.invalidateQueries({ queryKey: ['ai'] })

  const send = async (files: File[]) => {
    const problems: string[] = []
    for (const f of files) {
      if (!uploadKindOk(f.name)) problems.push(t('ai.kb.uploads.wrongType', { name: f.name }))
      else if (f.size > UPLOAD_MAX_BYTES) problems.push(t('ai.kb.uploads.tooBig', { name: f.name }))
    }
    setErrors(problems)
    const ok = files.filter((f) => uploadKindOk(f.name) && f.size <= UPLOAD_MAX_BYTES)
    for (const f of ok) {
      setSending((s) => [...s, f.name])
      try {
        const fd = new FormData()
        fd.append('file', f)
        await api('/kb/uploads', { body: fd })
        toast({ title: t('ai.kb.uploads.added'), icon: 'file' })
      } catch (e) {
        setErrors((x) => [...x, `${f.name}: ${errorText(e)}`])
      } finally {
        setSending((s) => s.filter((n) => n !== f.name))
        refresh()
      }
    }
  }
  const drop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    void send(Array.from(e.dataTransfer.files))
  }

  const d = uploads.data
  return (
    <Card className="st-card" d={150}>
      <CardHead title={t('ai.kb.uploads.title')} sub={t('ai.kb.uploads.sub')} />
      {uploads.error ? <Alert tone="error">{errorText(uploads.error)}</Alert> : null}
      <div
        className={over ? 'ai-drop over' : 'ai-drop'}
        onDragOver={(e) => {
          e.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        data-testid="kb-upload-drop"
      >
        <Icon name="upload" size={20} />
        <span>
          {t('ai.kb.uploads.drop')}{' '}
          <button type="button" className="btn soft sm" onClick={() => input.current?.click()}>
            {t('ai.kb.uploads.choose')}
          </button>
        </span>
        <input
          ref={input}
          type="file"
          hidden
          multiple
          accept={UPLOAD_ACCEPT}
          data-testid="kb-upload-input"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            void send(files)
          }}
        />
        {d ? <small className="muted">{t('ai.kb.uploads.usage', { files: d.data.length, maxFiles: d.limits.files, used: fmt.format(d.limits.usedChars), total: fmt.format(d.limits.totalChars) })}</small> : null}
      </div>
      {errors.map((e) => (
        <Alert key={e} tone="error">
          {e}
        </Alert>
      ))}
      {sending.length || d?.data.length ? (
        <ul className="st-list" aria-label={t('ai.kb.uploads.title')}>
          {sending.map((name) => (
            <li key={`sending-${name}`} className="st-row">
              <span className="st-row-ic">
                <Icon name="upload" size={18} />
              </span>
              <div>
                <strong>{name}</strong>
                <small>{t('ai.kb.uploads.uploading', { name })}</small>
              </div>
              <progress className="ai-progress" aria-label={t('ai.kb.uploads.uploading', { name })} />
            </li>
          ))}
          {d?.data.map((u) => (
            <li key={u.id} className="st-row" data-testid="kb-upload">
              <span className="st-row-ic">
                <Icon name="file" size={18} />
              </span>
              <div>
                <strong>{u.fileName}</strong>
                <small>
                  {u.status === 'failed' && u.error
                    ? u.error
                    : `${t('ai.kb.uploads.meta', { size: size(u.sizeBytes, fmt), chars: fmt.format(u.chars) })} · ${t('ai.kb.chunks', { count: u.chunks })}`}
                </small>
              </div>
              <Chip tone={STATUS_TONE[u.status]} dot>
                <span data-testid="kb-upload-status">{t(`ai.kb.uploads.status.${u.status}`)}</span>
              </Chip>
              <div className="st-actions">
                <button type="button" className="btn ghost sm" onClick={() => setRemoving(u)} aria-label={t('ai.kb.uploads.remove', { name: u.fileName })}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : uploads.isSuccess ? (
        <Empty icon="file" title={t('ai.kb.uploads.empty')} body={t('ai.kb.uploads.emptyBody')} />
      ) : null}
      {removing ? (
        <Confirm
          title={t('ai.kb.uploads.removeTitle')}
          body={t('ai.kb.uploads.removeBody', { name: removing.fileName })}
          action={t('ai.kb.remove')}
          run={async () => {
            await api(`/kb/uploads/${removing.id}`, { method: 'DELETE' })
            refresh()
          }}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  )
}

export function WebsiteCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const when = useWhen()
  const qc = useQueryClient()
  const site = useQuery({
    queryKey: WEBSITE_KEY,
    queryFn: () => api<KbWebsite>('/kb/website'),
    refetchInterval: (q) => (sourceBusy(q.state.data?.website?.status) ? 2000 : false),
  })
  const w = site.data?.website ?? null
  useWhenDone(sourceBusy(w?.status))
  const [url, setUrl] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['ai'] })
    toast({ title: t('ai.kb.website.started'), icon: 'globe' })
  }
  const save = useMutation({ mutationFn: (u: string) => api('/kb/website', { method: 'PUT', body: { url: u } }), onSuccess: done })
  const again = useMutation({ mutationFn: () => api('/kb/website/refresh', { method: 'POST' }), onSuccess: done })
  const value = url ?? w?.url ?? ''
  const fields = save.error ? apiFields(save.error) : {}
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate(value.trim())
  }
  const working = sourceBusy(w?.status)
  return (
    <Card className="st-card" d={170}>
      <CardHead title={t('ai.kb.website.title')} sub={t('ai.kb.website.sub')} />
      {site.error ? <Alert tone="error">{errorText(site.error)}</Alert> : null}
      <form className="ai-site-form" onSubmit={submit} noValidate aria-label={t('ai.kb.website.title')}>
        <TextField
          label={t('ai.kb.website.url')}
          value={value}
          type="url"
          inputMode="url"
          maxLength={2000}
          placeholder={t('ai.kb.website.placeholder')}
          onChange={(e) => setUrl(e.target.value)}
          error={fields.url}
        />
        <button type="submit" className="btn accent sm" disabled={save.isPending || working || !value.trim()}>
          <Icon name="download" size={14} /> {t('ai.kb.website.import')}
        </button>
      </form>
      <small className="muted">{t('ai.kb.website.hint')}</small>
      {save.error && !Object.keys(fields).length ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
      {again.error ? <Alert tone="error">{errorText(again.error)}</Alert> : null}
      {w ? (
        <div className="st-row ai-doc" data-testid="kb-website">
          <span className="st-row-ic">
            <Icon name="globe" size={18} />
          </span>
          <div>
            <strong>{w.siteUrl ?? w.url}</strong>
            <small>
              {w.status === 'failed' && w.error
                ? w.error
                : [
                    t('ai.kb.website.pages', { count: w.pagesFound }),
                    w.importedAt ? t('ai.kb.website.imported', { when: when.format(new Date(w.importedAt)) }) : null,
                    w.limited ? t(`ai.kb.website.limited.${w.limited}`) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
            </small>
          </div>
          <Chip tone={STATUS_TONE[w.status]} dot>
            <span data-testid="kb-website-status">{t(`ai.kb.website.status.${w.status}`)}</span>
          </Chip>
          <div className="st-actions">
            <button type="button" className="btn soft sm" disabled={working || again.isPending} onClick={() => again.mutate()}>
              <Icon name="refresh" size={14} /> {t('ai.kb.website.refresh')}
            </button>
            <button type="button" className="btn ghost sm" onClick={() => setRemoving(true)} aria-label={t('ai.kb.website.remove')}>
              <Icon name="trash" size={14} />
            </button>
          </div>
          {w.pages.length ? (
            <ol className="ai-chunks">
              {w.pages.map((p) => (
                <li key={p.id}>
                  <strong>{p.title}</strong> · {p.url} · {t('ai.kb.chunks', { count: p.chunks })}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
      {removing && w ? (
        <Confirm
          title={t('ai.kb.website.removeTitle')}
          body={t('ai.kb.website.removeBody', { url: w.url })}
          action={t('ai.kb.remove')}
          run={async () => {
            await api('/kb/website', { method: 'DELETE' })
            setUrl(null)
            await qc.invalidateQueries({ queryKey: ['ai'] })
          }}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </Card>
  )
}

export function NotesCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const notes = useQuery({ queryKey: NOTES_KEY, queryFn: () => api<KbNotes>('/kb/notes') })
  const [editing, setEditing] = useState<string | 'new' | null>(null)
  const [removing, setRemoving] = useState<KbNote | null>(null)
  const rows = notes.data?.data ?? []
  const limits = notes.data?.limits ?? { notes: 30, title: 120, body: 4000 }
  return (
    <Card className="st-card" d={190}>
      <CardHead title={t('ai.kb.notes.title')} sub={t('ai.kb.notes.sub')}>
        <button type="button" className="btn soft sm" disabled={editing === 'new' || rows.length >= limits.notes} onClick={() => setEditing('new')}>
          <Icon name="plus" size={14} /> {t('ai.kb.notes.add')}
        </button>
      </CardHead>
      {notes.error ? <Alert tone="error">{errorText(notes.error)}</Alert> : null}
      {editing === 'new' ? <NoteForm note={null} limits={limits} onClose={() => setEditing(null)} /> : null}
      {rows.length ? (
        <ul className="st-list" aria-label={t('ai.kb.notes.title')}>
          {rows.map((n) =>
            editing === n.id ? (
              <li key={n.id}>
                <NoteForm note={n} limits={limits} onClose={() => setEditing(null)} />
              </li>
            ) : (
              <li key={n.id} className="st-row" data-testid="kb-note">
                <span className="st-row-ic">
                  <Icon name="note" size={18} />
                </span>
                <div>
                  <strong>{n.title}</strong>
                  <small className="ai-note-body">{n.body}</small>
                </div>
                <div className="st-actions">
                  <button type="button" className="btn ghost sm" onClick={() => setEditing(n.id)} aria-label={t('ai.kb.notes.edit', { title: n.title })}>
                    <Icon name="edit" size={14} />
                  </button>
                  <button type="button" className="btn ghost sm" onClick={() => setRemoving(n)} aria-label={t('ai.kb.notes.remove', { title: n.title })}>
                    <Icon name="trash" size={14} />
                  </button>
                </div>
              </li>
            ),
          )}
        </ul>
      ) : notes.isSuccess && editing !== 'new' ? (
        <Empty icon="note" title={t('ai.kb.notes.empty')} body={t('ai.kb.notes.emptyBody')} />
      ) : null}
      {removing ? (
        <Confirm
          title={t('ai.kb.notes.removeTitle')}
          body={removing.title}
          action={t('ai.kb.remove')}
          run={async () => {
            await api(`/kb/notes/${removing.id}`, { method: 'DELETE' })
            await qc.invalidateQueries({ queryKey: ['ai'] })
          }}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  )
}

/** A note edited in place: its title and text, saved with the debounced knowledge sync behind it. */
function NoteForm({ note, limits, onClose }: { note: KbNote | null; limits: KbNotes['limits']; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [title, setTitle] = useState(note?.title ?? '')
  const [body, setBody] = useState(note?.body ?? '')
  const save = useMutation({
    mutationFn: () => (note ? api<KbNote>(`/kb/notes/${note.id}`, { method: 'PATCH', body: { title, body } }) : api<KbNote>('/kb/notes', { body: { title, body } })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ai'] })
      void qc.invalidateQueries({ queryKey: KB_KEY })
      toast({ title: t(note ? 'ai.kb.notes.saved' : 'ai.kb.notes.added'), icon: 'note' })
      onClose()
    },
  })
  const fields = save.error ? apiFields(save.error) : {}
  const id = note ? `note-${note.id}` : 'note-new'
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate()
  }
  return (
    <form className="form ai-note-form" onSubmit={submit} noValidate aria-label={note ? t('ai.kb.notes.edit', { title: note.title }) : t('ai.kb.notes.add')} data-testid="kb-note-form">
      <TextField label={t('ai.kb.notes.noteTitle')} value={title} maxLength={limits.title} autoFocus onChange={(e) => setTitle(e.target.value)} error={fields.title} />
      <div className="field">
        <label className="field-label" htmlFor={`${id}-body`}>
          {t('ai.kb.notes.body')}
        </label>
        <textarea id={`${id}-body`} className={fields.body ? 'input invalid' : 'input'} rows={4} maxLength={limits.body} value={body} onChange={(e) => setBody(e.target.value)} />
        <small className={fields.body ? 'field-error' : 'muted'}>{fields.body ?? t('ai.kb.notes.counter', { used: body.length, max: limits.body })}</small>
      </div>
      {save.error && !Object.keys(fields).length ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
      <div className="st-actions">
        <button type="button" className="btn ghost sm" onClick={onClose}>
          {t('settings.cancel')}
        </button>
        <button type="submit" className="btn accent sm" disabled={save.isPending}>
          {t('ai.kb.notes.save')}
        </button>
      </div>
    </form>
  )
}
