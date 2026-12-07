import { type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { receiptSettingsSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { PanelPending } from './common'
import '../../styles/pages/settings-salon.css'

interface Receipts {
  legalName: string | null
  gstin: string | null
  gstHstNumber: string | null
  qstNumber: string | null
  invoicePrefix: string | null
  receiptHeader: string | null
  receiptFooter: string | null
}
type Form = Record<keyof Receipts, string>

const KEY = ['settings', 'receipts'] as const
const FIELDS: (keyof Receipts)[] = ['legalName', 'gstin', 'gstHstNumber', 'qstNumber', 'invoicePrefix', 'receiptHeader', 'receiptFooter']
const formOf = (r: Receipts): Form => Object.fromEntries(FIELDS.map((k) => [k, r[k] ?? ''])) as Form

/**
 * Settings → Receipts (PLAN.md §2 Settings "tax, receipt layout"): what every receipt and invoice carries. Canada: the
 * GST/HST number and, in Quebec, the QST number; India: the GSTIN (with it, receipts print as a tax invoice).
 */
export default function ReceiptsPanel() {
  const { t } = useTranslation()
  const { can, session } = useAuth()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const canEdit = can('settings.manage')
  const india = session?.tenant?.country === 'IN'
  const q = useQuery({ queryKey: KEY, queryFn: () => api<Receipts>('/receipt-settings') })
  const base = useMemo(() => (q.data ? formOf(q.data) : null), [q.data])
  const [edits, setEdits] = useState<Form | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const save = useMutation({ mutationFn: (body: unknown) => api<Receipts>('/receipt-settings', { method: 'PATCH', body }), onSuccess: (r) => qc.setQueryData(KEY, r) })
  if (!base) return <PanelPending error={q.error} retry={() => void q.refetch()} />

  const v = edits ?? base
  const dirty = JSON.stringify(v) !== JSON.stringify(base)
  const set = (k: keyof Form, value: string) => {
    setSaved(false)
    setEdits({ ...v, [k]: value })
  }
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    // Only this country's tax numbers are on the form: the others are left as they are.
    const shown = FIELDS.filter((k) => (india ? k !== 'gstHstNumber' && k !== 'qstNumber' : k !== 'gstin'))
    const p = receiptSettingsSchema.safeParse(Object.fromEntries(shown.map((k) => [k, v[k]])))
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setEdits(null)
      setSaved(true)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const field = (k: keyof Form, extra: { placeholder?: string; maxLength?: number } = {}) => (
    <TextField label={t(`settings.receipts.${k}`)} hint={t(`settings.receipts.${k}Hint`)} name={k} value={v[k]} onChange={(e) => set(k, e.target.value)} error={errors[k]} {...extra} />
  )
  const area = (k: 'receiptHeader' | 'receiptFooter', placeholder: string) => (
    <div className="field">
      <label className="field-label" htmlFor={`rc-${k}`}>
        {t(`settings.receipts.${k}`)}
      </label>
      <textarea id={`rc-${k}`} className={errors[k] ? 'input invalid' : 'input'} rows={3} maxLength={300} value={v[k]} onChange={(e) => set(k, e.target.value)} placeholder={placeholder} />
      {errors[k] ? <small className="field-error">{errors[k]}</small> : <small className="field-hint">{t(`settings.receipts.${k}Hint`)}</small>}
    </div>
  )

  return (
    <form onSubmit={onSubmit} noValidate aria-label={t('settings.receipts.title')} className="st-stack">
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {saved && !dirty ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
      <fieldset disabled={!canEdit || save.isPending} className="st-fieldset">
        <Card className="st-card" d={120}>
          <CardHead title={t('settings.receipts.title')} sub={t(india ? 'settings.receipts.subIndia' : 'settings.receipts.sub')} />
          <div className="form st-fields">
            {field('legalName', { maxLength: 200 })}
            {india ? (
              field('gstin', { placeholder: '27ABCDE1234F1Z5', maxLength: 20 })
            ) : (
              <div className="field-row">
                {field('gstHstNumber', { placeholder: '123456789 RT0001', maxLength: 20 })}
                {field('qstNumber', { placeholder: '1234567890 TQ0001', maxLength: 20 })}
              </div>
            )}
            <div className="field-row">
              {field('invoicePrefix', { placeholder: 'INV-', maxLength: 10 })}
              <span />
            </div>
            {area('receiptHeader', t('settings.receipts.receiptHeaderExample'))}
            {area('receiptFooter', t('settings.receipts.receiptFooterExample'))}
          </div>
        </Card>
      </fieldset>
      {canEdit ? (
        <div className="st-actions">
          <button type="button" className="btn ghost" disabled={!dirty || save.isPending} onClick={() => (setEdits(null), setErrors({}))}>
            {t('settings.reset')}
          </button>
          <button type="submit" className="btn accent" disabled={!dirty || save.isPending}>
            <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
          </button>
        </div>
      ) : null}
    </form>
  )
}
