import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, PasswordField, TextField, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal } from '../../components/typed'
import { api, download } from '../../lib/api'
import { PanelPending } from './common'
import DeletedSalons from './DeletedSalons'
import '../../styles/pages/settings-salon.css'

interface ExportRow {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  ready: boolean
  totals: { rows?: number; files?: number; bytes?: number }
  expired?: boolean
  createdAt: string
}
/** What the owner proves before an export or a deletion (review item 6), as GET /tenant/exports says. */
interface Proof {
  password: boolean
  emailCode: boolean
  totp: boolean
}
interface Exports {
  data: ExportRow[]
  purgeDays: number
  exportKeepDays: number
  proof: Proof
}
type ProofBody = { password?: string; emailCode?: string; code?: string }
interface Deleted {
  deletedAt: string
  purgeAfter: string
}
const KEY = ['settings', 'data-exports'] as const

/**
 * Settings → Your data (Phase 17; PLAN.md §L "Data export: full tenant export; account deletion"). Owners only: take
 * everything out as one .zip, or delete the salon (hidden at once, restorable for 30 days, then erased for good).
 */
export default function DataPanel() {
  const { t, i18n } = useTranslation()
  const { can, session } = useAuth()
  const qc = useQueryClient()
  const owner = can('tenant.delete')
  const q = useQuery({
    queryKey: KEY,
    queryFn: () => api<Exports>('/tenant/exports'),
    enabled: owner,
    refetchInterval: (query) => (query.state.data?.data.some((e) => e.status === 'queued' || e.status === 'running') ? 2000 : false),
  })
  const [exporting, setExporting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleted, setDeleted] = useState<Deleted | null>(null)
  if (!owner) return <Alert>{t('settings.data.ownerOnly')}</Alert>
  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  const { data: rows, purgeDays: days, exportKeepDays, proof } = q.data
  const date = (iso: string) => new Date(iso).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
  const busy = rows.some((e) => e.status === 'queued' || e.status === 'running')
  return (
    <>
      <Card className="st-card" d={120}>
        <CardHead title={t('settings.data.exportTitle')} sub={t('settings.data.exportSub')} />
        <button type="button" className="btn" disabled={busy} onClick={() => setExporting(true)}>
          <Icon name="download" size={16} /> {busy ? t('settings.data.exporting') : t('settings.data.export')}
        </button>
        {rows.length ? (
          <ul className="st-list" aria-label={t('settings.data.exportTitle')}>
            {rows.map((e) => (
              <li key={e.id} className="st-row">
                <span className="st-row-ic">
                  <Icon name="file" size={18} />
                </span>
                <div>
                  <strong>{date(e.createdAt)}</strong>
                  <small>{e.expired ? t('settings.data.expired', { days: exportKeepDays }) : e.status === 'completed' ? t('settings.data.rows', { count: e.totals.rows ?? 0 }) : t(`settings.data.status.${e.status}`)}</small>
                </div>
                {e.status === 'failed' ? <Chip tone="red">{t('settings.data.status.failed')}</Chip> : null}
                {e.ready ? (
                  <div className="st-actions">
                    <button type="button" className="btn ghost sm" onClick={() => void download(`/tenant/exports/${e.id}/download`, 'salon-data.zip')}>
                      <Icon name="download" size={14} /> {t('settings.data.download')}
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      <Card className="st-card" d={180}>
        <CardHead title={t('settings.data.deleteTitle')} sub={t('settings.data.deleteSub', { days })} />
        <button type="button" className="btn danger" onClick={() => setDeleting(true)}>
          <Icon name="trash" size={16} /> {t('settings.data.delete')}
        </button>
      </Card>

      <DeletedSalons />

      {exporting ? (
        <ExportSalon
          proof={proof}
          days={exportKeepDays}
          onClose={() => setExporting(false)}
          onStarted={() => {
            setExporting(false)
            void qc.invalidateQueries({ queryKey: KEY })
          }}
        />
      ) : null}
      {deleting && session?.tenant ? <DeleteSalon slug={session.tenant.slug} days={days} proof={proof} onClose={() => setDeleting(false)} onDeleted={(d) => (setDeleting(false), setDeleted(d))} /> : null}
      {deleted && session?.tenant ? <DeletedNotice tenantId={session.tenant.id} deleted={deleted} date={date} /> : null}
    </>
  )
}

/**
 * Review item 6: the owner proves it is them: their password, or (signing in with Google only) a code we email; and the
 * authenticator app's code when two-factor sign-in is on.
 */
function ProofFields({ proof, value, onChange, fields }: { proof: Proof; value: ProofBody; onChange: (v: ProofBody) => void; fields: Record<string, string | undefined> }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const send = useMutation({ mutationFn: () => api('/tenant/reauth-code', { method: 'POST' }) })
  return (
    <>
      {proof.password ? (
        <PasswordField label={t('settings.data.password')} value={value.password ?? ''} onChange={(e) => onChange({ ...value, password: e.target.value })} error={fields.password} autoComplete="current-password" />
      ) : null}
      {proof.emailCode ? (
        <>
          {send.error ? <Alert tone="error">{errorText(send.error)}</Alert> : null}
          {send.isSuccess ? <Alert tone="success">{t('settings.data.codeSent')}</Alert> : null}
          <button type="button" className="btn ghost sm" disabled={send.isPending} onClick={() => send.mutate()}>
            <Icon name="mail" size={14} /> {t('settings.data.sendCode')}
          </button>
          <TextField label={t('settings.data.emailCode')} value={value.emailCode ?? ''} onChange={(e) => onChange({ ...value, emailCode: e.target.value })} error={fields.emailCode} inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
        </>
      ) : null}
      {proof.totp ? (
        <TextField label={t('settings.data.totpCode')} value={value.code ?? ''} onChange={(e) => onChange({ ...value, code: e.target.value })} error={fields.code} inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
      ) : null}
    </>
  )
}

const proofBody = (v: ProofBody): ProofBody => Object.fromEntries(Object.entries(v).filter(([, x]) => x)) as ProofBody

function ExportSalon({ proof, days, onClose, onStarted }: { proof: Proof; days: number; onClose: () => void; onStarted: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [p, setP] = useState<ProofBody>({})
  const start = useMutation({ mutationFn: () => api('/tenant/export', { method: 'POST', body: proofBody(p) }), onSuccess: onStarted })
  const fields = apiFields(start.error)
  return (
    <Modal
      open
      onClose={onClose}
      title={t('settings.data.exportConfirmTitle')}
      sub={t('settings.data.exportConfirmBody', { days })}
      icon="download"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn" disabled={start.isPending} onClick={() => start.mutate()}>
            {t('settings.data.exportStart')}
          </button>
        </>
      }
    >
      {start.error && !Object.keys(fields).length ? <Alert tone="error">{errorText(start.error)}</Alert> : null}
      <ProofFields proof={proof} value={p} onChange={setP} fields={fields} />
    </Modal>
  )
}

function DeleteSalon({ slug, days, proof, onClose, onDeleted }: { slug: string; days: number; proof: Proof; onClose: () => void; onDeleted: (d: Deleted) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [confirm, setConfirm] = useState('')
  const [p, setP] = useState<ProofBody>({})
  const del = useMutation({ mutationFn: () => api<Deleted>('/tenant', { method: 'DELETE', body: { confirm, ...proofBody(p) } }), onSuccess: onDeleted })
  const fields = apiFields(del.error)
  return (
    <Modal
      open
      onClose={onClose}
      title={t('settings.data.deleteConfirmTitle')}
      sub={t('settings.data.deleteConfirmBody', { days })}
      icon="trash"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={del.isPending || confirm.trim().toLowerCase() !== slug.toLowerCase()} onClick={() => del.mutate()}>
            {t('settings.data.deleteForGood')}
          </button>
        </>
      }
    >
      {del.error && !Object.keys(fields).length ? <Alert tone="error">{errorText(del.error)}</Alert> : null}
      <TextField label={t('settings.data.typeSlug', { slug })} value={confirm} onChange={(e) => setConfirm(e.target.value)} error={fields.confirm} autoComplete="off" />
      <ProofFields proof={proof} value={p} onChange={setP} fields={fields} />
    </Modal>
  )
}

/** After deleting: the salon is closed for everyone; the owner can still take it back until the purge date. */
function DeletedNotice({ tenantId, deleted, date }: { tenantId: string; deleted: Deleted; date: (iso: string) => string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { reload } = useAuth()
  const restore = useMutation({ mutationFn: () => api(`/me/tenants/${tenantId}/restore`, { method: 'POST' }), onSuccess: () => void reload() })
  const leave = async () => {
    await reload().catch(() => null)
    window.location.assign('/')
  }
  return (
    <Modal
      open
      onClose={() => void leave()}
      title={t('settings.data.deletedTitle')}
      sub={t('settings.data.deletedBody', { date: date(deleted.purgeAfter) })}
      icon="trash"
      footer={
        <>
          <button type="button" className="btn ghost" disabled={restore.isPending} onClick={() => restore.mutate()}>
            {t('settings.data.restore')}
          </button>
          <button type="button" className="btn" onClick={() => void leave()}>
            {t('settings.data.continue')}
          </button>
        </>
      }
    >
      {restore.error ? <Alert tone="error">{errorText(restore.error)}</Alert> : null}
      {restore.isSuccess ? <Alert tone="success">{t('settings.data.restored')}</Alert> : null}
    </Modal>
  )
}
