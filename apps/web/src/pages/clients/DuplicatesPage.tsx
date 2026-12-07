import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { useErrorText } from '../../auth/kit'
import { Avatar, Card, Chip, Empty, Icon, PageHead } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from '../settings/common'
import { type Client, clientKeys, hueOf, useNav } from './data'
import type { Pair } from './profile/Duplicates'
import '../../styles/pages/contacts.css'
import './clients.css'

function Who({ c, onOpen }: { c: Client; onOpen: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="cl-pair-who">
      <Avatar name={c.name} hue={hueOf(c.id)} size={36} />
      <span>
        <button type="button" className="link-btn" onClick={onOpen}>
          {c.name}
        </button>
        <small className="muted">{[c.phone, c.email].filter(Boolean).join(' · ') || t('clients.noContact')}</small>
        <small className="muted">{t('clients.dupes.visits', { count: c.visitsCount })}</small>
      </span>
    </div>
  )
}

/** Every likely duplicate pair in the salon (after an import, say), each merged either way in one step. */
export default function DuplicatesPage() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const { go, toast } = useNav()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const canEdit = can('clients.edit')
  const pairs = useQuery({ queryKey: ['clients', 'duplicates'], queryFn: () => api<{ data: Pair[] }>('/clients/duplicates').then((r) => r.data) })
  const [merging, setMerging] = useState<{ keep: Client; drop: Client } | null>(null)

  return (
    <div className="page cl-dupes-page">
      <button type="button" className="btn ghost sm cl-back" onClick={() => go('contacts')}>
        <Icon name="chevLeft" size={15} /> {t('clients.profile.back')}
      </button>
      <PageHead title={t('clients.dupes.title')} sub={t('clients.dupes.sub')} />
      <Card className="cl-tab-body" d={60}>
        {pairs.isError ? (
          <Empty icon="info" title={errorText(pairs.error)} />
        ) : !pairs.data ? null : !pairs.data.length ? (
          <Empty icon="checkCircle" title={t('clients.dupes.none')} body={t('clients.dupes.noneAll')} />
        ) : (
          <>
            <p className="muted">{t('clients.dupes.count', { count: pairs.data.length })}</p>
            <ul className="cl-pairs">
              {pairs.data.map((p) => {
                const [a, b] = p.clients
                return (
                  <li key={`${a.id}-${b.id}`} className="cl-pair">
                    <Who c={a} onOpen={() => go('contacts', a.id)} />
                    <span className="cl-tags cl-pair-why">
                      {p.reasons.map((r) => (
                        <Chip key={r} tone="warning">
                          {t(`clients.dupes.reason.${r}`)}
                        </Chip>
                      ))}
                    </span>
                    <Who c={b} onOpen={() => go('contacts', b.id)} />
                    {canEdit ? (
                      <div className="cl-dupe-actions">
                        <button type="button" className="btn sm" onClick={() => setMerging({ keep: a, drop: b })} aria-label={t('clients.dupes.keepLabel', { keep: a.name, drop: b.name })}>
                          {t('clients.dupes.keep', { name: a.firstName })}
                        </button>
                        <button type="button" className="btn sm" onClick={() => setMerging({ keep: b, drop: a })} aria-label={t('clients.dupes.keepLabel', { keep: b.name, drop: a.name })}>
                          {t('clients.dupes.keep', { name: b.firstName })}
                        </button>
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </Card>
      {merging ? (
        <Confirm
          title={t('clients.dupes.confirmTitle', { drop: merging.drop.name, keep: merging.keep.name })}
          body={t('clients.dupes.confirmBody', { drop: merging.drop.name, keep: merging.keep.name })}
          action={t('clients.dupes.merge')}
          run={async () => {
            await api('/clients/merge', { body: { keepId: merging.keep.id, mergeIds: [merging.drop.id] } })
            toast({ title: t('clients.dupes.merged'), icon: 'checkCircle', tone: 'success' })
            await qc.invalidateQueries({ queryKey: clientKeys.all })
          }}
          onClose={() => setMerging(null)}
        />
      ) : null}
    </div>
  )
}
