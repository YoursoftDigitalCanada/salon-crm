import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useErrorText } from '../../../auth/kit'
import { Avatar, Chip, Empty, Icon } from '../../../components/typed'
import { api } from '../../../lib/api'
import { Confirm } from '../../settings/common'
import { type Client, clientKeys, hueOf } from '../data'

export interface Pair {
  reasons: ('same_email' | 'same_phone' | 'similar_name')[]
  nameSimilarity: number
  clients: [Client, Client]
}

/** Possible duplicates of one client; merging keeps the chosen record and moves everything else onto it. */
export function Duplicates({ clientId, canEdit, onMerged }: { clientId: string; canEdit: boolean; onMerged: (keptId: string) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const pairs = useQuery({
    queryKey: ['clients', 'duplicates', clientId],
    queryFn: () => api<{ data: Pair[] }>(`/clients/${clientId}/duplicates`).then((r) => r.data),
  })
  const [merging, setMerging] = useState<{ keep: Client; drop: Client } | null>(null)

  if (pairs.isError) return <Empty icon="info" title={errorText(pairs.error)} />
  if (!pairs.data) return null
  if (!pairs.data.length) return <Empty icon="checkCircle" title={t('clients.dupes.none')} body={t('clients.dupes.noneBody')} />
  return (
    <div className="cl-dupes">
      <ul>
        {pairs.data.map((p) => {
          const me = p.clients.find((c) => c.id === clientId)!
          const other = p.clients.find((c) => c.id !== clientId)!
          return (
            <li key={other.id} className="cl-dupe">
              <Avatar name={other.name} hue={hueOf(other.id)} size={40} />
              <div className="cl-dupe-who">
                <strong>{other.name}</strong>
                <small>{[other.phone, other.email].filter(Boolean).join(' · ') || t('clients.noContact')}</small>
                <span className="cl-tags">
                  {p.reasons.map((r) => (
                    <Chip key={r} tone="warning">
                      {t(`clients.dupes.reason.${r}`)}
                    </Chip>
                  ))}
                  <small className="muted">{t('clients.dupes.visits', { count: other.visitsCount })}</small>
                </span>
              </div>
              {canEdit ? (
                <div className="cl-dupe-actions">
                  <button type="button" className="btn sm accent" onClick={() => setMerging({ keep: me, drop: other })}>
                    <Icon name="layers" size={15} /> {t('clients.dupes.mergeHere')}
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => setMerging({ keep: other, drop: me })}>
                    {t('clients.dupes.mergeThere', { name: other.firstName })}
                  </button>
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
      {merging ? (
        <Confirm
          title={t('clients.dupes.confirmTitle', {
            drop: merging.drop.name,
            keep: merging.keep.name,
          })}
          body={t('clients.dupes.confirmBody', {
            drop: merging.drop.name,
            keep: merging.keep.name,
          })}
          action={t('clients.dupes.merge')}
          run={async () => {
            await api('/clients/merge', {
              body: { keepId: merging.keep.id, mergeIds: [merging.drop.id] },
            })
            await qc.invalidateQueries({ queryKey: clientKeys.all })
            onMerged(merging.keep.id)
          }}
          onClose={() => setMerging(null)}
        />
      ) : null}
    </div>
  )
}
