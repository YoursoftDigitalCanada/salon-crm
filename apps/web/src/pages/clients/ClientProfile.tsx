import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Avatar, Card, Chip, Empty, Icon, Menu, type MenuEntry, Segmented, Select } from '../../components/typed'
import { api } from '../../lib/api'
import { Confirm } from '../settings/common'
import { type Client, clientKeys, hueOf, useNav, useTags } from './data'
import { Calls, CallWithAi } from './profile/Calls'
import { Consent } from './profile/Consent'
import { Duplicates } from './profile/Duplicates'
import { EditClient } from './profile/EditClient'
import { Files } from './profile/Files'
import { Household } from './profile/Household'
import { Loyalty } from './profile/Loyalty'
import { Marketing } from './profile/Marketing'
import { Notes } from './profile/Notes'
import { Timeline } from './profile/Timeline'
import { Memberships } from './profile/Memberships'
import { Packages } from './profile/Packages'
import { Wallet } from './profile/Wallet'
import '../../styles/pages/contacts.css'
import './clients.css'

const TABS = ['timeline', 'notes', 'files', 'calls', 'consent', 'marketing', 'loyalty', 'wallet', 'packages', 'memberships', 'household', 'duplicates'] as const
type Tab = (typeof TABS)[number]

/** One client: who they are, what they're worth, and everything that happened with them. */
export default function ClientProfile({ id }: { id: string }) {
  const { t, i18n } = useTranslation()
  const { can, session } = useAuth()
  const { go, toast } = useNav()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const canEdit = can('clients.edit')
  const client = useQuery({
    queryKey: clientKeys.one(id),
    queryFn: () => api<Client>(`/clients/${id}`),
  })
  const tags = useTags(canEdit)
  const [tab, setTab] = useState<Tab>('timeline')
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [calling, setCalling] = useState(false)

  const money = useMemo(
    () =>
      new Intl.NumberFormat(i18n.resolvedLanguage, {
        style: 'currency',
        currency: session?.tenant?.currency ?? 'INR',
        maximumFractionDigits: 0,
      }),
    [i18n.resolvedLanguage, session?.tenant?.currency],
  )
  const day = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }), [i18n.resolvedLanguage])
  const birthday = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.resolvedLanguage, {
        day: 'numeric',
        month: 'long',
        timeZone: 'UTC',
      }),
    [i18n.resolvedLanguage],
  )

  const setTag = useMutation({
    mutationFn: ({ tagId, on }: { tagId: string; on: boolean }) => (on ? api<Client>(`/clients/${id}/tags`, { body: { tagId } }) : api<Client>(`/clients/${id}/tags/${tagId}`, { method: 'DELETE' })),
    onSuccess: (c) => {
      qc.setQueryData(clientKeys.one(id), c)
      void qc.invalidateQueries({ queryKey: clientKeys.tags })
      void qc.invalidateQueries({ queryKey: ['clients', 'list'] })
    },
  })

  if (client.isError)
    return (
      <div className="page cl-profile">
        <Empty
          icon="info"
          title={errorText(client.error)}
          action={
            <button type="button" className="btn" onClick={() => go('contacts')}>
              {t('clients.profile.back')}
            </button>
          }
        />
      </div>
    )
  const c = client.data
  if (!c) return <div className="page cl-profile" aria-busy="true" />

  const actions: MenuEntry[] = [
    { label: t('clients.profile.edit'), icon: 'edit', run: () => setEditing(true) },
    'divider',
    {
      label: t('clients.profile.delete'),
      icon: 'trash',
      tone: 'danger',
      run: () => setDeleting(true),
    },
  ]
  const free = (tags.data ?? []).filter((tg) => !c.tags.some((x) => x.id === tg.id))
  const stats = [
    { k: 'visits', v: String(c.visitsCount) },
    { k: 'spent', v: money.format(Number(c.totalSpent)) },
    { k: 'lastVisit', v: c.lastVisitAt ? day.format(new Date(c.lastVisitAt)) : t('clients.never') },
    { k: 'noShows', v: String(c.noShowCount) },
    { k: 'loyalty', v: String(c.loyaltyPoints) },
    { k: 'wallet', v: money.format(Number(c.walletBalance)) },
  ]

  return (
    <div className="page cl-profile">
      <button type="button" className="btn ghost sm cl-back" onClick={() => go('contacts')}>
        <Icon name="chevLeft" size={15} /> {t('clients.profile.back')}
      </button>
      <Card className="cl-head" d={60}>
        <Avatar name={c.name} hue={hueOf(c.id)} size={64} />
        <div className="cl-head-who">
          <h1>{c.name}</h1>
          <div className="cl-head-contact">
            {c.phone ? (
              <a href={`tel:${c.phone}`}>
                <Icon name="phone" size={14} /> {c.phone}
              </a>
            ) : null}
            {c.email ? (
              <a href={`mailto:${c.email}`}>
                <Icon name="mail" size={14} /> {c.email}
              </a>
            ) : null}
            {!c.phone && !c.email ? <span className="muted">{t('clients.noContact')}</span> : null}
            {c.birthday ? (
              <span>
                <Icon name="gift" size={14} /> {birthday.format(new Date(`${c.birthday}T00:00:00Z`))}
              </span>
            ) : null}
            <span className="muted">{t('clients.profile.since', { when: day.format(new Date(c.createdAt)) })}</span>
          </div>
          <div className="cl-tags" aria-label={t('clients.profile.tags')}>
            {c.tags.map((tg) => (
              <span key={tg.id} className="cl-tag" style={tg.color ? ({ '--tc': tg.color } as React.CSSProperties) : undefined}>
                {tg.name}
                {canEdit ? (
                  <button type="button" aria-label={t('clients.profile.removeTag', { tag: tg.name })} onClick={() => setTag.mutate({ tagId: tg.id, on: false })} disabled={setTag.isPending}>
                    <Icon name="close" size={12} />
                  </button>
                ) : null}
              </span>
            ))}
            {canEdit && free.length ? (
              <Select
                label={t('clients.profile.addTag')}
                icon="plus"
                value=""
                options={[{ value: '', label: t('clients.profile.addTag') }, ...free.map((tg) => ({ value: tg.id, label: tg.name }))]}
                onChange={(v) => v && setTag.mutate({ tagId: v, on: true })}
              />
            ) : null}
            {!c.tags.length && !(canEdit && free.length) ? <small className="muted">{t('clients.profile.noTags')}</small> : null}
          </div>
          {setTag.error ? <Alert tone="error">{errorText(setTag.error)}</Alert> : null}
        </div>
        <div className="cl-head-actions">
          {c.optInMarketing ? <Chip tone="success">{t('clients.profile.marketingOn')}</Chip> : <Chip>{t('clients.profile.marketingOff')}</Chip>}
          {can('calls.trigger') && c.phone ? (
            <button type="button" className="btn" onClick={() => setCalling(true)}>
              <Icon name="phone" size={15} /> {t('clients.calls.callWithAi')}
            </button>
          ) : null}
          {canEdit ? (
            <>
              <button type="button" className="btn" onClick={() => setEditing(true)}>
                <Icon name="edit" size={15} /> {t('clients.profile.edit')}
              </button>
              <Menu label={t('clients.actionsFor', { name: c.name })} items={actions} align="end" />
            </>
          ) : null}
        </div>
      </Card>

      <div className="cl-stats">
        {stats.map((s, i) => (
          <Card key={s.k} className="cl-stat" d={120 + i * 40}>
            <small>{t(`clients.profile.stat.${s.k}`)}</small>
            <strong>{s.v}</strong>
          </Card>
        ))}
      </div>

      {c.notes ? (
        <Card className="cl-about" d={200}>
          <small className="field-label">{t('clients.fields.notes')}</small>
          <p>{c.notes}</p>
        </Card>
      ) : null}

      <Segmented label={t('clients.profile.sections')} items={TABS.filter((v) => (!['marketing', 'loyalty', 'wallet', 'packages', 'memberships'].includes(v) || can('clients.view')) && (v !== 'calls' || can('calls.listen'))).map((v) => ({ value: v, label: t(`clients.profile.tab.${v}`) }))} value={tab} onChange={setTab} className="cl-tabs" />
      <Card className="cl-tab-body" d={240}>
        {tab === 'timeline' ? <Timeline clientId={id} /> : null}
        {tab === 'notes' ? <Notes clientId={id} canEdit={canEdit} /> : null}
        {tab === 'files' ? <Files clientId={id} canEdit={canEdit} /> : null}
        {tab === 'calls' ? <Calls clientId={id} /> : null}
        {tab === 'consent' ? <Consent clientId={id} canEdit={canEdit} /> : null}
        {tab === 'marketing' ? <Marketing clientId={id} /> : null}
        {tab === 'loyalty' ? <Loyalty clientId={id} canAdjust={can('settings.manage')} /> : null}
        {tab === 'wallet' ? <Wallet clientId={id} canAdjust={can('settings.manage')} /> : null}
        {tab === 'packages' ? <Packages clientId={id} /> : null}
        {tab === 'memberships' ? <Memberships clientId={id} /> : null}
        {tab === 'household' ? <Household clientId={id} canEdit={canEdit} hasPhone={Boolean(c.phone)} /> : null}
        {tab === 'duplicates' ? (
          <Duplicates
            clientId={id}
            canEdit={canEdit}
            onMerged={(keptId) => {
              toast({ title: t('clients.dupes.merged'), icon: 'checkCircle', tone: 'success' })
              if (keptId !== id) go('contacts', keptId)
            }}
          />
        ) : null}
      </Card>

      {editing ? <EditClient client={c} onClose={() => setEditing(false)} /> : null}
      {calling ? <CallWithAi clientId={id} name={c.name} onClose={() => setCalling(false)} onQueued={() => can('calls.listen') && setTab('calls')} /> : null}
      {deleting ? (
        <Confirm
          title={t('clients.profile.deleteTitle', { name: c.name })}
          body={t('clients.profile.deleteBody')}
          action={t('clients.profile.delete')}
          run={async () => {
            await api(`/clients/${id}`, { method: 'DELETE' })
            await qc.invalidateQueries({ queryKey: ['clients', 'list'] })
            toast({ title: t('clients.profile.deleted', { name: c.name }), icon: 'trash' })
            go('contacts')
          }}
          onClose={() => setDeleting(false)}
        />
      ) : null}
    </div>
  )
}
