import { useDeferredValue, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { LOG_STATUSES, MESSAGE_CHANNELS } from '@salon/shared'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, PageHead, SearchInput } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { AutomationTabs } from './Tabs'
import './messaging.css'

type Status = (typeof LOG_STATUSES)[number]
type Channel = (typeof MESSAGE_CHANNELS)[number]
export interface LogMessage {
  id: string
  event: string
  channel: Channel
  recipient: string
  client: { id: string; name: string } | null
  subject: string | null
  body: string
  status: Status
  error: string | null
  attempts: number
  nextAttemptAt: string | null
  sentAt: string | null
  createdAt: string
}
interface LogPage {
  data: LogMessage[]
  next: string | null
  counts: Partial<Record<Status, number>>
}
const MESSAGING_KEY = ['messaging'] as const
const TONE: Record<Status, string> = { queued: 'amber', sent: 'green', delivered: 'green', read: 'accent', failed: 'red' }

/** Every message sent to clients and the team, newest first: to whom, by what, and how it went. */
export function MessageLogPage() {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  const [status, setStatus] = useState<Status | ''>('')
  const [channel, setChannel] = useState<Channel | ''>('')
  const list = useInfiniteQuery({
    queryKey: [...MESSAGING_KEY, 'log', status, channel, q],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams()
      if (status) p.set('status', status)
      if (channel) p.set('channel', channel)
      if (q) p.set('q', q)
      if (pageParam) p.set('before', pageParam)
      const s = p.toString()
      return api<LogPage>(`/messaging/log${s ? `?${s}` : ''}`)
    },
    getNextPageParam: (last) => last.next ?? undefined,
    placeholderData: keepPreviousData,
  })
  const rows = list.data?.pages.flatMap((p) => p.data) ?? []
  const counts = list.data?.pages[0]?.counts ?? {}
  const retry = useMutation({
    mutationFn: (id: string) => api<LogMessage>(`/messaging/log/${id}/retry`, { method: 'POST' }),
    onSuccess: (m) => {
      void qc.invalidateQueries({ queryKey: MESSAGING_KEY })
      toast({ title: t(m.status === 'sent' ? 'messaging.retried' : 'messaging.retryFailed'), icon: 'send' })
    },
  })
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
  const filtered = Boolean(status || channel || q)

  return (
    <>
      <PageHead title={t('messaging.title')} sub={t('messaging.sub')} />
      <AutomationTabs current="log" />
      <Card className="msg-list" aria-label={t('messaging.tabs.log')}>
        <div className="msg-filters">
          <SearchInput value={search} onChange={setSearch} placeholder={t('messaging.search')} />
          <select className="input sm" aria-label={t('messaging.status')} value={status} onChange={(e) => setStatus(e.target.value as Status | '')}>
            <option value="">{t('messaging.allStatuses')}</option>
            {LOG_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`messaging.statuses.${s}`)}
                {counts[s] ? ` (${counts[s]})` : ''}
              </option>
            ))}
          </select>
          <select className="input sm" aria-label={t('messaging.channel')} value={channel} onChange={(e) => setChannel(e.target.value as Channel | '')}>
            <option value="">{t('messaging.allChannels')}</option>
            {MESSAGE_CHANNELS.map((c) => (
              <option key={c} value={c}>
                {t(`messaging.channels.${c}`)}
              </option>
            ))}
          </select>
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {retry.error ? <Alert tone="error">{errorText(retry.error)}</Alert> : null}
        {rows.length ? (
          <div className="table-wrap">
            <table className="table msg-table">
              <thead>
                <tr>
                  <th>{t('messaging.col.when')}</th>
                  <th>{t('messaging.col.to')}</th>
                  <th>{t('messaging.col.message')}</th>
                  <th>{t('messaging.col.status')}</th>
                  <th>
                    <span className="sr-only">{t('messaging.col.actions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((m) => (
                  <tr key={m.id} data-testid="log-row">
                    <td className="muted nowrap">{when(m.createdAt)}</td>
                    <td>
                      {m.client?.name ?? m.recipient}
                      <small className="muted">
                        {t(`messaging.channels.${m.channel}`)}
                        {m.client ? ` · ${m.recipient}` : ''}
                      </small>
                    </td>
                    <td className="msg-body">
                      <strong>{t(`messaging.events.${m.event}`, { defaultValue: m.event })}</strong>
                      <small className="muted">{m.subject ?? m.body}</small>
                    </td>
                    <td>
                      <Chip tone={TONE[m.status]} dot>
                        {t(`messaging.statuses.${m.status}`)}
                      </Chip>
                      {m.error ? <small className="msg-error">{m.error}</small> : null}
                      {m.status === 'queued' && m.nextAttemptAt ? <small className="muted">{t('messaging.nextTry', { time: when(m.nextAttemptAt), count: m.attempts })}</small> : null}
                    </td>
                    <td className="num">
                      {m.status === 'failed' ? (
                        <button type="button" className="btn sm ghost" disabled={retry.isPending} onClick={() => retry.mutate(m.id)} aria-label={t('messaging.retryTo', { to: m.recipient })}>
                          <Icon name="refresh" size={14} /> {t('messaging.retry')}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="send" title={list.isSuccess ? (filtered ? t('messaging.noneFound') : t('messaging.none')) : t('common.loading')} body={list.isSuccess && !filtered ? t('messaging.noneBody') : undefined} />
        )}
        {list.hasNextPage ? (
          <div className="msg-more">
            <button type="button" className="btn ghost" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {t('messaging.more')}
            </button>
          </div>
        ) : null}
      </Card>
    </>
  )
}
