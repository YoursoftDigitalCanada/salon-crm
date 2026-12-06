import { useEffect, useRef, useState } from 'react'
import Icon from '../components/Icon'
import { Card, CardHead, Chip, CountUp, Empty, Logo, Menu, PageHead, SearchInput, Segmented, Toggle } from '../components/ui'
import { useApp } from '../app/store'
import { ago, cx } from '../lib/format'
import { useNow } from '../lib/hooks'
import { copyText } from '../lib/files'
import '../styles/pages/integrations.css'

const CATEGORIES = ['All', 'Communication', 'Productivity', 'Finance', 'Marketing', 'Developer']
const T0 = Date.now()
const KEY_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'
const DELIVERIES = [
  { id: 'dl1', event: 'deal.won', status: 200, ms: 182, time: T0 - 6 * 60000 },
  { id: 'dl2', event: 'contact.created', status: 200, ms: 96, time: T0 - 22 * 60000 },
  { id: 'dl3', event: 'task.completed', status: 500, ms: 2040, time: T0 - 71 * 60000 },
  { id: 'dl4', event: 'deal.stage_changed', status: 200, ms: 141, time: T0 - 3 * 3600000 },
]
const EVENTS = ['deal.won', 'deal.stage_changed', 'contact.created', 'task.completed', 'email.replied']

/** Connect / Connected control with its own short "connecting…" state. */
function useConnect() {
  const { setIntegrations, toast, log } = useApp()
  const [busy, setBusy] = useState({})
  const timers = useRef([])
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), [])

  const connect = (app) => {
    setBusy((b) => ({ ...b, [app.id]: true }))
    timers.current.push(
      window.setTimeout(() => {
        setBusy((b) => ({ ...b, [app.id]: false }))
        setIntegrations((list) => list.map((x) => (x.id === app.id ? { ...x, connected: true, fresh: true } : x)))
        log({ type: 'system', icon: 'plug', tone: 'green', title: 'Integration connected', body: `${app.name} is now syncing` })
        toast({ title: `${app.name} connected`, body: 'First sync is running in the background', icon: 'plug' })
      }, 1200),
    )
  }
  const disconnect = (app) => {
    setIntegrations((list) => list.map((x) => (x.id === app.id ? { ...x, connected: false, fresh: false } : x)))
    toast({
      title: `${app.name} disconnected`,
      body: 'Data already synced stays in Planora',
      icon: 'plug',
      tone: 'danger',
      action: { label: 'Undo', run: () => setIntegrations((list) => list.map((x) => (x.id === app.id ? { ...x, connected: true } : x))) },
    })
  }
  return { busy, connect, disconnect }
}

function ConnectControl({ app, busy, connect, disconnect, solid = false }) {
  const { toast } = useApp()
  if (busy) {
    return (
      <button type="button" className="btn sm soft" disabled>
        <Icon name="refresh" size={14} className="spin" /> Connecting…
      </button>
    )
  }
  if (app.connected) {
    return (
      <span className="ig-on">
        <Chip tone="green" className={cx('ig-chip', app.fresh && 'fresh')}>
          <Icon name="check" size={13} stroke={2.8} /> Connected
        </Chip>
        <Menu
          icon="gear"
          label={`Manage ${app.name}`}
          size={17}
          items={[
            { label: 'Sync now', icon: 'refresh', run: () => toast({ title: `${app.name} synced`, body: 'Everything is up to date', icon: 'refresh' }) },
            { label: 'Settings', icon: 'sliders', run: () => toast({ title: `${app.name} settings`, body: 'Field mapping and sync rules', icon: 'sliders' }) },
            'divider',
            { label: 'Disconnect', icon: 'close', tone: 'danger', run: () => disconnect(app) },
          ]}
        />
      </span>
    )
  }
  return (
    <button type="button" className={cx('btn sm', solid ? 'solid' : 'accent')} onClick={() => connect(app)}>
      <Icon name="plus" size={14} stroke={2.6} /> Connect
    </button>
  )
}

