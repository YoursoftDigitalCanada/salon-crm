import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Chip, Icon, Modal } from '../../components/typed'
import { api, download } from '../../lib/api'
import { useBranches } from '../calendar/data'
import { useMoney } from '../pos/money'
import { IMPORT_FIELDS, type ImportPreview, type ImportProblem, type ImportResult, INVENTORY_KEY } from './data'

/** Rows with a problem or skipped, by row number. */
function Problems({ items, total }: { items: ImportProblem[]; total: number }) {
  const { t } = useTranslation()
  if (!items.length) return null
  return (
    <div className="inv-problems">
      <div className="field-label">{t('inventory.io.problems')}</div>
      <ul aria-label={t('inventory.io.problems')}>
        {items.map((p) => (
          <li key={`${p.row}-${p.reason}`} data-testid="import-problem">
            <b>{t('inventory.io.row', { n: p.row })}</b>
            {p.name ? ` · ${p.name}` : ''} — {p.reason}
          </li>
        ))}
      </ul>
      {total > items.length ? <small className="muted">{t('inventory.io.more', { count: total - items.length })}</small> : null}
    </div>
  )
}

/**
 * Import products from a sheet (PLAN.md §2H, review log #38): choose an .xlsx or CSV, see which column holds what and
 * what will be added, skipped or left out (and why, by row), then add them. Columns are found by their headers.
 */
export function ImportModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const input = useRef<HTMLInputElement>(null)
  const branches = (useBranches().data ?? []).filter((b) => (b as { isActive?: boolean }).isActive !== false)
  const [file, setFile] = useState<File | null>(null)
  const [branchId, setBranchId] = useState('')
  const read = useMutation({
    mutationFn: (f: File) => {
      const fd = new FormData()
      fd.append('file', f)
      return api<ImportPreview>('/inventory/import/preview', { body: fd })
    },
  })
  const run = useMutation({
    mutationFn: () => {
      const fd = new FormData()
      if (branchId) fd.append('branchId', branchId)
      fd.append('file', file!)
      return api<ImportResult>('/inventory/import', { body: fd })
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: INVENTORY_KEY }),
  })
  const preview = read.data
  const result = run.data
  const again = () => {
    setFile(null)
    read.reset()
    run.reset()
    input.current?.click()
  }

  const footer = result ? (
    <>
      <span className="grow" />
      <button type="button" className="btn accent" onClick={onClose}>
        {t('inventory.done')}
      </button>
    </>
  ) : preview ? (
    <>
      <button type="button" className="btn ghost" onClick={again}>
        {t('inventory.io.another')}
      </button>
      <span className="grow" />
      <button type="button" className="btn ghost" onClick={onClose}>
        {t('settings.cancel')}
      </button>
      <button type="button" className="btn accent" disabled={run.isPending || preview.toImport === 0} onClick={() => run.mutate()}>
        {t('inventory.io.go', { count: preview.toImport })}
      </button>
    </>
  ) : (
    <>
      <button type="button" className="btn ghost" onClick={() => void download('/inventory/import/template', 'products-template.xlsx')}>
        <Icon name="download" size={16} /> {t('inventory.io.template')}
      </button>
      <span className="grow" />
      <button type="button" className="btn ghost" onClick={onClose}>
        {t('settings.cancel')}
      </button>
    </>
  )

  return (
    <Modal open onClose={onClose} title={t('inventory.io.title')} sub={t('inventory.io.sub')} icon="file" width={640} footer={footer}>
      <input
        ref={input}
        type="file"
        hidden
        accept=".csv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        data-testid="inventory-import-file"
        onChange={(e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (!f) return
          setFile(f)
          read.mutate(f)
        }}
      />
      {result ? (
        <div className="form" data-testid="import-result">
          <Alert tone="success">{t('inventory.io.added', { count: result.imported, branch: result.branch, stock: result.withStock })}</Alert>
          <p className="muted">
            {[
              result.newCategories ? t('inventory.io.newCategories', { count: result.newCategories }) : null,
              result.skipped ? t('inventory.io.skipped', { count: result.skipped }) : null,
              result.failed ? t('inventory.io.failed', { count: result.failed }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <Problems items={result.problems} total={result.skipped + result.failed} />
        </div>
      ) : preview ? (
        <div className="form">
          <p data-testid="import-summary">
            {t('inventory.io.found', { count: preview.rows, file: file?.name ?? '' })}{' '}
            <b>{t('inventory.io.toImport', { count: preview.toImport })}</b>
            {preview.skipped ? ` · ${t('inventory.io.skipped', { count: preview.skipped })}` : ''}
            {preview.failed ? ` · ${t('inventory.io.failed', { count: preview.failed })}` : ''}
          </p>
          <div className="inv-map" aria-label={t('inventory.io.columns')} role="list">
            {IMPORT_FIELDS.map((f) => (
              <div key={f} role="listitem" className="inv-map-row">
                <span>{t(`inventory.io.field.${f}`)}</span>
                {preview.columns[f] ? <Chip tone="green">{preview.columns[f]}</Chip> : <Chip tone="muted">{t('inventory.io.notFound')}</Chip>}
              </div>
            ))}
          </div>
          {preview.sample.length ? (
            <div className="table-wrap">
              <table className="table" aria-label={t('inventory.io.sample')}>
                <thead>
                  <tr>
                    <th>{t('inventory.col.name')}</th>
                    <th>{t('inventory.col.category')}</th>
                    <th className="num">{t('inventory.col.stock')}</th>
                    <th className="num">{t('inventory.col.price')}</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.map((r) => (
                    <tr key={r.row}>
                      <td>
                        {r.name}
                        {r.sku ? <small className="muted"> · {r.sku}</small> : null}
                      </td>
                      <td className="muted">{r.category ?? '—'}</td>
                      <td className="num">{r.quantity ? `${r.quantity} ${r.unit}` : '—'}</td>
                      <td className="num">{r.sellPrice ? money(r.sellPrice) : t('inventory.salonUse')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <Problems items={preview.problems} total={preview.skipped + preview.failed} />
          {branches.length > 1 && preview.toImport > 0 ? (
            <label className="field">
              <span className="field-label">{t('inventory.io.stockAt')}</span>
              <select className="input" aria-label={t('inventory.io.stockAt')} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">{t('inventory.orders.mainBranch')}</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {run.error ? <Alert tone="error">{errorText(run.error)}</Alert> : null}
        </div>
      ) : (
        <div className="form">
          <p className="muted">{t('inventory.io.how')}</p>
          <button type="button" className="btn accent" disabled={read.isPending} onClick={() => input.current?.click()}>
            <Icon name="upload" size={16} /> {read.isPending ? t('inventory.io.reading') : t('inventory.io.choose')}
          </button>
          <small className="muted">{t('inventory.io.limits')}</small>
          {read.error ? <Alert tone="error">{errorText(read.error)}</Alert> : null}
        </div>
      )}
    </Modal>
  )
}
