import { useState } from 'react'
import Icon from '../components/Icon'
import { CountUp, Field, Kbd, Modal, Segmented } from '../components/ui'
import { useApp } from '../app/store'
import { PLANS } from '../data/seed'
import { ampm, cx, fromIsoDay, isoDay, minutesOf, weekdayDate } from '../lib/format'

/* ---------------- Upgrade ---------------- */
export function UpgradeModal({ open, onClose }) {
  const { upgrade, premium } = useApp()
  const [cycle, setCycle] = useState('yearly')
  const [busy, setBusy] = useState(null)
  const choose = (p) => {
    if (p.id === 'starter') return onClose()
    setBusy(p.id)
    window.setTimeout(() => {
      upgrade(p.name)
      onClose()
    }, 900)
  }
  return (
    <Modal open={open} onClose={onClose} title={premium ? 'Your plan' : 'Go premium'} sub="Pick the plan that fits your team. Cancel any time." icon="crown" width={860} className="upgrade">
      <div className="up-cycle">
        <Segmented
          className="round"
          items={[
            { value: 'monthly', label: 'Monthly' },
            { value: 'yearly', label: 'Yearly' },
          ]}
          value={cycle}
          onChange={setCycle}
        />
        <span className="chip green">Save 20% yearly</span>
      </div>
      <div className="plans">
        {PLANS.map((p, i) => {
          const price = cycle === 'yearly' ? p.yearly : p.monthly
          return (
            <article key={p.id} className={cx('plan', p.best && 'best')} style={{ '--i': i }}>
              {p.best ? <span className="plan-flag">Most popular</span> : null}
              <h4>{p.name}</h4>
              <p className="plan-blurb">{p.blurb}</p>
              <div className="plan-price">
                <strong>
                  $<CountUp value={price} duration={700} />
                </strong>
                <span>/ seat / mo</span>
              </div>
              <ul>
                {p.features.map((f) => (
                  <li key={f}>
                    <Icon name="check" size={15} stroke={2.6} />
                    {f}
                  </li>
                ))}
              </ul>
              <button type="button" className={cx('btn block', p.best ? 'accent' : 'soft')} onClick={() => choose(p)} disabled={busy != null || (premium && p.id !== 'starter')}>
                {busy === p.id ? <Icon name="refresh" size={16} className="spin" /> : null}
                {p.id === 'starter' ? 'Current basics' : premium ? 'Active' : busy === p.id ? 'Upgrading…' : `Choose ${p.name}`}
              </button>
            </article>
          )
        })}
      </div>
    </Modal>
  )
}

/* ---------------- Reschedule (board meeting card) ---------------- */
export function RescheduleModal({ open, onClose, eventId }) {
  const { events, updateEvent, setMeeting, toast } = useApp()
  const ev = events.find((e) => e.id === eventId)
  const [date, setDate] = useState(ev?.date ?? isoDay(new Date()))
  const [start, setStart] = useState(ev?.start ?? '16:00')
  const len = ev ? minutesOf(ev.end) - minutesOf(ev.start) : 60
  const endOf = (s) => {
    const m = minutesOf(s) + len
    return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  }
  const SLOTS = ['09:00', '10:30', '13:00', '14:30', '16:00', '17:30']
  const save = () => {
    updateEvent(eventId, { date, start, end: endOf(start) })
    setMeeting((m) => ({ ...m, status: 'pending' }))
    toast({ title: 'Meeting rescheduled', body: `${weekdayDate(fromIsoDay(date))} at ${ampm(start)}`, icon: 'calendar' })
    onClose()
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Reschedule meeting"
      sub={ev ? `${ev.title} · ${ev.location}` : ''}
      icon="clock"
      width={480}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn accent" onClick={save}>
            <Icon name="check" size={17} stroke={2.4} /> Save new time
          </button>
        </>
      }
    >
      <div className="form">
        <Field label="Date">
          <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Suggested times">
          <div className="slots">
            {SLOTS.map((s, i) => (
              <button key={s} type="button" className={cx('slot', start === s && 'on')} onClick={() => setStart(s)} style={{ '--i': i }}>
                {ampm(s)}
              </button>
            ))}
          </div>
        </Field>
        <Field label="Or pick a time">
          <input className="input" type="time" value={start} onChange={(e) => setStart(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}

/* ---------------- Log out ---------------- */
export function LogoutModal({ open, onClose }) {
  const { signOut } = useApp()
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Log out of Planora?"
      sub="You’ll need to sign in again to see your pipeline."
      icon="logout"
      width={420}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Stay
          </button>
          <button type="button" className="btn danger" onClick={signOut}>
            <Icon name="logout" size={17} /> Log out
          </button>
        </>
      }
    />
  )
}

/* ---------------- Keyboard shortcuts ---------------- */
const KEYS = [
  [['⌘', 'K'], 'Search and commands'],
  [['/'], 'Open search'],
  [['?'], 'Show this list'],
  [['Esc'], 'Close any dialog'],
  [['↑', '↓'], 'Move in search results'],
  [['↵'], 'Open the selected result'],
]
export function ShortcutsModal({ open, onClose }) {
  return (
    <Modal open={open} onClose={onClose} title="Keyboard shortcuts" sub="Work faster without the mouse" icon="keyboard" width={440}>
      <ul className="keys">
        {KEYS.map(([k, label], i) => (
          <li key={label} style={{ '--i': i }}>
            <span>{label}</span>
            <span className="keys-k">
              {k.map((x) => (
                <Kbd key={x}>{x}</Kbd>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </Modal>
  )
}
