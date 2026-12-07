import { type PointerEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../../auth/kit'
import { Empty, Icon, Modal } from '../../../components/typed'
import { api, ApiError } from '../../../lib/api'
import { Pick } from '../../settings/common'

interface Form {
  id: string
  name: string
  bodyHtml: string
  isActive: boolean
}
interface Signature {
  id: string
  form: { id: string; name: string; bodyHtml: string; removed: boolean }
  signedAt: string
  signatureUrl: string
}

/**
 * The client signs with a finger or mouse in the box. The form's HTML comes from the API already escaped
 * (consentTextToHtml: paragraphs and line breaks only), so it is shown as is.
 */
function SignPad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const { t } = useTranslation()
  const canvas = useRef<HTMLCanvasElement>(null)
  const drawing = useRef(false)
  const strokes = useRef(0)
  const point = (e: PointerEvent<HTMLCanvasElement>) => {
    const c = canvas.current!
    const r = c.getBoundingClientRect()
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height] as const
  }
  const start = (e: PointerEvent<HTMLCanvasElement>) => {
    const ctx = canvas.current!.getContext('2d')!
    canvas.current!.setPointerCapture(e.pointerId)
    drawing.current = true
    const [x, y] = point(e)
    ctx.lineWidth = 3
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#1b1b2f'
    ctx.beginPath()
    ctx.moveTo(x, y)
  }
  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return
    const ctx = canvas.current!.getContext('2d')!
    const [x, y] = point(e)
    ctx.lineTo(x, y)
    ctx.stroke()
    strokes.current += 1
  }
  const end = () => {
    if (!drawing.current) return
    drawing.current = false
    // A dot or a tiny mark isn't a signature.
    onChange(strokes.current > 5 ? canvas.current!.toDataURL('image/png') : null)
  }
  const clear = () => {
    const c = canvas.current!
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height)
    strokes.current = 0
    onChange(null)
  }
  return (
    <div className="cl-pad">
      <canvas ref={canvas} width={600} height={200} aria-label={t('clients.consent.padLabel')} role="img" onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerLeave={end} data-testid="signature-pad" />
      <button type="button" className="btn sm ghost" onClick={clear}>
        {t('clients.consent.clear')}
      </button>
    </div>
  )
}

function SignForm({ clientId, onClose, onSigned }: { clientId: string; onClose: () => void; onSigned: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const forms = useQuery({
    queryKey: ['consent-forms', 'active'],
    queryFn: () => api<{ data: Form[] }>('/consent-forms?active=true').then((r) => r.data),
  })
  const [formId, setFormId] = useState('')
  const [signature, setSignature] = useState<string | null>(null)
  const form = forms.data?.find((f) => f.id === (formId || forms.data?.[0]?.id))
  const sign = useMutation({
    mutationFn: () => api(`/clients/${clientId}/consents`, { body: { formId: form!.id, signature } }),
    onSuccess: onSigned,
  })
  const fieldError = sign.error instanceof ApiError ? (sign.error.field('signature') ?? sign.error.field('formId')) : undefined
  return (
    <Modal
      open
      onClose={onClose}
      title={t('clients.consent.signTitle')}
      icon="edit"
      width={680}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={!form || !signature || sign.isPending} onClick={() => sign.mutate()}>
            {t('clients.consent.save')}
          </button>
        </>
      }
    >
      {forms.data && !forms.data.length ? (
        <Empty icon="file" title={t('clients.consent.noForms')} body={t('clients.consent.noFormsBody')} />
      ) : form ? (
        <div className="cl-sign">
          {forms.data!.length > 1 ? (
            <Pick label={t('clients.consent.form')} value={form.id} onChange={setFormId}>
              {forms.data!.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </Pick>
          ) : (
            <h3>{form.name}</h3>
          )}
          <div className="cl-form-text" dangerouslySetInnerHTML={{ __html: form.bodyHtml }} />
          <SignPad key={form.id} onChange={setSignature} />
          {sign.error ? <Alert tone="error">{fieldError ?? errorText(sign.error)}</Alert> : null}
        </div>
      ) : null}
    </Modal>
  )
}

/** Signed consent forms, each with the text the client agreed to and their signature. */
export function Consent({ clientId, canEdit }: { clientId: string; canEdit: boolean }) {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const key = ['clients', 'consents', clientId]
  const list = useQuery({
    queryKey: key,
    queryFn: () => api<{ data: Signature[] }>(`/clients/${clientId}/consents`).then((r) => r.data),
  })
  const [signing, setSigning] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const when = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }), [i18n.resolvedLanguage])
  return (
    <div className="cl-consent">
      {canEdit ? (
        <button type="button" className="btn accent" onClick={() => setSigning(true)}>
          <Icon name="edit" size={16} /> {t('clients.consent.sign')}
        </button>
      ) : null}
      {list.data?.length ? (
        <ul className="cl-sig-list">
          {list.data.map((s) => (
            <li key={s.id} className="cl-sig">
              <button type="button" className="cl-sig-head" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
                <Icon name="file" size={16} />
                <strong>{s.form.name}</strong>
                <small className="muted">{t('clients.consent.signedAt', { when: when.format(new Date(s.signedAt)) })}</small>
                <Icon name={open === s.id ? 'chevUp' : 'chevDown'} size={15} />
              </button>
              {open === s.id ? (
                <div className="cl-sig-body">
                  <div className="cl-form-text" dangerouslySetInnerHTML={{ __html: s.form.bodyHtml }} />
                  <img src={s.signatureUrl} alt={t('clients.consent.signatureOf', { form: s.form.name })} className="cl-sig-img" />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : list.isPending ? null : (
        <Empty icon="file" title={t('clients.consent.empty')} />
      )}
      {signing ? (
        <SignForm
          clientId={clientId}
          onClose={() => setSigning(false)}
          onSigned={() => {
            setSigning(false)
            void qc.invalidateQueries({ queryKey: key })
            void qc.invalidateQueries({ queryKey: ['clients', 'timeline', clientId] })
          }}
        />
      ) : null}
    </div>
  )
}
