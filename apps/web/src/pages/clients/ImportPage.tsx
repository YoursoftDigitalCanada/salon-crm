import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { DATE_ORDERS, IMPORT_FIELDS, IMPORT_MULTI_FIELDS, IMPORT_ON_EXISTING, IMPORT_SOURCES, type ImportField } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Empty, Icon, PageHead } from '../../components/typed'
import { api, ApiError, download } from '../../lib/api'
import { cx } from '../../lib/format'
import { Pick } from '../settings/common'
import { useNav } from './data'
import '../../styles/pages/contacts.css'
import './clients.css'

type Source = (typeof IMPORT_SOURCES)[number]
type DateOrder = (typeof DATE_ORDERS)[number]
type OnExisting = (typeof IMPORT_ON_EXISTING)[number]
interface Preview {
  format: 'csv' | 'xlsx'
  rows: number
  headers: string[]
  sample: string[][]
  columns: (ImportField | null)[]
  dateOrder: DateOrder
}
interface Totals {
  rows: number
  processed: number
  created: number
  updated: number
  duplicates: number
  failed: number
  warnings: number
  possibleDuplicates?: number
  error?: string
}
export interface ImportJob {
  id: string
  source: Source
  status: 'queued' | 'running' | 'completed' | 'failed'
  fileName: string | null
  onExisting: OnExisting
  totals: Totals
  hasReport: boolean
  createdAt: string
}
const STATUS_TONE: Record<ImportJob['status'], string | undefined> = { queued: undefined, running: 'accent', completed: 'success', failed: 'danger' }
const MULTI = IMPORT_MULTI_FIELDS as readonly string[]

/** The first few values in a column, so the person can tell what it holds. */
const samples = (p: Preview, i: number) =>
  p.sample
    .map((r) => (r[i] ?? '').trim())
    .filter(Boolean)
    .slice(0, 3)

