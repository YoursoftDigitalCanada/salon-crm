import { useState } from 'react'
import Icon from '../../components/Icon'
import { Avatar, Card, CardHead, Chip, CountUp, Field, Progress, Ring, Segmented, Select, Toggle } from '../../components/ui'
import { useApp } from '../../app/store'
import { BILLING_HISTORY, PLANS } from '../../data/config'
import { cx, dateLong, money, num } from '../../lib/format'
import { saveFile } from '../../lib/files'
import WhatsAppAlertsCard from './WhatsAppAlertsCard'
import TelegramAlertsCard from './TelegramAlertsCard'
import PushDeviceCard from './PushDeviceCard'
import { api } from '../../lib/api'
import { useErrorText } from '../../auth/kit'

/* ============================================================
   Profile
   ============================================================ */
const HUES = [248, 200, 160, 100, 28, 0, 330, 280]

export function ProfilePanel() {
  const { user, setUser, toast, openModal } = useApp()
  const [f, setF] = useState(() => ({ ...user }))
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }))
  const emailOk = /^\S+@\S+\.\S+$/.test(f.email)
  const nameOk = f.name.trim().length > 1
  const dirty = ['first', 'name', 'email', 'role', 'phone', 'location', 'hue'].some((k) => f[k] !== user[k])

  const save = (e) => {
    e.preventDefault()
    if (!emailOk || !nameOk) return
    const next = { ...f, name: f.name.trim(), first: f.first.trim() || f.name.trim().split(' ')[0] }
    setUser(next)
    setF(next)
    toast({ title: 'Profile saved', body: 'Your changes are live across Salon CRM', icon: 'user' })
  }

  return (
    <>
      <Card className="st-card" d={120}>
        <CardHead title="Profile" sub="How you appear to teammates and customers" />
        <form className="st-profile" onSubmit={save}>
          <div className="st-avatar rv" style={{ '--i': 1 }}>
            <Avatar name={f.name || 'You'} hue={f.hue} size={104} />
            <span className="st-avatar-label">Avatar colour</span>
            <div className="st-hues">
              {HUES.map((h) => (
                <button key={h} type="button" className={cx('st-hue', f.hue === h && 'on')} style={{ '--h': h }} onClick={() => setF((s) => ({ ...s, hue: h }))} aria-label={`Hue ${h}`} aria-pressed={f.hue === h} />
              ))}
            </div>
            <input className="st-range" type="range" min="0" max="359" value={f.hue} onChange={(e) => setF((s) => ({ ...s, hue: Number(e.target.value) }))} aria-label="Avatar hue" />
          </div>
          <div className="form st-fields rv" style={{ '--i': 2 }}>
            <div className="field-row">
              <Field label="First name">
                <input className="input" value={f.first} onChange={set('first')} />
              </Field>
              <Field label="Full name">
                <input className={cx('input', !nameOk && 'invalid')} value={f.name} onChange={set('name')} />
              </Field>
            </div>
            <div className="field-row">
              <Field label="Email" hint={!emailOk ? 'Enter a valid email address' : null}>
                <input className={cx('input', !emailOk && 'invalid')} type="email" value={f.email} onChange={set('email')} />
              </Field>
              <Field label="Job title">
                <input className="input" value={f.role} onChange={set('role')} />
              </Field>
            </div>
            <div className="field-row">
              <Field label="Phone">
                <input className="input" value={f.phone} onChange={set('phone')} />
              </Field>
              <Field label="Location">
                <input className="input" value={f.location} onChange={set('location')} />
              </Field>
            </div>
            <div className="st-actions">
              <button type="button" className="btn ghost" disabled={!dirty} onClick={() => setF({ ...user })}>
                Reset
              </button>
              <button type="submit" className="btn accent" disabled={!dirty || !emailOk || !nameOk}>
                <Icon name="check" size={16} stroke={2.4} /> Save changes
              </button>
            </div>
          </div>
        </form>
      </Card>

      <Card className="st-card st-danger" d={200}>
        <CardHead title="Session & account" sub="Signed in on this browser" />
        <div className="st-row rv" style={{ '--i': 1 }}>
          <span className="st-row-ic">
            <Icon name="logout" size={18} />
          </span>
          <div>
            <strong>Log out</strong>
            <small>End your session on this device.</small>
          </div>
          <button type="button" className="btn soft" onClick={() => openModal('logout')}>
            Log out
          </button>
        </div>
        <div className="st-row rv" style={{ '--i': 2 }}>
          <span className="st-row-ic red">
            <Icon name="trash" size={18} />
          </span>
          <div>
            <strong>Delete workspace</strong>
            <small>Permanently remove every deal, contact and file.</small>
          </div>
          <button type="button" className="btn danger" onClick={() => toast({ title: 'Not in the demo', body: 'The demo workspace can’t be deleted', icon: 'lock', tone: 'danger' })}>
            Delete
          </button>
        </div>
      </Card>
    </>
  )
}

