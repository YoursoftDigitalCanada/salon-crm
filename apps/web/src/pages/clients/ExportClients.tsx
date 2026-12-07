import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery } from '@tanstack/react-query'
import { CLIENT_EXPORT_FORMATS, type ClientFilter } from '@salon/shared'
import { Alert, useErrorText } from '../../auth/kit'
import { Icon, Modal } from '../../components/typed'
import { api, download } from '../../lib/api'

type Format = (typeof CLIENT_EXPORT_FORMATS)[number]
interface ExportJob {
  id: string
  format: Format
  status: 'queued' | 'running' | 'completed' | 'failed'
  totals: { rows?: number; error?: string }
  ready: boolean
}
type Scope = 'selected' | 'matching' | 'all'

/**
 * Export clients as Excel, CSV or JSON. Runs as a job (a big list takes a moment); the file is fetched with the
 * person's token, since every download is audited.
 */
export function ExportClients({ filter, segmentId, ids, matching, onClose }: { filter: ClientFilter; segmentId?: string; ids: string[] | null; matching: number; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const filtered = Boolean(segmentId) || Object.keys(filter).length > 0
  const [scope, setScope] = useState<Scope>(ids?.length ? 'selected' : filtered ? 'matching' : 'all')
  const [format, setFormat] = useState<Format>('xlsx')
  const [jobId, setJobId] = useState<string | null>(null)

  const start = useMutation({
    mutationFn: () =>
      api<ExportJob>('/clients/export', {
        body: { format, ...(scope === 'selected' ? { ids } : scope === 'matching' ? { ...(Object.keys(filter).length ? { filter } : {}), ...(segmentId ? { segmentId } : {}) } : {}) },
      }),
    onSuccess: (j) => setJobId(j.id),
  })
  const job = useQuery({
    queryKey: ['clients', 'exports', jobId],
    queryFn: () => api<ExportJob>(`/clients/exports/${jobId}`),
    enabled: Boolean(jobId),
    refetchInterval: (q) => (q.state.data && (q.state.data.status === 'completed' || q.state.data.status === 'failed') ? false : 1000),
  })
  const save = useMutation({ mutationFn: () => download(`/clients/exports/${jobId}/download`, `clients.${format}`) })
  const j = job.data
  const scopes: { id: Scope; label: string }[] = [
    ...(ids?.length ? [{ id: 'selected' as const, label: t('clients.export.selected', { count: ids.length }) }] : []),
    ...(filtered ? [{ id: 'matching' as const, label: t('clients.export.matching', { count: matching }) }] : []),
    { id: 'all', label: t('clients.export.all') },
  ]

  return (
    <Modal
      open
      onClose={onClose}
      title={t('clients.export.title')}
      icon="download"
      width={520}
      footer={
        j?.ready ? (
          <button type="button" className="btn accent" disabled={save.isPending} onClick={() => save.mutate()}>
            <Icon name="download" size={16} /> {t('clients.export.download')}
          </button>
        ) : (
          <>
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            <button type="button" className="btn accent" disabled={start.isPending || Boolean(jobId)} onClick={() => start.mutate()}>
              {t('clients.export.start')}
            </button>
          </>
        )
      }
    >
      <div className="cl-form">
        {!jobId ? (
          <>
            <fieldset className="cl-radio">
              <legend className="field-label">{t('clients.export.who')}</legend>
              {scopes.map((s) => (
                <label key={s.id} className="cl-check">
                  <input type="radio" name="export-scope" checked={scope === s.id} onChange={() => setScope(s.id)} /> {s.label}
                </label>
              ))}
            </fieldset>
            <fieldset className="cl-radio">
              <legend className="field-label">{t('clients.export.format')}</legend>
              {CLIENT_EXPORT_FORMATS.map((f) => (
                <label key={f} className="cl-check">
                  <input type="radio" name="export-format" checked={format === f} onChange={() => setFormat(f)} /> {t(`clients.export.formats.${f}`)}
                </label>
              ))}
            </fieldset>
            <small className="muted">{t('clients.export.note')}</small>
          </>
        ) : j?.status === 'failed' ? (
          <Alert tone="error">{j.totals.error ?? t('clients.export.failed')}</Alert>
        ) : j?.ready ? (
          <Alert tone="success">{t('clients.export.ready', { count: j.totals.rows ?? 0 })}</Alert>
        ) : (
          <p aria-live="polite">{t('clients.export.working')}</p>
        )}
        {start.error ? <Alert tone="error">{errorText(start.error)}</Alert> : null}
        {save.error ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
      </div>
    </Modal>
  )
}
