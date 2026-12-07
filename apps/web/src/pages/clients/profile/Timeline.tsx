import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInfiniteQuery } from '@tanstack/react-query'
import { TIMELINE_TYPES, type TimelineType } from '@salon/shared'
import { useAuth } from '../../../app/auth'
import { useErrorText } from '../../../auth/kit'
import { Empty, Icon, Select } from '../../../components/typed'
import { api } from '../../../lib/api'

interface Entry {
  id: string
  type: TimelineType
  at: string
  [k: string]: unknown
}
const ICON: Record<TimelineType, string> = {
  created: 'userPlus',
  note: 'note',
  file: 'image',
  appointment: 'calendar',
  sale: 'receipt',
  review: 'star',
  call: 'phone',
  consent: 'file',
  message: 'send',
}

/** One newest-first list of everything that happened with this client. */
export function Timeline({ clientId }: { clientId: string }) {
  const { t, i18n } = useTranslation()
  const { session } = useAuth()
  const errorText = useErrorText()
  const [type, setType] = useState<'' | TimelineType>('')
  const when = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.resolvedLanguage, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: session?.tenant?.timezone,
      }),
    [i18n.resolvedLanguage, session?.tenant?.timezone],
  )
  const money = useMemo(
    () =>
      new Intl.NumberFormat(i18n.resolvedLanguage, {
        style: 'currency',
        currency: session?.tenant?.currency ?? 'INR',
      }),
    [i18n.resolvedLanguage, session?.tenant?.currency],
  )
  const q = useInfiniteQuery({
    queryKey: ['clients', 'timeline', clientId, type],
    queryFn: ({ pageParam }) => api<{ data: Entry[]; next: string | null }>(`/clients/${clientId}/timeline?limit=30${type ? `&types=${type}` : ''}${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
  })
  const rows = q.data?.pages.flatMap((p) => p.data) ?? []

  const text = (e: Entry): string => {
    switch (e.type) {
      case 'created':
        return e.source ? t('clients.timeline.createdFrom', { source: e.source }) : t('clients.timeline.created')
      case 'note':
        return String(e.body ?? '')
      case 'file':
        return t(`clients.files.kind.${String(e.kind)}`)
      case 'appointment': {
        const s = (e.services as { service: string; staff: string }[]) ?? []
        return `${s.map((x) => t('clients.timeline.serviceWith', { service: x.service, staff: x.staff })).join(', ')} · ${t(`clients.timeline.status.${String(e.status)}`, { defaultValue: String(e.status) })}`
      }
      case 'sale':
        return `${money.format(Number(e.total ?? 0))}${e.invoiceNo ? ` · ${String(e.invoiceNo)}` : ''}`
      case 'review':
        return `${'★'.repeat(Number(e.rating ?? 0))}${e.comment ? ` · ${String(e.comment)}` : ''}`
      case 'call':
        return t('clients.timeline.call', {
          direction: String(e.direction),
          status: String(e.status),
        })
      case 'consent':
        return t('clients.timeline.consent', { form: String(e.form) })
      case 'message':
        return `${String(e.channel)} · ${String(e.event)} · ${String(e.status)}`
    }
  }

  return (
    <div className="cl-timeline">
      <div className="toolbar">
        <span className="grow" />
        <Select
          value={type}
          onChange={setType}
          label={t('clients.timeline.filter')}
          icon="filter"
          align="end"
          options={[{ value: '' as const, label: t('clients.timeline.all') }, ...TIMELINE_TYPES.map((k) => ({ value: k, label: t(`clients.timeline.type.${k}`) }))]}
        />
      </div>
      {q.isError ? (
        <Empty icon="info" title={errorText(q.error)} />
      ) : rows.length ? (
        <ol className="cl-events">
          {rows.map((e) => (
            <li key={`${e.type}-${e.id}`} className={`cl-event t-${e.type}`}>
              <span className="cl-event-ic">
                <Icon name={ICON[e.type]} size={16} />
              </span>
              <div>
                <small>
                  {t(`clients.timeline.type.${e.type}`)} · <time dateTime={e.at}>{when.format(new Date(e.at))}</time>
                </small>
                <p>{text(e)}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : q.isPending ? null : (
        <Empty icon="clock" title={t('clients.timeline.empty')} />
      )}
      {q.hasNextPage ? (
        <button type="button" className="btn sm soft cl-more" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
          {t('clients.timeline.more')}
        </button>
      ) : null}
    </div>
  )
}