/* ============================================================
   Appearance
   ============================================================ */
const THEMES = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'system', label: 'System', icon: 'monitor' },
]
const ACCENTS = [
  { id: 'violet', label: 'Violet', hex: '#6c63f0' },
  { id: 'blue', label: 'Blue', hex: '#3d7bf5' },
  { id: 'teal', label: 'Teal', hex: '#12a39b' },
  { id: 'rose', label: 'Rose', hex: '#e5487f' },
  { id: 'orange', label: 'Orange', hex: '#f0743a' },
]

function ThemePreview({ kind }) {
  return (
    <span className={cx('tp', kind)} aria-hidden="true">
      <i className="tp-band" />
      <span className="tp-body">
        <i className="tp-line w60" />
        <span className="tp-cards">
          <i />
          <i />
          <i />
        </span>
        <i className="tp-chart" />
      </span>
    </span>
  )
}

export function AppearancePanel() {
  const { prefs, updatePrefs, replayIntro, toast } = useApp()
  const [demo, setDemo] = useState(true)
  const rows = [
    { key: 'reduced', icon: 'pause', title: 'Reduce motion', body: 'Turn off entrance animations, count-ups and chart draw-ins.' },
    { key: 'live', icon: 'bolt', title: 'Live data', body: 'Let KPIs tick and new activity arrive while you work.' },
    { key: 'compact', icon: 'rows', title: 'Compact density', body: 'Tighter spacing so more fits on screen.' },
  ]
  return (
    <>
      <Card className="st-card" d={120}>
        <CardHead title="Theme" sub="Pick how Salon CRM looks on this device" />
        <div className="st-themes">
          {THEMES.map((t, i) => (
            <button key={t.value} type="button" className={cx('st-theme', prefs.theme === t.value && 'on')} onClick={() => updatePrefs({ theme: t.value })} style={{ '--i': i }} aria-pressed={prefs.theme === t.value}>
              <ThemePreview kind={t.value} />
              <span className="st-theme-label">
                <Icon name={t.icon} size={16} /> {t.label}
                <span className="st-tick">
                  <Icon name="check" size={12} stroke={3} />
                </span>
              </span>
            </button>
          ))}
        </div>
      </Card>

      <Card className="st-card" d={200}>
        <CardHead title="Accent colour" sub="Used for buttons, charts, the side band and highlights" />
        <div className="st-accents rv" style={{ '--i': 1 }}>
          {ACCENTS.map((a) => (
            <button key={a.id} type="button" className={cx('st-swatch', prefs.accent === a.id && 'on')} style={{ '--sw': a.hex }} onClick={() => updatePrefs({ accent: a.id })} aria-pressed={prefs.accent === a.id}>
              <span>
                <Icon name="check" size={16} stroke={3} />
              </span>
              {a.label}
            </button>
          ))}
        </div>
        <div className="st-preview rv" style={{ '--i': 2 }}>
          <span className="eyebrow">Live preview</span>
          <div className="st-preview-row">
            <button type="button" className="btn accent sm">
              <Icon name="plus" size={14} stroke={2.6} /> Primary
            </button>
            <Chip tone="accent" dot>
              Proposal
            </Chip>
            <Toggle on={demo} onChange={setDemo} size="sm" label="Preview toggle" />
            <span className="st-preview-prog">
              <Progress value={64} />
            </span>
            <Ring value={0.72} size={42} stroke={5}>
              <small className="st-ring-txt">72%</small>
            </Ring>
          </div>
        </div>
      </Card>

      <Card className="st-card" d={280}>
        <CardHead title="Motion & data" sub="Fine-tune how lively the dashboard feels" />
        {rows.map((r, i) => (
          <div key={r.key} className="st-row rv" style={{ '--i': i + 1 }}>
            <span className="st-row-ic">
              <Icon name={r.icon} size={18} />
            </span>
            <div>
              <strong>{r.title}</strong>
              <small>{r.body}</small>
            </div>
            <Toggle
              on={!!prefs[r.key]}
              label={r.title}
              onChange={(on) => {
                updatePrefs({ [r.key]: on })
                toast({ title: `${r.title} ${on ? 'on' : 'off'}`, icon: r.icon })
              }}
            />
          </div>
        ))}
        <div className="st-row rv" style={{ '--i': 4 }}>
          <span className="st-row-ic">
            <Icon name="replay" size={18} />
          </span>
          <div>
            <strong>Intro animation</strong>
            <small>Watch the dashboard assemble itself again.</small>
          </div>
          <button type="button" className="btn soft" onClick={replayIntro}>
            <Icon name="play" size={14} /> Replay intro
          </button>
        </div>
      </Card>
    </>
  )
}