function Progress({ job }: { job: ImportJob }) {
  const { t } = useTranslation()
  const { go } = useNav()
  const x = job.totals
  const pct = x.rows ? Math.round((x.processed / x.rows) * 100) : 0
  const done = job.status === 'completed'
  return (
    <div className="cl-import-run" aria-live="polite">
      {job.status === 'queued' || job.status === 'running' ? (
        <>
          <p>{job.status === 'queued' ? t('clients.import.queued') : t('clients.import.running', { done: x.processed, rows: x.rows })}</p>
          <div className="cl-import-bar" role="progressbar" aria-label={t('clients.import.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <span style={{ width: `${pct}%` }} />
          </div>
        </>
      ) : null}
      {job.status === 'failed' ? <Alert tone="error">{x.error ?? t('clients.import.failed')}</Alert> : null}
      {done ? (
        <>
          <Alert tone="success">{t('clients.import.done', { count: x.created })}</Alert>
          <dl className="cl-import-totals">
            {(['created', 'updated', 'duplicates', 'failed', 'warnings'] as const).map((k) => (
              <div key={k}>
                <dt>{t(`clients.import.totals.${k}`)}</dt>
                <dd>{x[k]}</dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}
      <div className="cl-import-actions">
        {done && x.possibleDuplicates ? (
          <button type="button" className="btn accent" onClick={() => go('contacts', 'duplicates')}>
            <Icon name="layers" size={16} /> {t('clients.import.reviewDupes', { count: x.possibleDuplicates })}
          </button>
        ) : null}
        {job.hasReport ? (
          <button type="button" className="btn" onClick={() => void download(`/clients/imports/${job.id}/report`, 'import-report.csv')}>
            <Icon name="download" size={16} /> {t('clients.import.report')}
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** Bring clients over from another system: upload, check what each column holds, run it as a background job. */
export default function ImportPage() {
  const { t, i18n } = useTranslation()
  const { can } = useAuth()
  const { go } = useNav()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const input = useRef<HTMLInputElement>(null)
  const [source, setSource] = useState<Source>('fresha')
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [columns, setColumns] = useState<(ImportField | null)[]>([])
  const [dateOrder, setDateOrder] = useState<DateOrder>('dmy')
  const [onExisting, setOnExisting] = useState<OnExisting>('skip')
  const [jobId, setJobId] = useState<string | null>(null)
  const when = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }), [i18n.resolvedLanguage])

  const history = useQuery({ queryKey: ['clients', 'imports'], queryFn: () => api<{ data: ImportJob[] }>('/clients/imports').then((r) => r.data) })
  const job = useQuery({
    queryKey: ['clients', 'imports', jobId],
    queryFn: () => api<ImportJob>(`/clients/imports/${jobId}`),
    enabled: Boolean(jobId),
    // Realtime refreshes it too; this keeps it moving if the socket is down.
    refetchInterval: (q) => (q.state.data && (q.state.data.status === 'completed' || q.state.data.status === 'failed') ? false : 1500),
  })

  const read = useMutation({
    mutationFn: (f: File) => {
      const fd = new FormData()
      fd.append('file', f)
      return api<Preview>('/clients/import/preview', { body: fd })
    },
    onSuccess: (p) => {
      setPreview(p)
      setColumns(p.columns)
      setDateOrder(p.dateOrder)
    },
  })
  const start = useMutation({
    mutationFn: () => {
      const fd = new FormData()
      fd.append('options', JSON.stringify({ source, columns, dateOrder, onExisting }))
      fd.append('file', file!)
      return api<ImportJob>('/clients/import', { body: fd })
    },
    onSuccess: (j) => {
      setJobId(j.id)
      qc.setQueryData(['clients', 'imports', j.id], j)
      void qc.invalidateQueries({ queryKey: ['clients', 'imports'], exact: true })
    },
  })
  const startError = start.error instanceof ApiError ? start.error : null
  const columnError = (i: number) => startError?.field(`columns.${i}`)

  const reset = () => {
    setFile(null)
    setPreview(null)
    setJobId(null)
    read.reset()
    start.reset()
  }

  if (!can('clients.edit')) return <Empty icon="lock" title={t('clients.import.noAccess')} />

  const used = new Map<string, number>()
  columns.forEach((c) => c && used.set(c, (used.get(c) ?? 0) + 1))
  const hasName = used.has('firstName') || used.has('fullName')
  const clash = [...used].some(([f, n]) => n > 1 && !MULTI.includes(f))

  return (
    <div className="page cl-import">
      <button type="button" className="btn ghost sm cl-back" onClick={() => go('contacts')}>
        <Icon name="chevLeft" size={15} /> {t('clients.profile.back')}
      </button>
      <PageHead title={t('clients.import.title')} sub={t('clients.import.sub')} />

      {jobId && job.data ? (
        <Card className="cl-import-card" d={60}>
          <CardHead title={job.data.fileName ?? t('clients.import.title')} sub={t(`clients.import.source.${job.data.source}`)} />
          <Progress job={job.data} />
          <div className="cl-import-actions">
            <button type="button" className="btn ghost" onClick={reset}>
              {t('clients.import.another')}
            </button>
            <button type="button" className="btn ghost" onClick={() => go('contacts')}>
              {t('clients.import.toClients')}
            </button>
          </div>
        </Card>
      ) : !preview ? (
        <Card className="cl-import-card" d={60}>
          <CardHead title={t('clients.import.step1')} sub={t('clients.import.step1Sub')} />
          <div className="cl-import-pick">
            <Pick label={t('clients.import.sourceLabel')} value={source} onChange={(v) => setSource(v as Source)}>
              {IMPORT_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {t(`clients.import.source.${s}`)}
                </option>
              ))}
            </Pick>
            <p className="muted">{source === 'generic' ? t('clients.import.howGeneric') : t('clients.import.how', { name: t(`clients.import.source.${source}`) })}</p>
            <input
              ref={input}
              type="file"
              hidden
              accept=".csv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              data-testid="import-file"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (!f) return
                setFile(f)
                read.mutate(f)
              }}
            />
            <button type="button" className="btn accent" disabled={read.isPending} onClick={() => input.current?.click()}>
              <Icon name="upload" size={16} /> {read.isPending ? t('clients.import.reading') : t('clients.import.choose')}
            </button>
            <small className="muted">{t('clients.import.limits')}</small>
            {read.error ? <Alert tone="error">{errorText(read.error)}</Alert> : null}
          </div>
        </Card>
      ) : (
        <Card className="cl-import-card" d={60}>
          <CardHead title={t('clients.import.step2')} sub={t('clients.import.found', { count: preview.rows, file: file?.name ?? '' })} />
          <div className="table-wrap">
            <table className="table cl-map">
              <thead>
                <tr>
                  <th>{t('clients.import.col.column')}</th>
                  <th>{t('clients.import.col.sample')}</th>
                  <th>{t('clients.import.col.field')}</th>
                </tr>
              </thead>
              <tbody>
                {preview.headers.map((h, i) => (
                  <tr key={`${h}-${i}`} className={cx(!columns[i] && 'skip')}>
                    <th scope="row">{h || t('clients.import.unnamed', { n: i + 1 })}</th>
                    <td className="muted">{samples(preview, i).join(' · ') || '—'}</td>
                    <td>
                      <select
                        className={cx('input', columnError(i) && 'invalid')}
                        aria-label={t('clients.import.fieldFor', { column: h || i + 1 })}
                        value={columns[i] ?? ''}
                        onChange={(e) => setColumns(columns.map((c, j) => (j === i ? ((e.target.value || null) as ImportField | null) : c)))}
                      >
                        <option value="">{t('clients.import.ignore')}</option>
                        {IMPORT_FIELDS.map((f) => (
                          <option key={f} value={f}>
                            {t(`clients.import.field.${f}`)}
                          </option>
                        ))}
                      </select>
                      {columnError(i) ? <small className="field-error">{columnError(i)}</small> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="cl-import-opts">
            {used.has('birthday') ? (
              <Pick label={t('clients.import.dateOrder')} value={dateOrder} onChange={(v) => setDateOrder(v as DateOrder)}>
                {DATE_ORDERS.map((d) => (
                  <option key={d} value={d}>
                    {t(`clients.import.dates.${d}`)}
                  </option>
                ))}
              </Pick>
            ) : null}
            <fieldset className="cl-radio">
              <legend className="field-label">{t('clients.import.existing')}</legend>
              {IMPORT_ON_EXISTING.map((o) => (
                <label key={o} className="cl-check">
                  <input type="radio" name="on-existing" value={o} checked={onExisting === o} onChange={() => setOnExisting(o)} /> {t(`clients.import.onExisting.${o}`)}
                </label>
              ))}
            </fieldset>
          </div>
          {!hasName ? <Alert tone="error">{t('clients.import.needName')}</Alert> : null}
          {clash ? <Alert tone="error">{t('clients.import.clash')}</Alert> : null}
          {start.error && !preview.headers.some((_, i) => columnError(i)) ? <Alert tone="error">{errorText(start.error)}</Alert> : null}
          <div className="cl-import-actions">
            <button type="button" className="btn ghost" onClick={reset}>
              {t('clients.import.otherFile')}
            </button>
            <button type="button" className="btn accent" disabled={!hasName || clash || start.isPending} onClick={() => start.mutate()}>
              <Icon name="upload" size={16} /> {t('clients.import.start', { count: preview.rows })}
            </button>
          </div>
        </Card>
      )}

      <Card className="cl-import-card" d={120}>
        <CardHead title={t('clients.import.history')} />
        {history.data?.length ? (
          <ul className="cl-import-list">
            {history.data.map((j) => (
              <li key={j.id}>
                <Icon name="file" size={16} />
                <span className="grow">
                  <strong>{j.fileName ?? t(`clients.import.source.${j.source}`)}</strong>
                  <small className="muted">
                    {when.format(new Date(j.createdAt))} · {t('clients.import.summary', { created: j.totals.created, failed: j.totals.failed })}
                  </small>
                </span>
                <Chip tone={STATUS_TONE[j.status]}>{t(`clients.import.status.${j.status}`)}</Chip>
                {j.hasReport ? (
                  <button type="button" className="btn sm ghost" onClick={() => void download(`/clients/imports/${j.id}/report`, 'import-report.csv')}>
                    {t('clients.import.report')}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : history.isPending ? null : (
          <p className="muted">{t('clients.import.noHistory')}</p>
        )}
      </Card>
    </div>
  )
}
