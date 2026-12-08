import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { Avatar, Chip, CountUp, Drawer, Empty, Ring, Segmented, Select } from '../components/ui'
import { useApp } from '../app/store'
import { useAuth } from '../app/auth'
import { STAGES } from '../data/config'
import { api } from '../lib/api'
import { ago, cx, dateLong, hueOf, until, usd } from '../lib/format'
import { useMoney } from '../pages/pos/money'
import { LEADS_KEY, usePeople, useStages } from '../pages/leads/data'
import { TASKS_KEY } from '../pages/tasks/data'
import { useNow } from '../lib/hooks'
import { copyText } from '../lib/files'

const stageOf = (id) => STAGES.find((s) => s.id === id)

/* ============================================================
   Lead drawer (the theme's deal drawer; Phase 14) — GET /leads/:id: stage stepper (PATCH /leads/:id/stage), details,
   owner, notes (PATCH /leads/:id), make a client (POST /leads/:id/convert), the lead's tasks, delete.
   ============================================================ */
export function DealDrawer({ open, onClose, id }) {
  const { t } = useTranslation()
  const { openModal, toast, go } = useApp()
  const { can } = useAuth()
  const canEdit = can('clients.edit')
  const money = useMoney()
  const now = useNow(30000)
  const qc = useQueryClient()
  const lead = useQuery({ queryKey: [...LEADS_KEY, 'one', id], queryFn: () => api(`/leads/${id}`), enabled: Boolean(id), retry: false })
  const stages = useStages()
  const people = usePeople()
  const tasks = useQuery({ queryKey: [...TASKS_KEY, 'lead', id], queryFn: () => api(`/tasks?leadId=${id}&limit=20`), enabled: Boolean(id) && can('tasks.use') })
  const [notes, setNotes] = useState(null)
  const done = () => void qc.invalidateQueries({ queryKey: LEADS_KEY })
  const fail = (err) => toast({ title: t('leads.toast.saveFailed'), body: err.message, icon: 'info', tone: 'danger' })
  const move = useMutation({ mutationFn: (stage) => api(`/leads/${id}/stage`, { method: 'PATCH', body: { stageId: stage.id } }), onSuccess: (_r, s) => toast(s.kind === 'won' ? { title: t('leads.toast.won'), body: lead.data?.name, icon: 'trophy' } : { title: t('leads.toast.moved', { stage: s.name }), body: lead.data?.name, icon: 'arrowUpRight' }), onError: fail, onSettled: done })
  const patch = useMutation({ mutationFn: (body) => api(`/leads/${id}`, { method: 'PATCH', body }), onSuccess: () => toast({ title: t('leads.toast.saved'), icon: 'check' }), onError: fail, onSettled: done })
  const convert = useMutation({
    mutationFn: () => api(`/leads/${id}/convert`, { method: 'POST' }),
    onSuccess: (r) => toast({ title: r.created ? t('leads.toast.converted') : t('leads.toast.linked'), body: lead.data?.name, icon: 'userPlus', action: { label: t('leads.openClient'), run: () => go('contacts', r.clientId) } }),
    onError: fail,
    onSettled: done,
  })
  const remove = useMutation({
    mutationFn: () => api(`/leads/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      onClose()
      toast({ title: t('leads.toast.deleted', { count: 1 }), body: lead.data?.name, icon: 'trash', tone: 'danger' })
    },
    onError: fail,
    onSettled: done,
  })

  if (lead.isError || (!lead.data && !lead.isPending)) {
    return (
      <Drawer open={open} onClose={onClose} title={t('leads.one')}>
        <Empty icon="board" title={t('leads.gone')} body={t('leads.goneBody')} />
      </Drawer>
    )
  }
  if (!lead.data || !stages.data) {
    return (
      <Drawer open={open} onClose={onClose} title={t('leads.one')}>
        <div className="page-loader" aria-label={t('leads.loading')}>
          <span />
          <span />
          <span />
        </div>
      </Drawer>
    )
  }
  const l = lead.data
  const path = stages.data.filter((s) => s.kind !== 'lost')
  const k = path.findIndex((s) => s.id === l.stageId)
  const lost = stages.data.find((s) => s.kind === 'lost')
  const won = stages.data.find((s) => s.kind === 'won')
  const busy = move.isPending || patch.isPending || convert.isPending || remove.isPending
  const noteText = notes ?? l.notes ?? ''

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={l.name}
      width={480}
      head={
        <div className="dr-head">
          <Avatar name={l.name} hue={hueOf(l.id)} size={48} />
          <div>
            <small>{l.source ? t(`leads.source.${l.source}`) : t('leads.one')}</small>
            <h3>{l.name}</h3>
          </div>
        </div>
      }
      footer={
        canEdit ? (
          <>
            <button type="button" className="btn soft" disabled={busy} onClick={() => window.confirm(t('leads.confirmDelete', { count: 1 })) && remove.mutate()}>
              <Icon name="trash" size={17} /> {t('leads.delete')}
            </button>
            {l.clientId ? (
              <button type="button" className="btn accent" onClick={() => go('contacts', l.clientId)}>
                <Icon name="user" size={17} /> {t('leads.openClient')}
              </button>
            ) : (
              <button type="button" className="btn accent" disabled={busy || (!l.phoneE164 && !l.email)} title={!l.phoneE164 && !l.email ? t('leads.needContact') : undefined} onClick={() => convert.mutate()}>
                <Icon name="userPlus" size={17} /> {t('leads.convert')}
              </button>
            )}
          </>
        ) : null
      }
    >
      <div className="dr-value">
        <strong>
          <CountUp value={Number(l.value)} format={(n) => money(Math.round(n))} duration={900} />
        </strong>
        <Chip tone={l.stage?.kind === 'won' ? 'green' : l.stage?.kind === 'lost' ? 'red' : 'accent'} dot>
          {l.stage?.name ?? '—'}
        </Chip>
      </div>

      <div className="stepper" role="group" aria-label={t('leads.moveToStage')}>
        {path.map((s, i) => (
          <button key={s.id} type="button" disabled={!canEdit || busy} className={cx('step', l.stage?.kind !== 'lost' && i <= k && 'done', s.id === l.stageId && 'cur')} onClick={() => s.id !== l.stageId && move.mutate(s)} style={{ '--i': i }}>
            <i />
            <span>{s.name}</span>
          </button>
        ))}
      </div>
      {canEdit && lost && l.stage?.kind === 'open' ? (
        <button type="button" className="link-btn lose" disabled={busy} onClick={() => move.mutate(lost)}>
          <Icon name="close" size={14} /> {t('leads.markLost')}
        </button>
      ) : null}
      {canEdit && won && l.stage?.kind === 'open' ? (
        <button type="button" className="link-btn" disabled={busy} onClick={() => move.mutate(won)}>
          <Icon name="trophy" size={14} /> {t('leads.markWon', { stage: won.name })}
        </button>
      ) : null}

      <dl className="dr-grid">
        <div>
          <dt>{t('leads.col.phone')}</dt>
          <dd>{l.phoneE164 ?? l.phone ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('leads.col.email')}</dt>
          <dd>{l.email ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('leads.col.owner')}</dt>
          <dd>
            {canEdit ? (
              <Select
                block
                value={l.ownerUserId ?? ''}
                label={t('leads.col.owner')}
                onChange={(v) => patch.mutate({ ownerUserId: v || null })}
                options={[{ value: '', label: t('leads.owner.none') }, ...(people.data ?? []).map((p) => ({ value: p.userId, label: p.isYou ? t('leads.you', { name: p.name }) : p.name }))]}
              />
            ) : (
              (l.ownerName ?? '—')
            )}
          </dd>
        </div>
        <div>
          <dt>{t('leads.col.interest')}</dt>
          <dd>{l.serviceInterest ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('leads.col.created')}</dt>
          <dd>{dateLong(Date.parse(l.createdAt))}</dd>
        </div>
        <div>
          <dt>{t('leads.col.updated')}</dt>
          <dd>{ago(Date.parse(l.updatedAt), now)}</dd>
        </div>
        {l.clientId ? (
          <div>
            <dt>{t('leads.col.client')}</dt>
            <dd>
              <button type="button" className="dr-person" onClick={() => go('contacts', l.clientId)}>
                <Avatar name={l.clientName ?? l.name} hue={hueOf(l.clientId)} size={26} /> {l.clientName ?? l.name}
              </button>
            </dd>
          </div>
        ) : null}
        {l.lostReason ? (
          <div>
            <dt>{t('leads.col.lostReason')}</dt>
            <dd>{l.lostReason}</dd>
          </div>
        ) : null}
      </dl>

      <h4 className="dr-title">{t('leads.notes')}</h4>
      <form
        className="note-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (noteText !== (l.notes ?? '')) patch.mutate({ notes: noteText }, { onSuccess: () => setNotes(null) })
        }}
      >
        <textarea className="input" rows={3} value={noteText} disabled={!canEdit} onChange={(e) => setNotes(e.target.value)} placeholder={t('leads.notesPlaceholder')} />
        {canEdit ? (
          <button type="submit" className="icon-btn on" aria-label={t('leads.saveNotes')} disabled={busy || noteText === (l.notes ?? '')}>
            <Icon name="check" size={17} />
          </button>
        ) : null}
      </form>

      {can('tasks.use') ? (
        <>
          <h4 className="dr-title">{t('leads.tasks')}</h4>
          <ul className="mini-feed">
            {(tasks.data?.data ?? []).map((x) => (
              <li key={x.id}>
                <span className={cx('mf-ic', x.status === 'done' ? 'green' : 'amber')}>
                  <Icon name={x.status === 'done' ? 'check' : 'note'} size={14} />
                </span>
                <span>
                  <strong>{x.title}</strong>
                  <small>{x.dueAt ? until(Date.parse(x.dueAt), now) : t('tasks.noDue')}</small>
                </span>
              </li>
            ))}
            {tasks.data && !tasks.data.data.length ? <li className="notes-empty">{t('leads.noTasks')}</li> : null}
          </ul>
          <button type="button" className="btn outline sm" onClick={() => openModal('task', { leadId: l.id, title: t('leads.followUp', { name: l.name }) })}>
            <Icon name="plus" size={16} /> {t('leads.addTask')}
          </button>
        </>
      ) : null}
    </Drawer>
  )
}

/* ============================================================
   Contact drawer — profile, quick actions, deals
   ============================================================ */
const STATUS_ITEMS = [
  { value: 'lead', label: 'Lead' },
  { value: 'prospect', label: 'Prospect' },
  { value: 'customer', label: 'Customer' },
  { value: 'churned', label: 'Churned' },
]

export function ContactDrawer({ open, onClose, id }) {
  const { contacts, companyOf, ownerOf, deals, updateContact, removeContacts, setContacts, openModal, toast } = useApp()
  const now = useNow(60000)
  const c = contacts.find((x) => x.id === id)
  if (!c) {
    return (
      <Drawer open={open} onClose={onClose} title="Contact">
        <Empty icon="user" title="This contact was removed" />
      </Drawer>
    )
  }
  const co = companyOf(c.company)
  const owner = ownerOf(c.owner)
  const theirDeals = deals.filter((d) => d.contact === c.id)

  const remove = () => {
    const row = c
    removeContacts([c.id])
    onClose()
    toast({ title: 'Contact deleted', body: row.name, icon: 'trash', tone: 'danger', action: { label: 'Undo', run: () => setContacts((l) => [row, ...l]) } })
  }
  const copy = async () => {
    const ok = await copyText(c.email)
    toast({ title: ok ? 'Email copied' : 'Copy blocked by the browser', body: c.email, icon: 'copy' })
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={c.name}
      width={460}
      head={
        <div className="dr-head">
          <Avatar person={c} size={54} />
          <div>
            <small>
              {c.role} · {co.name}
            </small>
            <h3>{c.name}</h3>
          </div>
        </div>
      }
      footer={
        <>
          <button type="button" className="btn soft" onClick={remove}>
            <Icon name="trash" size={17} /> Delete
          </button>
          <button type="button" className="btn accent" onClick={() => openModal('deal', { company: c.company })}>
            <Icon name="plus" size={17} stroke={2.4} /> Create deal
          </button>
        </>
      }
    >
      <div className="dr-actions">
        <button type="button" className="btn outline sm" onClick={() => openModal('compose', { to: c.id })}>
          <Icon name="mail" size={16} /> Email
        </button>
        <button type="button" className="btn outline sm" onClick={() => toast({ title: `Calling ${c.name}…`, body: c.phone, icon: 'phone' })}>
          <Icon name="phone" size={16} /> Call
        </button>
        <button type="button" className="btn outline sm" onClick={() => openModal('event', {})}>
          <Icon name="calendar" size={16} /> Meeting
        </button>
      </div>

      <div className="dr-score">
        <Ring value={c.score / 100} size={74} stroke={8} color={c.score > 70 ? 'var(--green)' : c.score > 45 ? 'var(--amber)' : 'var(--red)'}>
          <strong>
            <CountUp value={c.score} duration={900} />
          </strong>
        </Ring>
        <div>
          <strong>Lead score</strong>
          <p>{c.score > 70 ? 'Hot — engaging with emails and visiting pricing.' : c.score > 45 ? 'Warm — a follow-up this week would help.' : 'Cold — consider a nurture sequence.'}</p>
        </div>
      </div>

      <h4 className="dr-title">Status</h4>
      <Segmented
        size="sm"
        items={STATUS_ITEMS}
        value={c.status}
        onChange={(v) => {
          updateContact(c.id, { status: v })
          toast({ title: 'Status updated', body: `${c.name} is now a ${v}`, icon: 'tag' })
        }}
      />

      <dl className="dr-grid">
        <div className="wide">
          <dt>Email</dt>
          <dd>
            <button type="button" className="copy-line" onClick={copy}>
              {c.email} <Icon name="copy" size={14} />
            </button>
          </dd>
        </div>
        <div>
          <dt>Phone</dt>
          <dd>{c.phone}</dd>
        </div>
        <div>
          <dt>Location</dt>
          <dd>{c.city}</dd>
        </div>
        <div>
          <dt>Owner</dt>
          <dd>{owner.id === 'me' ? 'You' : owner.name}</dd>
        </div>
        <div>
          <dt>Last contacted</dt>
          <dd>{ago(c.last, now)}</dd>
        </div>
      </dl>

      {c.tags?.length ? (
        <div className="dr-tags">
          {c.tags.map((t) => (
            <Chip key={t} tone="muted">
              #{t}
            </Chip>
          ))}
        </div>
      ) : null}

      <h4 className="dr-title">Deals ({theirDeals.length})</h4>
      {theirDeals.length ? (
        <ul className="dr-deals">
          {theirDeals.map((d) => (
            <li key={d.id}>
              <button type="button" onClick={() => openModal('dealDrawer', { id: d.id })}>
                <span>
                  <strong>{d.name}</strong>
                  <small>{stageOf(d.stage).label}</small>
                </span>
                <b>{usd(d.value)}</b>
                <Icon name="chevRight" size={16} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="notes-empty">No deals with {c.name.split(' ')[0]} yet.</p>
      )}
    </Drawer>
  )
}