/* ============================================================
   Notifications
   ============================================================ */
const GROUPS = [
  {
    id: 'email',
    title: 'Email',
    icon: 'mail',
    items: [
      { id: 'dealUpdates', title: 'Deal updates', body: 'Stage changes and wins on deals you own', on: true },
      { id: 'weekly', title: 'Weekly summary', body: 'Pipeline and activity recap every Monday', on: true },
      { id: 'news', title: 'Product news', body: 'New features and tips from the Salon CRM team', on: false },
    ],
  },
  {
    id: 'push',
    title: 'Push',
    icon: 'bell',
    items: [
      { id: 'mentions', title: 'Mentions', body: 'When a teammate @mentions you', on: true },
      { id: 'reminders', title: 'Task reminders', body: '30 minutes before a task is due', on: true },
      { id: 'meetings', title: 'Meeting starts', body: '5 minutes before a meeting', on: false },
    ],
  },
  {
    id: 'inapp',
    title: 'In-app',
    icon: 'grid',
    items: [
      { id: 'leads', title: 'New leads', body: 'A badge when a lead is assigned to you', on: true },
      { id: 'workflows', title: 'Workflow runs', body: 'A note whenever an automation finishes', on: false },
      { id: 'integrations', title: 'Integration alerts', body: 'Sync errors and expiring connections', on: true },
    ],
  },
]

export function NotificationsPanel() {
  const { toast } = useApp()
  const errorText = useErrorText()
  const [on, setOn] = useState(() => Object.fromEntries(GROUPS.flatMap((g) => g.items.map((it) => [it.id, it.on]))))
  const [quiet, setQuiet] = useState('22-07')
  const total = Object.values(on).filter(Boolean).length
  /* a real notice to me (POST /push/test): the bell, and a push on every device I turned it on for */
  const test = () =>
    api('/push/test', { method: 'POST' }).then(
      () => toast({ title: 'Test notification sent', body: 'Check the bell in the top bar', icon: 'bell' }),
      (err) => toast({ title: 'Test notification failed', body: errorText(err), icon: 'info', tone: 'danger' }),
    )
  return (
    <>
      <PushDeviceCard />
      <WhatsAppAlertsCard />
      <TelegramAlertsCard />
      <Card className="st-card" d={120}>
        <CardHead title="Notifications" sub={`${total} of ${Object.keys(on).length} alerts on`}>
          <button type="button" className="btn outline sm" onClick={test}>
            <Icon name="send" size={14} /> Send test
          </button>
        </CardHead>
        <div className="st-groups">
          {GROUPS.map((g, gi) => (
            <section key={g.id} className="st-group rv" style={{ '--i': gi + 1 }}>
              <h5>
                <Icon name={g.icon} size={16} /> {g.title}
              </h5>
              {g.items.map((it) => (
                <div key={it.id} className="st-row slim">
                  <div>
                    <strong>{it.title}</strong>
                    <small>{it.body}</small>
                  </div>
                  <Toggle on={on[it.id]} onChange={(v) => setOn((s) => ({ ...s, [it.id]: v }))} label={it.title} />
                </div>
              ))}
            </section>
          ))}
        </div>
      </Card>
      <Card className="st-card" d={200}>
        <CardHead title="Quiet hours" sub="Pause push notifications while you’re off the clock" />
        <div className="st-row rv" style={{ '--i': 1 }}>
          <span className="st-row-ic">
            <Icon name="moon" size={18} />
          </span>
          <div>
            <strong>Do not disturb</strong>
            <small>{quiet === 'off' ? 'Notifications arrive any time.' : 'Mentions from your manager still come through.'}</small>
          </div>
          <Select
            value={quiet}
            onChange={setQuiet}
            align="end"
            options={[
              { value: 'off', label: 'Off' },
              { value: '22-07', label: '10 PM – 7 AM' },
              { value: '20-08', label: '8 PM – 8 AM' },
              { value: 'weekend', label: 'Weekends' },
            ]}
          />
        </div>
      </Card>
    </>
  )
}

