import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation } from '@tanstack/react-query'
import { type ReceiptChannel, saleSendSchema } from '@salon/shared'
import { useNav } from '../clients/data'
import { Alert, apiFields, useErrorText } from '../../auth/kit'
import { Icon } from '../../components/typed'
import { api, download, printPdf } from '../../lib/api'
import type { Sale } from './data'

const ICON: Record<ReceiptChannel, string> = { email: 'mail', sms: 'chat', whatsapp: 'comment' }

/**
 * The receipt of a sale (PLAN.md §2G "Receipts: print (80 mm thermal), PDF, email, WhatsApp"): print it on the till's
 * printer, save the PDF, or send it to the client. WhatsApp opens on this device with the message written.
 */
export function ReceiptActions({ sale }: { sale: Sale }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const [channel, setChannel] = useState<ReceiptChannel | null>(null)
  const [to, setTo] = useState('')
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const pdf = `/sales/${sale.id}/receipt.pdf`
  const file = async (how: 'print' | 'save') => {
    setFileError(null)
    try {
      if (how === 'print') await printPdf(pdf)
      else await download(pdf, `${sale.invoiceNo ?? 'bill'}.pdf`)
    } catch (err) {
      setFileError(errorText(err))
    }
  }
  const send = useMutation({
    mutationFn: (body: unknown) => api<{ channel: ReceiptChannel; to: string; whatsapp?: string }>(`/sales/${sale.id}/send`, { body }),
    onSuccess: (r) => {
      if (r.whatsapp) window.open(r.whatsapp, '_blank', 'noopener')
      toast({ title: t(r.whatsapp ? 'pos.receipt.whatsappOpened' : 'pos.receipt.sent', { to: r.to }), icon: ICON[r.channel] })
      setChannel(null)
    },
    onError: (err) => setFieldError(apiFields(err).to ?? null),
  })
  const pick = (c: ReceiptChannel) => {
    send.reset()
    setFieldError(null)
    setChannel(channel === c ? null : c)
    setTo(c === 'email' ? '' : (sale.client?.phone ?? ''))
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!channel) return
    const p = saleSendSchema.safeParse({ channel, to })
    if (!p.success) return setFieldError(p.error.issues[0]!.message)
    setFieldError(null)
    send.mutate(p.data)
  }
  const failure = send.error && !apiFields(send.error).to ? errorText(send.error) : null

  return (
    <div className="pos-receipt" role="group" aria-label={t('pos.receipt.title')}>
      <div className="pos-receipt-actions">
        <button type="button" className="btn sm ghost" onClick={() => void file('print')}>
          <Icon name="receipt" size={15} /> {t('pos.receipt.print')}
        </button>
        <button type="button" className="btn sm ghost" onClick={() => void file('save')}>
          <Icon name="download" size={15} /> {t('pos.receipt.pdf')}
        </button>
        {(['email', 'sms', 'whatsapp'] as const).map((c) => (
          <button key={c} type="button" className={channel === c ? 'btn sm accent' : 'btn sm ghost'} aria-pressed={channel === c} onClick={() => pick(c)}>
            <Icon name={ICON[c]} size={15} /> {t(`pos.receipt.channel.${c}`)}
          </button>
        ))}
      </div>
      {fileError ? <Alert tone="error">{fileError}</Alert> : null}
      {channel ? (
        <form className="pos-receipt-send" onSubmit={submit} noValidate aria-label={t(`pos.receipt.sendBy.${channel}`)}>
          <div className="field">
            <label className="field-label" htmlFor="receipt-to">
              {t(`pos.receipt.to.${channel}`)}
            </label>
            <div className="st-inline">
              <input
                id="receipt-to"
                className={fieldError ? 'input invalid' : 'input'}
                type={channel === 'email' ? 'email' : 'tel'}
                inputMode={channel === 'email' ? 'email' : 'tel'}
                autoComplete="off"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                placeholder={channel === 'email' ? 'name@example.com' : '+14165550100'}
                aria-invalid={fieldError ? true : undefined}
                aria-describedby="receipt-to-msg"
                autoFocus
              />
              <button type="submit" className="btn accent" disabled={send.isPending}>
                {t(channel === 'whatsapp' ? 'pos.receipt.openWhatsapp' : 'pos.receipt.send')}
              </button>
            </div>
            <small id="receipt-to-msg" className={fieldError ? 'field-error' : 'field-hint'}>
              {fieldError ?? (sale.client ? t(`pos.receipt.toClient.${channel}`, { name: sale.client.name ?? '' }) : t('pos.receipt.toNoClient'))}
            </small>
          </div>
          {failure ? <Alert tone="error">{failure}</Alert> : null}
        </form>
      ) : null}
    </div>
  )
}
