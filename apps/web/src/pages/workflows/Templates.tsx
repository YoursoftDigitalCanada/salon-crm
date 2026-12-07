import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { TEMPLATE_CHANNEL_LIST, TEMPLATE_LOCALES, templateSaveSchema } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, Chip, Icon, Modal, PageHead } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { AutomationTabs } from './Tabs'
import { WaTemplates } from './WaTemplates'
import './messaging.css'

type Channel = (typeof TEMPLATE_CHANNEL_LIST)[number]
/** WhatsApp's are Meta's templates, reviewed by Meta: their own list (WaTemplates). */
const CHANNELS = [...TEMPLATE_CHANNEL_LIST, 'whatsapp'] as const
type Locale = (typeof TEMPLATE_LOCALES)[number]
interface Template {
  event: string
  audience: 'client' | 'team'
  marketing: boolean
  words: string[]
  subject: string
  body: string
  custom: boolean
  defaultSubject: string
  defaultBody: string
}
const KEY = ['settings', 'templates'] as const

/** The text each event goes out with, for one channel and language: the default, or the salon's own. */
export function TemplatesPage() {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const [channel, setChannel] = useState<Channel | 'whatsapp'>('sms')
  const [locale, setLocale] = useState<Locale>(() => ((TEMPLATE_LOCALES as readonly string[]).includes(i18n.resolvedLanguage ?? '') ? (i18n.resolvedLanguage as Locale) : 'en'))
  const [editing, setEditing] = useState<string | null>(null)
  const list = useQuery({
    queryKey: [...KEY, channel, locale],
    queryFn: () => api<{ data: Template[] }>(`/messaging/templates?channel=${channel}&locale=${locale}`).then((r) => r.data),
    placeholderData: keepPreviousData,
    enabled: channel !== 'whatsapp',
  })
  const rows = list.data ?? []
  const open = rows.find((r) => r.event === editing)
  const group = (audience: Template['audience']) => rows.filter((r) => r.audience === audience)

  return (
    <>
      <PageHead title={t('messaging.title')} sub={t('messaging.templates.sub')} />
      <AutomationTabs current="templates" />
      <Card className="msg-list" aria-label={t('messaging.tabs.templates')}>
        <div className="msg-filters">
          <span className="grow" />
          <select className="input sm" aria-label={t('messaging.channel')} value={channel} onChange={(e) => setChannel(e.target.value as Channel | 'whatsapp')}>
            {CHANNELS.map((c) => (
              <option key={c} value={c}>
                {t(`messaging.channels.${c}`)}
              </option>
            ))}
          </select>
          <select className="input sm" aria-label={t('messaging.templates.language')} value={locale} onChange={(e) => setLocale(e.target.value as Locale)}>
            {TEMPLATE_LOCALES.map((l) => (
              <option key={l} value={l}>
                {t(`messaging.templates.languages.${l}`)}
              </option>
            ))}
          </select>
        </div>
        {channel === 'whatsapp' ? <WaTemplates locale={locale} /> : null}
        {channel !== 'whatsapp' && list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {(channel === 'whatsapp' ? [] : (['client', 'team'] as const)).map((aud) => (
          <section key={aud} className="msg-group" aria-label={t(`messaging.templates.audience.${aud}`)}>
            <h3 className="msg-group-title">{t(`messaging.templates.audience.${aud}`)}</h3>
            <ul className="msg-templates">
              {group(aud).map((r) => (
                <li key={r.event} data-testid={`template-${r.event}`}>
                  <button type="button" className="msg-template" onClick={() => setEditing(r.event)} aria-label={t('messaging.templates.edit', { name: t(`messaging.events.${r.event}`) })}>
                    <span className="msg-template-head">
                      <strong>{t(`messaging.events.${r.event}`)}</strong>
                      {r.custom ? <Chip tone="accent">{t('messaging.templates.custom')}</Chip> : <Chip>{t('messaging.templates.default')}</Chip>}
                      {r.marketing ? <Chip tone="amber">{t('messaging.templates.marketing')}</Chip> : null}
                    </span>
                    <small className="muted">{channel === 'email' ? r.subject : r.body}</small>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </Card>
      {open && channel !== 'whatsapp' ? <TemplateModal key={`${open.event}-${channel}-${locale}`} template={open} channel={channel} locale={locale} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

/** Write a message: the words it can use (click to put one in), a live preview, save, or go back to the default. */
function TemplateModal({ template, channel, locale, onClose }: { template: Template; channel: Channel; locale: Locale; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [subject, setSubject] = useState(template.subject)
  const [body, setBody] = useState(template.body)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [resetting, setResetting] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const email = channel === 'email'
  const name = t(`messaging.events.${template.event}`)
  const payload = { channel, locale, subject: email ? subject : null, body }

  // The preview follows the text, a moment after typing stops.
  const [draft, setDraft] = useState(payload)
  useEffect(() => {
    const id = setTimeout(() => setDraft({ channel, locale, subject: email ? subject : null, body }), 300)
    return () => clearTimeout(id)
  }, [channel, locale, email, subject, body])
  const preview = useQuery({
    queryKey: ['messaging', 'preview', template.event, draft],
    queryFn: () => api<{ subject: string | null; body: string }>(`/messaging/templates/${template.event}/preview`, { body: draft }),
    enabled: draft.body.trim() !== '',
    retry: false,
  })

  const save = useMutation({
    mutationFn: (b: unknown) => api(`/messaging/templates/${template.event}`, { method: 'PUT', body: b }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t('messaging.templates.saved', { name }), icon: 'check' })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = templateSaveSchema.safeParse(payload)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const insert = (word: string) => {
    const el = area.current
    const token = `{{${word}}}`
    if (!el) return setBody((b) => b + token)
    const [a, b] = [el.selectionStart ?? body.length, el.selectionEnd ?? body.length]
    const next = body.slice(0, a) + token + body.slice(b)
    setBody(next)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(a + token.length, a + token.length)
    })
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const previewProblem = preview.error ? Object.values(apiFields(preview.error))[0] ?? errorText(preview.error) : null

  return (
    <>
      <Modal
        open
        onClose={onClose}
        title={name}
        sub={t('messaging.templates.formSub', { channel: t(`messaging.channels.${channel}`), language: t(`messaging.templates.languages.${locale}`) })}
        icon="send"
        width={720}
        footer={
          <>
            {template.custom ? (
              <button type="button" className="btn ghost" onClick={() => setResetting(true)}>
                {t('messaging.templates.reset')}
              </button>
            ) : null}
            <span className="grow" />
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            <button type="submit" form="template-form" className="btn accent" disabled={save.isPending}>
              {t('settings.saveChanges')}
            </button>
          </>
        }
      >
        <form id="template-form" className="form" onSubmit={submit} noValidate aria-label={name}>
          {failure ? <Alert tone="error">{failure}</Alert> : null}
          {email ? <TextField label={t('messaging.templates.subject')} value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} error={errors.subject} /> : null}
          <div className="field">
            <label className="field-label" htmlFor="tpl-body">
              {t('messaging.templates.body')}
            </label>
            <textarea ref={area} id="tpl-body" className={`input${errors.body ? ' invalid' : ''}`} rows={5} maxLength={1600} value={body} onChange={(e) => setBody(e.target.value)} aria-invalid={errors.body ? true : undefined} aria-describedby={errors.body ? 'tpl-body-msg' : undefined} />
            {errors.body ? (
              <small id="tpl-body-msg" className="field-error">
                {errors.body}
              </small>
            ) : (
              <small className="field-hint">{t('messaging.templates.length', { count: body.length })}</small>
            )}
          </div>
          <div className="msg-words" role="group" aria-label={t('messaging.templates.words')}>
            <span className="field-label">{t('messaging.templates.words')}</span>
            {template.words.map((w) => (
              <button key={w} type="button" className="chip-btn" onClick={() => insert(w)} title={t(`messaging.templates.word.${w}`)}>
                {`{{${w}}}`}
              </button>
            ))}
          </div>
          <div className="msg-preview" aria-label={t('messaging.templates.preview')} role="region" aria-live="polite">
            <span className="field-label">
              <Icon name="eye" size={14} /> {t('messaging.templates.preview')}
            </span>
            {previewProblem ? (
              <small className="field-error">{previewProblem}</small>
            ) : (
              <div data-testid="template-preview">
                {email && preview.data?.subject ? <strong>{preview.data.subject}</strong> : null}
                <p>{preview.data?.body ?? ''}</p>
              </div>
            )}
          </div>
        </form>
      </Modal>
      {resetting ? (
        <Confirm
          title={t('messaging.templates.resetTitle', { name })}
          body={t('messaging.templates.resetBody')}
          action={t('messaging.templates.reset')}
          run={() => api(`/messaging/templates/${template.event}?channel=${channel}&locale=${locale}`, { method: 'DELETE' }).then(onClose)}
          onClose={() => setResetting(false)}
        />
      ) : null}
    </>
  )
}