/* ============================================================
   Team
   ============================================================ */
const ROLE_OPTIONS = ['Admin', 'Manager', 'Member'].map((r) => ({ value: r, label: r }))

export function TeamPanel() {
  const { team, setTeam, openModal, toast } = useApp()
  const [roles, setRoles] = useState({})
  const [invites, setInvites] = useState([])
  const SEATS = 10
  const used = team.length + invites.length

  const remove = (m) => {
    const at = team.findIndex((x) => x.id === m.id)
    setTeam((list) => list.filter((x) => x.id !== m.id))
    toast({ title: `${m.name} removed`, body: 'Their deals stay assigned for now', icon: 'trash', tone: 'danger', action: { label: 'Undo', run: () => setTeam((list) => [...list.slice(0, at), m, ...list.slice(at)]) } })
  }

  return (
    <>
      <Card className="st-card" d={120}>
        <CardHead title="Team members" sub={`${team.length} people in your workspace`}>
          <button type="button" className="btn accent sm" onClick={() => openModal('invite')}>
            <Icon name="userPlus" size={15} /> Invite
          </button>
        </CardHead>
        <div className="table-wrap">
          <table className="table st-team">
            <thead>
              <tr>
                <th>Member</th>
                <th>Role</th>
                <th>Quota attainment</th>
                <th>Status</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {team.map((m, i) => {
                const pct = (m.quota ? Math.round((m.won / m.quota) * 100) : 0)
                return (
                  <tr key={m.id} style={{ '--i': i }}>
                    <td>
                      <span className="person">
                        <Avatar name={m.name} hue={m.hue} size={36} online={m.online} />
                        <span>
                          <strong>
                            {m.name}
                            {m.id === 'me' ? <em className="st-you">You</em> : null}
                          </strong>
                          <small>{m.email}</small>
                        </span>
                      </span>
                    </td>
                    <td>
                      {m.id === 'me' ? (
                        <Chip tone="accent">
                          <Icon name="crown" size={12} /> Owner
                        </Chip>
                      ) : (
                        <Select
                          value={roles[m.id] ?? 'Member'}
                          options={ROLE_OPTIONS}
                          onChange={(v) => {
                            setRoles((r) => ({ ...r, [m.id]: v }))
                            toast({ title: 'Role updated', body: `${m.name} is now ${v === 'Admin' ? 'an' : 'a'} ${v}`, icon: 'shield' })
                          }}
                          className="st-role"
                        />
                      )}
                    </td>
                    <td>
                      <span className="st-quota">
                        <Progress value={pct} color={pct >= 90 ? 'var(--green)' : pct >= 70 ? 'var(--accent)' : 'var(--amber)'} thin />
                        <b>{pct}%</b>
                      </span>
                    </td>
                    <td>
                      <Chip tone={m.online ? 'green' : 'muted'} dot className="sm">
                        {m.online ? 'Online' : 'Away'}
                      </Chip>
                    </td>
                    <td className="st-td-act">
                      {m.id !== 'me' ? (
                        <button type="button" className="icon-btn sm st-del" onClick={() => remove(m)} aria-label={`Remove ${m.name}`} data-tip="Remove">
                          <Icon name="trash" size={16} />
                        </button>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="st-two">
        <Card className="st-card" d={200}>
          <CardHead title="Seats" sub="Billed per active member" />
          <div className="st-seats rv" style={{ '--i': 1 }}>
            <Ring value={used / SEATS} size={86} stroke={9}>
              <strong>
                <CountUp value={used} />
                <small>/{SEATS}</small>
              </strong>
            </Ring>
            <p>
              <b>
                {SEATS - used} seat{SEATS - used === 1 ? '' : 's'}
              </b>{' '}
              left on your plan. Pending invites hold a seat until they’re accepted or revoked.
            </p>
          </div>
        </Card>
        <Card className="st-card" d={280}>
          <CardHead title="Pending invites" sub={invites.length ? `${invites.length} waiting to join` : 'Everyone has joined'} />
          {invites.length ? (
            <ul className="st-invites">
              {invites.map((inv, i) => (
                <li key={inv.email} className="rv" style={{ '--i': i + 1 }}>
                  <span className="st-row-ic">
                    <Icon name="mail" size={16} />
                  </span>
                  <span>
                    <strong>{inv.email}</strong>
                    <small>{inv.role}</small>
                  </span>
                  <button type="button" className="link-btn" onClick={() => toast({ title: 'Invite resent', body: inv.email, icon: 'send' })}>
                    Resend
                  </button>
                  <button
                    type="button"
                    className="link-btn st-revoke"
                    onClick={() => {
                      setInvites((l) => l.filter((x) => x.email !== inv.email))
                      toast({ title: 'Invite revoked', body: inv.email, icon: 'close', action: { label: 'Undo', run: () => setInvites((l) => [...l, inv]) } })
                    }}
                  >
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted st-none">No pending invites.</p>
          )}
        </Card>
      </div>
    </>
  )
}

/* ============================================================
   Billing
   ============================================================ */
export function BillingPanel() {
  const { premium, openModal, contacts, workflows, team, toast } = useApp()
  const [cycle, setCycle] = useState('yearly')
  const pro = PLANS.find((p) => p.id === 'pro')
  const plan = premium ? pro : PLANS[0]
  const limits = premium ? { contacts: 25000, workflows: null } : { contacts: 500, workflows: 5 }
  const meters = [
    { label: 'Contacts', icon: 'users', used: contacts.length, max: limits.contacts },
    { label: 'Workflows', icon: 'workflow', used: workflows.length, max: limits.workflows },
    { label: 'Seats', icon: 'user', used: team.length, max: 10 },
    { label: 'File storage', icon: 'layers', used: 3.2, max: 10, unit: 'GB' },
  ]
  const price = premium ? (cycle === 'yearly' ? pro.yearly : pro.monthly) : 0

  const download = (inv) => {
    const lines = [
      'PLANORA INC. — RECEIPT',
      '',
      `Invoice:   ${inv.id}`,
      `Date:      ${dateLong(inv.date)}`,
      `Plan:      Pro (yearly) · ${team.length} seats`,
      `Amount:    ${money(inv.amount)}`,
      `Status:    Paid — card ending 4242`,
      '',
      'Thank you for your business.',
    ]
    saveFile(`${inv.id}.txt`, lines.join('\n'))
    toast({ title: 'Receipt downloaded', body: `${inv.id}.txt`, icon: 'download' })
  }

  return (
    <>
      <div className="st-two st-billing-top">
        <Card className={cx('st-card st-plan', premium && 'pro')} d={120}>
          <span className="st-plan-glow" aria-hidden="true" />
          <div className="st-plan-head rv" style={{ '--i': 0 }}>
            <span className="eyebrow">Current plan</span>
            {premium ? (
              <Segmented
                size="sm"
                className="round"
                items={[
                  { value: 'monthly', label: 'Monthly' },
                  { value: 'yearly', label: 'Yearly' },
                ]}
                value={cycle}
                onChange={setCycle}
              />
            ) : null}
          </div>
          <h3 className="rv" style={{ '--i': 1 }}>
            {plan.name}
            {premium ? <Icon name="crown" size={20} /> : null}
          </h3>
          <p className="st-plan-price rv" style={{ '--i': 2 }}>
            <strong>
              $<CountUp value={price} duration={700} />
            </strong>
            <span>{premium ? '/ seat / month' : 'free forever'}</span>
          </p>
          <ul className="st-plan-feat rv" style={{ '--i': 3 }}>
            {plan.features.slice(0, 4).map((f) => (
              <li key={f}>
                <Icon name="check" size={14} stroke={2.6} /> {f}
              </li>
            ))}
          </ul>
          <div className="st-plan-foot rv" style={{ '--i': 4 }}>
            <button type="button" className={cx('btn', premium ? 'on-accent' : 'accent')} onClick={() => openModal('upgrade')}>
              <Icon name={premium ? 'sliders' : 'crown'} size={16} /> {premium ? 'Change plan' : 'Upgrade to Pro'}
            </button>
            <small>{premium ? 'Renews on 1 Dec · cancel any time' : 'Unlock workflows, forecasting and more'}</small>
          </div>
        </Card>

        <Card className="st-card" d={200}>
          <CardHead title="Payment method" sub="Charged on the 1st of each month" />
          <div className="st-cc rv" style={{ '--i': 1 }}>
            <span className="st-cc-chip" />
            <span className="st-cc-num">•••• •••• •••• 4242</span>
            <span className="st-cc-foot">
              <span>
                <small>Card holder</small>
                James Carter
              </span>
              <span>
                <small>Expires</small>
                08/28
              </span>
              <span className="st-cc-brand">
                <i />
                <i />
              </span>
            </span>
          </div>
          <div className="st-actions rv" style={{ '--i': 2 }}>
            <button type="button" className="btn soft sm" onClick={() => toast({ title: 'Secure form opened', body: 'Card details never touch our servers', icon: 'shield' })}>
              <Icon name="pencil" size={14} /> Update card
            </button>
          </div>
        </Card>
      </div>

      <Card className="st-card" d={280}>
        <CardHead title="Usage" sub="Resets on the 1st of each month" />
        <div className="st-meters">
          {meters.map((m, i) => {
            const pct = m.max ? (m.used / m.max) * 100 : 8
            const over = m.max && m.used > m.max
            return (
              <div key={m.label} className={cx('st-meter rv', over && 'over')} style={{ '--i': i + 1 }}>
                <div className="st-meter-top">
                  <span className="st-row-ic">
                    <Icon name={m.icon} size={16} />
                  </span>
                  <strong>{m.label}</strong>
                  <span className="st-meter-val">
                    <CountUp value={m.used} format={(n) => (m.unit ? `${n.toFixed(1)} ${m.unit}` : num(Math.round(n)))} delay={300 + i * 80} /> / {m.max ? `${num(m.max)}${m.unit ? ` ${m.unit}` : ''}` : '∞'}
                  </span>
                </div>
                <Progress value={Math.min(100, pct)} color={over || pct > 90 ? 'var(--red)' : pct > 70 ? 'var(--amber)' : 'var(--accent)'} />
                {over ? (
                  <button type="button" className="st-over" onClick={() => openModal('upgrade')}>
                    Over the Starter limit — upgrade for unlimited <Icon name="arrowRight" size={13} />
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      </Card>

      <Card className="st-card" d={360}>
        <CardHead title="Invoices" sub="Download receipts for your records" />
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Date</th>
                <th>Amount</th>
                <th>Status</th>
                <th aria-label="Download" />
              </tr>
            </thead>
            <tbody>
              {BILLING_HISTORY.map((inv, i) => (
                <tr key={inv.id} style={{ '--i': i }}>
                  <td>
                    <span className="st-inv">
                      <span className="st-row-ic">
                        <Icon name="receipt" size={16} />
                      </span>
                      <b>{inv.id}</b>
                    </span>
                  </td>
                  <td>{dateLong(inv.date)}</td>
                  <td>
                    <b>{money(inv.amount)}</b>
                  </td>
                  <td>
                    <Chip tone="green" dot className="sm">
                      Paid
                    </Chip>
                  </td>
                  <td className="st-td-act">
                    <button type="button" className="link-btn" onClick={() => download(inv)}>
                      <Icon name="download" size={15} /> Download
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  )
}