/* ---------------- API & webhooks ---------------- */
function ApiCard({ d }) {
  const { toast } = useApp()
  const now = useNow(30000)
  const [key, setKey] = useState('pk_live_7f2c9a1e4b8d63f0a5c2e9b7d1f43f9a')
  const [reveal, setReveal] = useState(false)
  const [spinning, setSpinning] = useState(false)
  const [url, setUrl] = useState('https://hooks.yourcompany.com/planora')
  const [saved, setSaved] = useState(url)
  const [log, setLog] = useState(DELIVERIES)
  const timers = useRef([])
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), [])
  const masked = `${key.slice(0, 8)}${'•'.repeat(20)}${key.slice(-4)}`
  const valid = /^https:\/\/\S+\.\S+/.test(url)

  const copy = async () => {
    const ok = await copyText(key)
    toast({ title: ok ? 'API key copied' : 'Copy blocked by the browser', body: ok ? 'Keep it secret — it grants full access.' : 'Reveal the key and copy it by hand.', icon: 'copy' })
  }
  const regenerate = () => {
    setSpinning(true)
    const fresh = `pk_live_${Array.from({ length: 32 }, () => KEY_CHARS[Math.floor(Math.random() * KEY_CHARS.length)]).join('')}`
    timers.current.push(
      window.setTimeout(() => {
        setKey(fresh)
        setSpinning(false)
        setReveal(true)
        toast({ title: 'New API key generated', body: 'The old key stops working in 24 hours', icon: 'key' })
      }, 900),
    )
  }
  const test = () => {
    const ev = EVENTS[Math.floor(Math.random() * EVENTS.length)]
    setLog((l) => [{ id: `dl${Date.now()}`, event: ev, status: 200, ms: 80 + Math.floor(Math.random() * 160), time: Date.now(), fresh: true }, ...l].slice(0, 6))
    toast({ title: 'Test event delivered', body: `${ev} → 200 OK`, icon: 'send' })
  }

  return (
    <Card className="api-card" d={d}>
      <CardHead title="API & webhooks" sub="Build on Planora with a REST API and signed webhooks">
        <Chip tone="accent">
          <Icon name="shield" size={13} /> Signed
        </Chip>
      </CardHead>
      <div className="api-grid">
        <div className="api-block rv" style={{ '--i': 1 }}>
          <span className="api-label">Secret API key</span>
          <div className={cx('api-key', spinning && 'spinning')}>
            <Icon name="key" size={16} />
            <code key={key}>{reveal ? key : masked}</code>
            <button type="button" className="icon-btn sm" onClick={() => setReveal((r) => !r)} aria-label={reveal ? 'Hide key' : 'Reveal key'} data-tip={reveal ? 'Hide' : 'Reveal'}>
              <Icon name={reveal ? 'lock' : 'eye'} size={16} />
            </button>
            <button type="button" className="icon-btn sm" onClick={copy} aria-label="Copy key" data-tip="Copy">
              <Icon name="copy" size={16} />
            </button>
            <button type="button" className="icon-btn sm" onClick={regenerate} disabled={spinning} aria-label="Regenerate key" data-tip="Regenerate">
              <Icon name="refresh" size={16} className={spinning ? 'spin' : ''} />
            </button>
          </div>
          <span className="api-label">Webhook endpoint</span>
          <form
            className="api-url"
            onSubmit={(e) => {
              e.preventDefault()
              if (!valid) return
              setSaved(url)
              toast({ title: 'Webhook saved', body: url, icon: 'link' })
            }}
          >
            <input className={cx('input', !valid && 'invalid')} value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Webhook URL" spellCheck={false} />
            <button type="submit" className="btn accent" disabled={!valid || url === saved}>
              Save
            </button>
          </form>
          <p className="api-hint">
            <Icon name="info" size={14} /> Events are signed with your key — verify the <code>X-Planora-Signature</code> header.
          </p>
        </div>
        <div className="api-block rv" style={{ '--i': 2 }}>
          <div className="api-log-head">
            <span className="api-label">Recent deliveries</span>
            <button type="button" className="link-btn" onClick={test}>
              <Icon name="send" size={14} /> Send test event
            </button>
          </div>
          <ul className="api-log">
            {log.map((x, i) => (
              <li key={x.id} className={cx(x.fresh && 'fresh')} style={{ '--i': i }}>
                <Chip tone={x.status < 300 ? 'green' : 'red'} className="sm">
                  {x.status}
                </Chip>
                <code>{x.event}</code>
                <small>{x.ms} ms</small>
                <small>{ago(x.time, now)}</small>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Card>
  )
}

/* ============================================================
   Page
   ============================================================ */
export default function Integrations() {
  const { integrations, toast } = useApp()
  const { busy, connect, disconnect } = useConnect()
  const [cat, setCat] = useState('All')
  const [q, setQ] = useState('')
  const [onlyOn, setOnlyOn] = useState(false)

  const connected = integrations.filter((a) => a.connected).length
  const featured = integrations.filter((a) => a.popular).slice(0, 3)
  const term = q.trim().toLowerCase()
  const shown = integrations
    .filter((a) => cat === 'All' || a.category === cat)
    .filter((a) => !onlyOn || a.connected)
    .filter((a) => !term || a.name.toLowerCase().includes(term) || a.desc.toLowerCase().includes(term) || a.category.toLowerCase().includes(term))
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, c === 'All' ? integrations.length : integrations.filter((a) => a.category === c).length]))

  return (
    <div className="ig-page">
      <PageHead eyebrow="Connected apps" title="Integrations" sub="Plug Planora into the tools your team already uses. Data syncs both ways, in real time.">
        <span className="ig-count">
          <b>
            <CountUp value={connected} duration={700} />
          </b>
          / {integrations.length} connected
        </span>
        <button type="button" className="btn outline" onClick={() => toast({ title: 'Request received', body: 'We’ll email you when it’s ready to try', icon: 'send' })}>
          <Icon name="sparkle" size={17} /> Request integration
        </button>
      </PageHead>

      <section className="ig-featured">
        {featured.map((app, i) => (
          <Card key={app.id} className="ig-feat" d={80 + i * 80} style={{ '--lc': app.color }}>
            <span className="ig-feat-glow" aria-hidden="true" />
            <div className="ig-feat-top rv" style={{ '--i': 0 }}>
              <Logo item={app} size={54} />
              <Chip tone="amber" className="sm">
                <Icon name="star" size={11} stroke={2.4} /> Popular
              </Chip>
            </div>
            <h4 className="rv" style={{ '--i': 1 }}>
              {app.name}
            </h4>
            <p className="rv" style={{ '--i': 2 }}>
              {app.desc}
            </p>
            <div className="ig-feat-foot rv" style={{ '--i': 3 }}>
              <small>{app.category}</small>
              <ConnectControl app={app} busy={busy[app.id]} connect={connect} disconnect={disconnect} solid />
            </div>
          </Card>
        ))}
      </section>

      <div className="toolbar ig-toolbar rv" style={{ '--i': 0 }}>
        <Segmented items={CATEGORIES.map((c) => ({ value: c, label: c, count: counts[c] }))} value={cat} onChange={setCat} label="Category" />
        <span className="grow" />
        <label className="ig-only">
          <Toggle on={onlyOn} onChange={setOnlyOn} size="sm" label="Connected only" />
          Connected only
        </label>
        <SearchInput value={q} onChange={setQ} placeholder="Search apps…" />
      </div>

      {shown.length ? (
        <div className="ig-grid">
          {shown.map((app, i) => (
            <Card key={app.id} className={cx('ig', app.connected && 'on')} d={320 + i * 50} k={i} style={{ '--lc': app.color }}>
              <div className="ig-top rv" style={{ '--i': 0 }}>
                <Logo item={app} size={46} />
                {app.popular ? (
                  <span className="ig-pop" data-tip="Popular with sales teams">
                    <Icon name="star" size={13} stroke={2.2} />
                  </span>
                ) : null}
              </div>
              <h4 className="rv" style={{ '--i': 1 }}>
                {app.name}
              </h4>
              <p className="rv" style={{ '--i': 2 }}>
                {app.desc}
              </p>
              <div className="ig-foot rv" style={{ '--i': 3 }}>
                <Chip tone="muted" className="sm">
                  {app.category}
                </Chip>
                <ConnectControl app={app} busy={busy[app.id]} connect={connect} disconnect={disconnect} />
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <Card d={320}>
          <Empty
            icon="plug"
            title="No apps match"
            body={onlyOn ? 'Nothing connected in this category yet.' : 'Try a different search or category.'}
            action={
              <button
                type="button"
                className="btn sm accent"
                onClick={() => {
                  setQ('')
                  setCat('All')
                  setOnlyOn(false)
                }}
              >
                Show all apps
              </button>
            }
          />
        </Card>
      )}

      <ApiCard d={520} />
    </div>
  )
}
