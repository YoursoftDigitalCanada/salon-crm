import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Icon } from '../../components/typed'
import type { PendingSale } from '../../lib/offline-db'
import { Confirm } from '../settings/common'
import { QUEUE_KEY, removeSale, setSaleStatus, syncOfflineSales } from './tillOffline'

/**
 * Above the till: that it's offline (and what it can sell), the sales waiting to reach the server with Sync now, and
 * any the server refused, each with why, to try again or discard.
 */
export function OfflineBanner({
  online,
  hasBook,
  tenantId,
  queue,
  money,
  onSynced,
}: {
  online: boolean
  hasBook: boolean
  tenantId: string
  queue: PendingSale[]
  money: (v: string) => string
  onSynced: (count: number) => void
}) {
  const { t, i18n } = useTranslation()
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [discarding, setDiscarding] = useState<PendingSale | null>(null)
  const waiting = queue.filter((s) => s.status === 'pending')
  const failed = queue.filter((s) => s.status === 'failed')
  const sync = useMutation({
    networkMode: 'always',
    mutationFn: () => syncOfflineSales(qc, tenantId),
    onSuccess: (n) => n && onSynced(n),
  })
  const retry = async (s: PendingSale) => {
    await setSaleStatus(s.offlineId, 'pending')
    await qc.invalidateQueries({ queryKey: QUEUE_KEY })
  }
  if (online && !queue.length) return null

  return (
    <div className="pos-offline" data-testid="pos-offline" role="status">
      {online ? null : (
        <p className="pos-offline-head">
          <Icon name="globe" size={16} /> <strong>{t('pos.offline.title')}</strong> <span className="muted">{t(hasBook ? 'pos.offline.body' : 'pos.offline.noBook')}</span>
        </p>
      )}
      {waiting.length ? (
        <p className="pos-offline-queue" data-testid="pos-offline-waiting">
          <Icon name="clock" size={15} /> {t('pos.offline.waiting', { count: waiting.length, amount: money(waiting.reduce((a, s) => a + Number(s.total), 0).toFixed(2)) })}
          {online ? (
            <button type="button" className="btn sm ghost" disabled={sync.isPending} onClick={() => sync.mutate()}>
              {sync.isPending ? t('pos.offline.syncing') : t('pos.offline.syncNow')}
            </button>
          ) : (
            <span className="muted">{t('pos.offline.whenBack')}</span>
          )}
        </p>
      ) : null}
      {sync.error ? <Alert tone="error">{errorText(sync.error)}</Alert> : null}
      {failed.length ? (
        <div className="pos-offline-failed">
          <Alert tone="error">{t('pos.offline.failed', { count: failed.length })}</Alert>
          <ul aria-label={t('pos.offline.failedList')}>
            {failed.map((s) => (
              <li key={s.offlineId} data-testid="pos-offline-failed">
                <span>
                  <strong>{s.label}</strong> · {money(s.total)} · <span className="muted">{when(s.at)}</span>
                  <br />
                  <small className="pos-danger-text">{s.error}</small>
                </span>
                <span className="grow" />
                <button type="button" className="btn sm ghost" onClick={() => void retry(s)}>
                  {t('pos.offline.retry')}
                </button>
                <button type="button" className="btn sm ghost pos-danger-text" onClick={() => setDiscarding(s)}>
                  {t('pos.offline.discard')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {discarding ? (
        <Confirm
          title={t('pos.offline.discardTitle', { amount: money(discarding.total) })}
          body={t('pos.offline.discardBody')}
          action={t('pos.offline.discard')}
          run={async () => {
            await removeSale(discarding.offlineId)
            await qc.invalidateQueries({ queryKey: QUEUE_KEY })
          }}
          onClose={() => setDiscarding(null)}
        />
      ) : null}
    </div>
  )
}
