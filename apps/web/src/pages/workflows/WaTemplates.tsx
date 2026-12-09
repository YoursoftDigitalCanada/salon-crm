import { type FormEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type TEMPLATE_LOCALES, type WaTemplateStatus, waTemplateSaveSchema } from '@salon/shared'
import { Alert, apiFields, useErrorText, zodFields } from '../../auth/kit'
import { Chip, Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'

type Locale = (typeof TEMPLATE_LOCALES)[number]
interface WaRow {
  event: string
  audience: 'client' | 'team'
  marketing: boolean
  words: string[]
  body: string
  defaultBody: string
  buttons: string[]
  status: WaTemplateStatus | null
  name: string | null
  rejectedReason: string | null
}
interface WaOther {
  name: string
  category: string
  status: WaTemplateStatus
  body: string
  rejectedReason: string | null
}
interface WaList {
  connected: boolean
  language: string
  data: WaRow[]
  other: WaOther[]
  /** Phase 18E: WhatsApp goes through Twilio, whose Content templates are mapped in Settings → Channels. */
  provider?: 'twilio'
}
// Under 'settings': Meta's review (its webhook, settings.changed) refreshes the list at once.
const KEY = ['settings', 'wa-templates'] as const
const TONE: Record<WaTemplateStatus, string> = { draft: 'muted', pending: 'amber', approved: 'green', rejected: 'red', paused: 'red' }

function StatusChip({ status }: { status: WaTemplateStatus | null }) {
  const { t } = useTranslation()
  return <Chip tone={status ? TONE[status] : undefined}>{t(`messaging.wa.status.${status ?? 'none'}`)}</Chip>
}

/**
 * Automations → Templates → WhatsApp (PLAN.md review log #55): outside the 24 hours after a client last wrote, WhatsApp
 * only delivers templates Meta has approved. Each message is sent to Meta for review in each language; its status
 * follows Meta's answer. Templates made in WhatsApp Manager are listed too.
 */
export function WaTemplates({ locale }: { locale: Locale }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast, go } = useNav()
  const [editing, setEditing] = useState<string | null>(null)
  const list = useQuery({ queryKey: [...KEY, locale], queryFn: () => api<WaList>(`/whatsapp/templates?locale=${locale}`), placeholderData: keepPreviousData })
  const sync = useMutation({
    mutationFn: () => api<WaList & { changed: number }>(`/whatsapp/templates/sync?locale=${locale}`, { method: 'POST' }),
    onSuccess: (r) => {
      qc.setQueryData([...KEY, locale], r)
      toast({ title: t('messaging.wa.synced', { count: r.changed }), icon: 'check' })
    },
  })
  const v = list.data
  const rows = v?.data ?? []
  const open = rows.find((r) => r.event === editing)
  if (list.error) return <Alert tone="error">{errorText(list.error)}</Alert>
  if (v && !v.connected)
    return (
      <Alert>
        {t(v.provider === 'twilio' ? 'messaging.wa.viaTwilio' : 'messaging.wa.notConnected')}{' '}
        <button type="button" className="btn ghost sm" onClick={() => go('settings', 'channels')}>
          {t('messaging.wa.connect')}
        </button>
      </Alert>
    )
  return (
    <>
      <div className="msg-wa-head">
        <small className="muted">{t('messaging.wa.how')}</small>
        <button type="button" className="btn ghost sm" disabled={sync.isPending} onClick={() => sync.mutate()}>
          <Icon name="refresh" size={14} /> {t('messaging.wa.sync')}
        </button>
      </div>
      {sync.error ? <Alert tone="error">{errorText(sync.error)}</Alert> : null}
      {(['client', 'team'] as const).map((aud) => (
        <section key={aud} className="msg-group" aria-label={t(`messaging.templates.audience.${aud}`)}>
          <h3 className="msg-group-title">{t(`messaging.templates.audience.${aud}`)}</h3>
          <ul className="msg-templates">
            {rows
              .filter((r) => r.audience === aud)
              .map((r) => (
                <li key={r.event} data-testid={`wa-template-${r.event}`}>
                  <button type="button" className="msg-template" onClick={() => setEditing(r.event)} aria-label={t('messaging.templates.edit', { name: t(`messaging.events.${r.event}`) })}>
                    <span className="msg-template-head">
                      <strong>{t(`messaging.events.${r.event}`)}</strong>
                      <StatusChip status={r.status} />
                      {r.marketing ? <Chip tone="amber">{t('messaging.templates.marketing')}</Chip> : null}
                    </span>
                    <small className="muted">{r.body}</small>
                    {r.status === 'rejected' && r.rejectedReason ? <small className="field-error">{t('messaging.wa.why', { reason: r.rejectedReason })}</small> : null}
                  </button>
                </li>
              ))}
          </ul>
        </section>
      ))}
      {v?.other.length ? (
        <section className="msg-group" aria-label={t('messaging.wa.other')}>
          <h3 className="msg-group-title">{t('messaging.wa.other')}</h3>
          <small className="muted">{t('messaging.wa.otherSub')}</small>
          <ul className="msg-templates">
            {v.other.map((o) => (
              <li key={o.name} data-testid={`wa-other-${o.name}`}>
                <div className="msg-template">
                  <span className="msg-template-head">
                    <strong>{o.name}</strong>
                    <StatusChip status={o.status} />
                  </span>
                  <small className="muted">{o.body}</small>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {open ? <WaTemplateModal key={`${open.event}-${locale}`} row={open} locale={locale} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

/** One message's WhatsApp template: its words, the reminder buttons, then save, send to Meta, or delete. */
function WaTemplateModal({ row, locale, onClose }: { row: WaRow; locale: Locale; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [body, setBody] = useState(row.body)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [removing, setRemoving] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const name = t(`messaging.events.${row.event}`)
  const inReview = row.status === 'pending'
  // Already with Meta (approved, rejected, paused): saving sends the change to Meta for review.
  const atMeta = row.status !== null && row.status !== 'draft'
  const done = (title: string) => (r: WaList) => {
    qc.setQueryData([...KEY, locale], r)
    toast({ title, icon: 'check' })
    onClose()
  }
  const save = useMutation({
    mutationFn: (b: unknown) => api<WaList>(`/whatsapp/templates/${row.event}`, { method: 'PUT', body: b }),
    onSuccess: done(t(atMeta ? 'messaging.wa.sentForReview' : 'messaging.templates.saved', { name })),
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = useMutation({
    mutationFn: async () => {
      // The text as it stands is kept first, so what goes to Meta is what is on screen.
      if (body !== row.body) await api(`/whatsapp/templates/${row.event}`, { method: 'PUT', body: { locale, body } })
      return api<WaList>(`/whatsapp/templates/${row.event}/submit?locale=${locale}`, { method: 'POST' })
    },
    onSuccess: done(t('messaging.wa.sentForReview', { name })),
    onError: (err) => setErrors(apiFields(err)),
  })
  const onSave = (e: FormEvent) => {
    e.preventDefault()
    const p = waTemplateSaveSchema.safeParse({ locale, body })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const insert = (word: string) => {
    const el = area.current
    const token = `{{${word}}}`
    if (!el) return setBody((b) => b + token)
    const [a, b] = [el.selectionStart ?? body.length, el.selectionEnd ?? body.length]
    setBody(body.slice(0, a) + token + body.slice(b))
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(a + token.length, a + token.length)
    })
  }
  const err = save.error ?? submit.error
  const failure = err && !Object.keys(apiFields(err)).length ? errorText(err) : null
  return (
    <>
      <Modal
        open
        onClose={onClose}
        title={name}
        sub={t('messaging.templates.formSub', { channel: t('messaging.channels.whatsapp'), language: t(`messaging.templates.languages.${locale}`) })}
        icon="send"
        width={720}
        footer={
          <>
            {row.status ? (
              <button type="button" className="btn ghost" onClick={() => setRemoving(true)}>
                {t('messaging.wa.delete')}
              </button>
            ) : null}
            <span className="grow" />
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            {atMeta ? null : (
              <button type="submit" form="wa-template-form" className="btn ghost" disabled={save.isPending || submit.isPending}>
                {t('messaging.wa.saveDraft')}
              </button>
            )}
            {atMeta ? (
              <button type="submit" form="wa-template-form" className="btn accent" disabled={inReview || save.isPending}>
                {t('messaging.wa.resubmit')}
              </button>
            ) : (
              <button type="button" className="btn accent" disabled={save.isPending || submit.isPending} onClick={() => submit.mutate()}>
                {t('messaging.wa.submit')}
              </button>
            )}
          </>
        }
      >
        <form id="wa-template-form" className="form" onSubmit={onSave} noValidate aria-label={name}>
          <div className="msg-template-head">
            <StatusChip status={row.status} />
            {row.name ? <small className="muted">{row.name}</small> : null}
          </div>
          {inReview ? <Alert>{t('messaging.wa.inReview')}</Alert> : null}
          {row.status === 'rejected' && row.rejectedReason ? <Alert tone="error">{t('messaging.wa.why', { reason: row.rejectedReason })}</Alert> : null}
          {failure ? <Alert tone="error">{failure}</Alert> : null}
          <div className="field">
            <label className="field-label" htmlFor="wa-body">
              {t('messaging.templates.body')}
            </label>
            <textarea
              ref={area}
              id="wa-body"
              className={`input${errors.body ? ' invalid' : ''}`}
              rows={5}
              maxLength={1024}
              value={body}
              readOnly={inReview}
              onChange={(e) => setBody(e.target.value)}
              aria-invalid={errors.body ? true : undefined}
              aria-describedby={errors.body ? 'wa-body-msg' : 'wa-body-hint'}
            />
            {errors.body ? (
              <small id="wa-body-msg" className="field-error">
                {errors.body}
              </small>
            ) : (
              <small id="wa-body-hint" className="field-hint">
                {t('messaging.wa.rules')}
              </small>
            )}
          </div>
          {inReview ? null : (
            <div className="msg-words" role="group" aria-label={t('messaging.templates.words')}>
              <span className="field-label">{t('messaging.templates.words')}</span>
              {row.words.map((w) => (
                <button key={w} type="button" className="chip-btn" onClick={() => insert(w)} title={t(`messaging.templates.word.${w}`)}>
                  {`{{${w}}}`}
                </button>
              ))}
            </div>
          )}
          {row.buttons.length ? (
            <div className="msg-words" role="group" aria-label={t('messaging.wa.buttons')}>
              <span className="field-label">{t('messaging.wa.buttons')}</span>
              {row.buttons.map((b) => (
                <Chip key={b}>{b}</Chip>
              ))}
            </div>
          ) : null}
        </form>
      </Modal>
      {removing ? (
        <Confirm
          title={t('messaging.wa.deleteTitle', { name })}
          body={t('messaging.wa.deleteBody')}
          action={t('messaging.wa.delete')}
          run={() => api<WaList>(`/whatsapp/templates/${row.event}?locale=${locale}`, { method: 'DELETE' }).then((r) => qc.setQueryData([...KEY, locale], r)).then(onClose)}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </>
  )
}
