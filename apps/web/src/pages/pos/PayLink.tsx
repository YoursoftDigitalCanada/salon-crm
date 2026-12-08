import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PAY_LINK_CHANNELS, type PayLinkView } from '@salon/shared'
import { Alert, useErrorText } from '../../auth/kit'
import { Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import type { SaleDetail } from './data'
import { useMoney } from './money'

type Channel = (typeof PAY_LINK_CHANNELS)[number]
const ICON: Record<Channel, string> = { email: 'mail', sms: 'chat', whatsapp: 'comment' }

/**
 * "Pay balance" (PLAN.md §2I, review log #61): a sale that still owes money gets a link to the salon's own Stripe or
 * Razorpay checkout for exactly what's left. Make one to copy, or send it to the client by email, text or WhatsApp
 * (WhatsApp only while they wrote in the last 24 hours). A new link replaces the open one; paid, the sale is paid.
 */
export function PayLinkPanel({ sale, onPaid }: { sale: SaleDetail; onPaid: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const { toast } = useNav()
  const [copied, setCopied] = useState(false)
  const key = ['sales', 'pay-links', sale.id]
  const links = useQuery({
    queryKey: key,
    queryFn: () => api<{ data: PayLinkView[] }>(`/sales/${sale.id}/pay-links`),
    // While a link is open, look again now and then: the client may be paying it right now.
    refetchInterval: (q) => (q.state.data?.data.some((l) => l.status === 'open') ? 5000 : false),
  })
  const latest = links.data?.data[0]
  const paidId = latest?.status === 'paid' ? latest.id : null
  // Paid while this was open: the sale itself has changed (status, payments, invoice number).
  useEffect(() => {
    if (paidId) onPaid()
  }, [paidId]) // eslint-disable-line react-hooks/exhaustive-deps -- once per paid link, not per parent render
  const make = useMutation({
    mutationFn: (send: Channel | null) => api<PayLinkView>(`/sales/${sale.id}/pay-link`, { body: send ? { send } : {} }),
    onSuccess: (l) => {
      setCopied(false)
      void qc.invalidateQueries({ queryKey: key })
      toast({ title: l.sentTo ? t('pos.payLink.sent', { to: l.sentTo.to }) : t('pos.payLink.made'), icon: l.sentTo ? ICON[l.sentTo.channel] : 'link' })
    },
  })
  const open = latest?.status === 'open' ? latest : null

  return (
    <div className="pos-receipt" role="group" aria-label={t('pos.payLink.title')} data-testid="pay-link">
      <div className="field-label">{t('pos.payLink.title')}</div>
      <small className="field-hint">{t('pos.payLink.hint', { amount: money(sale.balance) })}</small>
      <div className="pos-receipt-actions">
        <button type="button" className="btn sm ghost" disabled={make.isPending} onClick={() => make.mutate(null)}>
          <Icon name="link" size={15} /> {t(open ? 'pos.payLink.again' : 'pos.payLink.make')}
        </button>
        {sale.client
          ? PAY_LINK_CHANNELS.map((c) => (
              <button key={c} type="button" className="btn sm ghost" disabled={make.isPending} onClick={() => make.mutate(c)}>
                <Icon name={ICON[c]} size={15} /> {t(`pos.payLink.send.${c}`)}
              </button>
            ))
          : null}
      </div>
      {make.error ? <Alert tone="error">{errorText(make.error)}</Alert> : null}
      {open ? (
        <div className="st-actions">
          <code data-testid="pay-link-url">{open.url}</code>
          <button type="button" className="btn ghost sm" onClick={() => void navigator.clipboard?.writeText(open.url).then(() => setCopied(true), () => undefined)}>
            <Icon name="copy" size={14} /> {copied ? t('pos.payLink.copied') : t('pos.payLink.copy')}
          </button>
          <small className="field-hint">{t('pos.payLink.open', { amount: money(open.amount) })}</small>
        </div>
      ) : latest?.status === 'paid' ? (
        <small className="field-hint">{t('pos.payLink.paid', { amount: money(latest.amount) })}</small>
      ) : null}
    </div>
  )
}
