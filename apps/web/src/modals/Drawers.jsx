import { useState } from 'react'
import Icon from '../components/Icon'
import { Avatar, Chip, CountUp, Drawer, Empty, Logo, Ring, Segmented } from '../components/ui'
import { useApp } from '../app/store'
import { PIPELINE, STAGES } from '../data/config'
import { ago, cx, dateLong, until, usd } from '../lib/format'
import { useNow } from '../lib/hooks'
import { copyText } from '../lib/files'

const stageOf = (id) => STAGES.find((s) => s.id === id)

/* ============================================================
   Deal drawer — stage stepper, details, notes, quick actions
   ============================================================ */
export function DealDrawer({ open, onClose, id }) {
  const { deals, companyOf, contactOf, ownerOf, moveDeal, removeDeals, restoreDeals, addDealNote, openModal, toast, activity } = useApp()
  const now = useNow(30000)
  const [note, setNote] = useState('')
  const deal = deals.find((d) => d.id === id)
  if (!deal) {
    return (
      <Drawer open={open} onClose={onClose} title="Deal">
        <Empty icon="board" title="This deal was removed" body="It may have been deleted from another view." />
      </Drawer>
    )
  }
  const co = companyOf(deal.company)
  const contact = contactOf(deal.contact)
  const owner = ownerOf(deal.owner)
  const stage = stageOf(deal.stage)
  const k = PIPELINE.indexOf(deal.stage)
  const related = activity.filter((a) => a.body?.includes(deal.name)).slice(0, 4)

  const remove = () => {
    removeDeals([deal.id])
    onClose()
    toast({ title: 'Deal deleted', body: deal.name, icon: 'trash', tone: 'danger', action: { label: 'Undo', run: () => restoreDeals([deal]) } })
  }
  const addNote = (e) => {
    e.preventDefault()
    if (!note.trim()) return
    addDealNote(deal.id, note.trim())
    setNote('')
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={deal.name}
      width={480}
      head={
        <div className="dr-head">
          <Logo item={co} size={48} />
          <div>
            <small>
              {deal.id} · {co.name}
            </small>
            <h3>{deal.name}</h3>
          </div>
        </div>
      }
      footer={
        <>
          <button type="button" className="btn soft" onClick={remove}>
            <Icon name="trash" size={17} /> Delete
          </button>
          {deal.stage === 'won' ? (
            <button type="button" className="btn accent" onClick={() => openModal('compose', { to: contact.id, subject: `Welcome aboard, ${co.name}!` })}>
              <Icon name="send" size={17} /> Send welcome
            </button>
          ) : (
            <button type="button" className="btn accent" onClick={() => moveDeal(deal.id, 'won')}>
              <Icon name="trophy" size={17} /> Mark as won
            </button>
          )}
        </>
      }
    >
      <div className="dr-value">
        <strong>
          <CountUp value={deal.value} format={(n) => usd(n)} duration={900} />
        </strong>
        <Chip tone={deal.stage === 'won' ? 'green' : deal.stage === 'lost' ? 'red' : 'accent'} dot>
          {stage.label}
        </Chip>
      </div>

      <div className="stepper" role="group" aria-label="Move to stage">
        {PIPELINE.map((s, i) => (
          <button key={s} type="button" className={cx('step', deal.stage !== 'lost' && i <= k && 'done', s === deal.stage && 'cur')} onClick={() => moveDeal(deal.id, s)} style={{ '--i': i }}>
            <i />
            <span>{stageOf(s).label}</span>
          </button>
        ))}
      </div>
      {deal.stage !== 'lost' && deal.stage !== 'won' ? (
        <button type="button" className="link-btn lose" onClick={() => moveDeal(deal.id, 'lost')}>
          <Icon name="close" size={14} /> Mark as lost
        </button>
      ) : null}

      <dl className="dr-grid">
        <div>
          <dt>Contact</dt>
          <dd>
            <button type="button" className="dr-person" onClick={() => openModal('contactDrawer', { id: contact.id })}>
              <Avatar person={contact} size={26} /> {contact.name}
            </button>
          </dd>
        </div>
        <div>
          <dt>Owner</dt>
          <dd>
            <span className="dr-person">
              <Avatar name={owner.name} hue={owner.hue} size={26} /> {owner.id === 'me' ? 'You' : owner.name}
            </span>
          </dd>
        </div>
        <div>
          <dt>Expected close</dt>
          <dd>
            {dateLong(deal.close)} <em className={cx(deal.close < now && !['won', 'lost'].includes(deal.stage) && 'late')}>{until(deal.close, now)}</em>
          </dd>
        </div>
        <div>
          <dt>Probability</dt>
          <dd>{stage.prob}%</dd>
        </div>
        <div>
          <dt>Source</dt>
          <dd>{deal.source}</dd>
        </div>
        <div>
          <dt>Last activity</dt>
          <dd>{ago(deal.at, now)}</dd>
        </div>
      </dl>

      <div className="dr-actions">
        <button type="button" className="btn outline sm" onClick={() => openModal('compose', { to: contact.id, subject: `${deal.name} — next steps` })}>
          <Icon name="mail" size={16} /> Email
        </button>
        <button type="button" className="btn outline sm" onClick={() => toast({ title: `Calling ${contact.name}…`, body: contact.phone, icon: 'phone' })}>
          <Icon name="phone" size={16} /> Call
        </button>
        <button type="button" className="btn outline sm" onClick={() => openModal('event', {})}>
          <Icon name="calendar" size={16} /> Meeting
        </button>
      </div>

      <h4 className="dr-title">Notes</h4>
      <form className="note-form" onSubmit={addNote}>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note and press Enter…" />
        <button type="submit" className="icon-btn on" aria-label="Add note" disabled={!note.trim()}>
          <Icon name="send" size={17} />
        </button>
      </form>
      <ul className="notes">
        {deal.notes.map((n) => (
          <li key={n.id}>
            <p>{n.text}</p>
            <small>
              You · {ago(n.time, now)}
            </small>
          </li>
        ))}
        {!deal.notes.length ? <li className="notes-empty">No notes yet — jot down what the customer cares about.</li> : null}
      </ul>

      {related.length ? (
        <>
          <h4 className="dr-title">Recent activity</h4>
          <ul className="mini-feed">
            {related.map((a) => (
              <li key={a.id}>
                <span className={cx('mf-ic', a.tone)}>
                  <Icon name={a.icon} size={14} />
                </span>
                <span>
                  <strong>{a.title}</strong>
                  <small>{ago(a.time, now)}</small>
                </span>
              </li>
            ))}
          </ul>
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
