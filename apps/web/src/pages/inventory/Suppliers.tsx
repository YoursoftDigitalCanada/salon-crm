import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { supplierSchema, supplierUpdateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, Empty, Icon, Modal, PageHead } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { INVENTORY_KEY, type Supplier, useSuppliers } from './data'
import { InventoryTabs } from './Tabs'

/** The salon's suppliers: who to call, their tax number, and how many orders are still coming from each. */
export function SuppliersPage() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const { toast } = useNav()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const canManage = can('inventory.manage')
  const list = useSuppliers()
  const [editing, setEditing] = useState<Supplier | 'new' | null>(null)
  const [deleting, setDeleting] = useState<Supplier | null>(null)
  const rows = list.data ?? []

  return (
    <>
      <PageHead title={t('inventory.title')} sub={t('inventory.suppliers.sub')}>
        {canManage ? (
          <button type="button" className="btn accent" onClick={() => setEditing('new')}>
            <Icon name="plus" size={16} /> {t('inventory.suppliers.new')}
          </button>
        ) : null}
      </PageHead>
      <InventoryTabs current="suppliers" />
      <Card className="inv-list" aria-label={t('inventory.tabs.suppliers')}>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <div className="table-wrap">
            <table className="table inv-table">
              <thead>
                <tr>
                  <th>{t('inventory.suppliers.name')}</th>
                  <th>{t('inventory.suppliers.contact')}</th>
                  <th>{t('inventory.suppliers.taxNumber')}</th>
                  <th className="num">{t('inventory.suppliers.openOrders')}</th>
                  {canManage ? <th /> : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.id} data-testid="supplier-row" aria-label={s.name}>
                    <td>
                      <strong>{s.name}</strong>
                      {s.address ? <small className="muted">{s.address}</small> : null}
                    </td>
                    <td className="muted">{[s.phone, s.email].filter(Boolean).join(' · ') || '—'}</td>
                    <td className="muted">{s.taxNumber ?? '—'}</td>
                    <td className="num">{s.openOrders}</td>
                    {canManage ? (
                      <td className="num">
                        <button type="button" className="btn sm ghost" aria-label={t('inventory.suppliers.edit', { name: s.name })} onClick={() => setEditing(s)}>
                          <Icon name="edit" size={14} />
                        </button>
                        <button type="button" className="btn sm ghost pos-danger-text" aria-label={t('inventory.suppliers.delete', { name: s.name })} onClick={() => setDeleting(s)}>
                          <Icon name="trash" size={14} />
                        </button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="building" title={list.isSuccess ? t('inventory.suppliers.none') : t('common.loading')} body={list.isSuccess ? t('inventory.suppliers.noneBody') : undefined} />
        )}
      </Card>
      {editing ? <SupplierModal supplier={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      {deleting ? (
        <Confirm
          title={t('inventory.suppliers.deleteTitle', { name: deleting.name })}
          body={t('inventory.suppliers.deleteBody')}
          action={t('inventory.delete')}
          run={async () => {
            await api(`/inventory/suppliers/${deleting.id}`, { method: 'DELETE' })
            void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
            toast({ title: t('inventory.suppliers.deleted', { name: deleting.name }), icon: 'trash' })
          }}
          onClose={() => setDeleting(null)}
        />
      ) : null}
    </>
  )
}

/** Add a supplier or change one. */
export function SupplierModal({ supplier, onClose, onSaved }: { supplier: Supplier | null; onClose: () => void; onSaved?: (s: Supplier) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [d, setD] = useState({
    name: supplier?.name ?? '',
    phone: supplier?.phone ?? '',
    email: supplier?.email ?? '',
    taxNumber: supplier?.taxNumber ?? '',
    address: supplier?.address ?? '',
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const set = (k: keyof typeof d) => (v: string) => setD((x) => ({ ...x, [k]: v }))
  const save = useMutation({
    mutationFn: (body: unknown) => (supplier ? api<Supplier>(`/inventory/suppliers/${supplier.id}`, { method: 'PATCH', body }) : api<Supplier>('/inventory/suppliers', { body })),
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
      toast({ title: t(supplier ? 'inventory.suppliers.saved' : 'inventory.suppliers.created', { name: s.name }), icon: 'building' })
      onClose()
      onSaved?.(s)
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const body = { ...d, phone: d.phone.replace(/[\s()-]/g, '') }
    const p = (supplier ? supplierUpdateSchema : supplierSchema).safeParse(body)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = supplier ? supplier.name : t('inventory.suppliers.new')
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      sub={t('inventory.suppliers.formSub')}
      icon="building"
      width={560}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="supplier-form" className="btn accent" disabled={save.isPending}>
            {supplier ? t('settings.saveChanges') : t('inventory.suppliers.create')}
          </button>
        </>
      }
    >
      <form id="supplier-form" className="form" onSubmit={submit} noValidate aria-label={title}>
        <TextField label={t('inventory.suppliers.name')} value={d.name} maxLength={120} onChange={(e) => set('name')(e.target.value)} error={errors.name} autoFocus={!supplier} />
        <div className="field-row">
          <TextField label={t('inventory.suppliers.phone')} value={d.phone} inputMode="tel" hint={t('clients.fields.phoneHint')} onChange={(e) => set('phone')(e.target.value)} error={errors.phone} />
          <TextField label={t('inventory.suppliers.email')} value={d.email} type="email" onChange={(e) => set('email')(e.target.value)} error={errors.email} />
        </div>
        <TextField label={t('inventory.suppliers.taxNumber')} value={d.taxNumber} maxLength={30} hint={t('inventory.suppliers.taxHint')} onChange={(e) => set('taxNumber')(e.target.value)} error={errors.taxNumber} />
        <TextField label={t('inventory.suppliers.address')} value={d.address} maxLength={300} onChange={(e) => set('address')(e.target.value)} error={errors.address} />
        {failure ? <Alert tone="error">{failure}</Alert> : null}
      </form>
    </Modal>
  )
}
