import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../../auth/kit'
import { Chip, Empty, Modal } from '../../../components/typed'
import { api } from '../../../lib/api'
import { CallDrawer, CallRows, Pager } from '../../ai/Calls'
import { CALL_REASONS, type CallList, clientCallsKey, type QueuedCall } from '../../ai/data'
import { useWhen } from '../../ai/hooks'
import { Pick } from '../../settings/common'
import { useNav } from '../data'
import '../../../styles/pages/settings.css'
import '../../../styles/pages/messages.css'
import '../../ai/ai.css'

const CLIENT_PAGE = 25

/** A client's calls (PLAN.md §8 "The client profile gets a Calls tab (recordings, summaries)"), and AI calls queued for them. */
export function Calls({ clientId }: { clientId: string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const when = useWhen()
  const [open, setOpen] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const q = useQuery({
    queryKey: [...clientCallsKey(clientId), page],
    queryFn: () => api<CallList & { queued: QueuedCall[] }>(`/clients/${clientId}/calls?page=${page}&limit=${CLIENT_PAGE}`),
    placeholderData: keepPreviousData,
  })

  if (q.error) return <Alert tone="error">{errorText(q.error)}</Alert>
  if (!q.data) return <p className="field-hint" data-testid="client-calls-loading">{t('common.loading')}</p>
  const { data, queued, total } = q.data
  const pages = Math.max(1, Math.ceil(total / CLIENT_PAGE))
  return (
    <div className="cl-notes">
      {queued.length ? (
        <ul className="cl-note-list" aria-label={t('clients.calls.queued')}>
          {queued.map((c) => (
            <li key={c.id} className="cl-note" data-testid="queued-call">
              <div className="cl-note-head">
                <strong>{t(`clients.calls.reason.${c.reason}`, { defaultValue: c.reason })}</strong>
                <Chip tone="blue">{t('clients.calls.queuedChip')}</Chip>
                <small className="muted">{t('clients.calls.from', { when: when.format(new Date(c.scheduledAt)) })}</small>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {data.length ? <CallRows rows={data} onOpen={setOpen} /> : queued.length ? null : <Empty icon="phone" title={t('clients.calls.empty')} body={t('clients.calls.emptyBody')} />}
      <Pager page={page} pages={pages} onPage={setPage} />
      {open ? <CallDrawer id={open} onClose={() => setOpen(null)} /> : null}
    </div>
  )
}

/** "Call with AI": pick why, and the AI receptionist calls the client (the call itself is placed by the calling service). */
export function CallWithAi({ clientId, name, onClose, onQueued }: { clientId: string; name: string; onClose: () => void; onQueued?: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [reason, setReason] = useState<string>('FEEDBACK')
  const queue = useMutation({
    mutationFn: () => api<{ alreadyQueued: boolean }>(`/clients/${clientId}/outbound-calls`, { body: { reason } }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: clientCallsKey(clientId) })
      if (r.alreadyQueued) toast({ title: t('clients.calls.alreadyQueued', { name }), icon: 'phone' })
      else toast({ title: t('clients.calls.queuedToast', { name }), icon: 'phone', tone: 'success' })
      onQueued?.()
      onClose()
    },
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    queue.mutate()
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t('clients.calls.callWithAi')}
      sub={t('clients.calls.callWithAiSub', { name })}
      icon="phone"
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="call-with-ai" className="btn accent" disabled={queue.isPending}>
            {t('clients.calls.queue')}
          </button>
        </>
      }
    >
      <form id="call-with-ai" className="form" onSubmit={submit} noValidate aria-label={t('clients.calls.callWithAi')}>
        <Pick label={t('clients.calls.reasonLabel')} value={reason} onChange={setReason}>
          {CALL_REASONS.map((r) => (
            <option key={r} value={r}>
              {t(`clients.calls.reason.${r}`)}
            </option>
          ))}
        </Pick>
        <small className="field-hint">{t('clients.calls.hint')}</small>
        {queue.error ? <Alert tone="error">{errorText(queue.error)}</Alert> : null}
      </form>
    </Modal>
  )
}
