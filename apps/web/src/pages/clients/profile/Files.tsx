import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../../auth/kit'
import { Empty, Icon, Menu } from '../../../components/typed'
import { api } from '../../../lib/api'
import { Confirm, Pick } from '../../settings/common'

const KINDS = ['photo_before', 'photo_after', 'consent', 'doc'] as const
type Kind = (typeof KINDS)[number]
interface ClientFile {
  id: string
  kind: Kind
  contentType: string | null
  url: string
  createdAt: string
}

/** Before/after photos and documents. Private: shown through short-lived signed links. */
export function Files({ clientId, canEdit }: { clientId: string; canEdit: boolean }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const key = ['clients', 'files', clientId]
  const files = useQuery({
    queryKey: key,
    queryFn: () => api<{ data: ClientFile[] }>(`/clients/${clientId}/files`).then((r) => r.data),
  })
  const [kind, setKind] = useState<Kind>('photo_before')
  const [removing, setRemoving] = useState<ClientFile | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const when = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }), [i18n.resolvedLanguage])
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key })
    void qc.invalidateQueries({ queryKey: ['clients', 'timeline', clientId] })
  }

  const upload = useMutation({
    mutationFn: (file: File) => {
      const fd = new FormData()
      fd.append('file', file)
      return api(`/clients/${clientId}/files?kind=${kind}`, { body: fd })
    },
    onSuccess: refresh,
  })
  const remove = (f: ClientFile) => api(`/clients/${clientId}/files/${f.id}`, { method: 'DELETE' }).then(refresh)

  return (
    <div className="cl-files">
      {canEdit ? (
        <div className="cl-upload">
          <Pick label={t('clients.files.kindLabel')} value={kind} onChange={(v) => setKind(v as Kind)}>
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`clients.files.kind.${k}`)}
              </option>
            ))}
          </Pick>
          <input
            ref={input}
            type="file"
            hidden
            accept={kind.startsWith('photo_') ? 'image/png,image/jpeg,image/webp' : 'image/png,image/jpeg,image/webp,application/pdf'}
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) upload.mutate(f)
              e.target.value = ''
            }}
            data-testid="client-file-input"
          />
          <button type="button" className="btn accent" disabled={upload.isPending} onClick={() => input.current?.click()}>
            <Icon name="upload" size={16} /> {upload.isPending ? t('clients.files.uploading') : t('clients.files.upload')}
          </button>
          <small className="muted">{t('clients.files.hint')}</small>
        </div>
      ) : null}
      {upload.error ? <Alert tone="error">{errorText(upload.error)}</Alert> : null}
      {files.data?.length ? (
        <ul className="cl-file-grid">
          {files.data.map((f) => (
            <li key={f.id} className="cl-file">
              <a href={f.url} target="_blank" rel="noreferrer noopener" className="cl-file-thumb" aria-label={t('clients.files.open', { kind: t(`clients.files.kind.${f.kind}`) })}>
                {f.contentType?.startsWith('image/') ? <img src={f.url} alt="" loading="lazy" /> : <Icon name="file" size={34} />}
              </a>
              <div className="cl-file-meta">
                <span>
                  <strong>{t(`clients.files.kind.${f.kind}`)}</strong>
                  <small>{when.format(new Date(f.createdAt))}</small>
                </span>
                {canEdit ? (
                  <Menu
                    label={t('clients.files.actions')}
                    items={[
                      {
                        label: t('clients.files.delete'),
                        icon: 'trash',
                        tone: 'danger',
                        run: () => setRemoving(f),
                      },
                    ]}
                  />
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : files.isPending ? null : (
        <Empty icon="image" title={t('clients.files.empty')} />
      )}
      {removing ? <Confirm title={t('clients.files.deleteTitle')} body={t('clients.files.deleteBody')} action={t('clients.files.delete')} run={() => remove(removing)} onClose={() => setRemoving(null)} /> : null}
    </div>
  )
}
