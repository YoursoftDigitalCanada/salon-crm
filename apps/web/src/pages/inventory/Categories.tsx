import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { categorySchema } from '@salon/shared'
import { Alert, apiFields, useErrorText, zodFields } from '../../auth/kit'
import { Empty, Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { type Category, CATEGORIES_KEY, INVENTORY_KEY } from './data'

/** The salon's product categories: add, rename, delete (its products stay, without one). */
export function CategoriesModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: CATEGORIES_KEY, queryFn: () => api<{ data: Category[] }>('/inventory/categories').then((r) => r.data) })
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null)
  const refresh = () => void qc.invalidateQueries({ queryKey: INVENTORY_KEY })
  const add = useMutation({
    mutationFn: (body: { name: string }) => api<Category>('/inventory/categories', { body }),
    onSuccess: () => (setName(''), refresh()),
    onError: (err) => setError(apiFields(err).name ?? errorText(err)),
  })
  const rename = useMutation({
    mutationFn: (c: { id: string; name: string }) => api<Category>(`/inventory/categories/${c.id}`, { method: 'PATCH', body: { name: c.name } }),
    onSuccess: () => (setEditing(null), refresh()),
    onError: (err) => setError(apiFields(err).name ?? errorText(err)),
  })
  const remove = useMutation({ mutationFn: (id: string) => api(`/inventory/categories/${id}`, { method: 'DELETE' }), onSuccess: refresh, onError: (err) => setError(errorText(err)) })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = categorySchema.safeParse({ name })
    if (!p.success) return setError(zodFields(p.error.issues).name ?? null)
    setError(null)
    add.mutate(p.data)
  }

  return (
    <Modal open onClose={onClose} title={t('inventory.categories.title')} sub={t('inventory.categories.sub')} icon="tag" width={520} footer={<button type="button" className="btn ghost" onClick={onClose}>{t('inventory.done')}</button>}>
      <form className="inv-cat-add" onSubmit={submit} noValidate>
        <input className="input" aria-label={t('inventory.categories.name')} placeholder={t('inventory.categories.placeholder')} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="btn accent" disabled={add.isPending}>
          <Icon name="plus" size={15} /> {t('inventory.categories.add')}
        </button>
      </form>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {list.data?.length ? (
        <ul className="inv-cats" aria-label={t('inventory.categories.title')}>
          {list.data.map((c) => (
            <li key={c.id} aria-label={c.name}>
              {editing?.id === c.id ? (
                <form
                  className="inv-cat-add grow"
                  onSubmit={(e) => {
                    e.preventDefault()
                    const p = categorySchema.safeParse({ name: editing.name })
                    if (!p.success) return setError(zodFields(p.error.issues).name ?? null)
                    rename.mutate({ id: c.id, name: p.data.name })
                  }}
                >
                  <input className="input sm" aria-label={t('inventory.categories.rename', { name: c.name })} value={editing.name} maxLength={60} onChange={(e) => setEditing({ id: c.id, name: e.target.value })} autoFocus />
                  <button type="submit" className="btn sm accent">
                    {t('inventory.categories.save')}
                  </button>
                </form>
              ) : (
                <>
                  <span className="grow">
                    <strong>{c.name}</strong> <span className="muted">{t('inventory.categories.products', { count: c.products })}</span>
                  </span>
                  <button type="button" className="btn sm ghost" aria-label={t('inventory.categories.rename', { name: c.name })} onClick={() => setEditing({ id: c.id, name: c.name })}>
                    <Icon name="edit" size={14} />
                  </button>
                  <button type="button" className="btn sm ghost pos-danger-text" aria-label={t('inventory.categories.delete', { name: c.name })} onClick={() => remove.mutate(c.id)}>
                    <Icon name="trash" size={14} />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <Empty icon="tag" title={list.isSuccess ? t('inventory.categories.none') : t('common.loading')} />
      )}
    </Modal>
  )
}
