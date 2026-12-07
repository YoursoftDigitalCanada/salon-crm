import { useEffect, useRef, useState } from 'react'
import Icon from '../components/Icon'
import { Card, Chip, CountUp, Empty, Field, Menu, Modal, PageHead, Ring, SearchInput, Segmented, Toggle } from '../components/ui'
import { useApp } from '../app/store'
import { WORKFLOW_ACTIONS, WORKFLOW_TRIGGERS } from '../data/config'
import { ago, cx, num, sum, uid } from '../lib/format'
import { useNow } from '../lib/hooks'
import '../styles/pages/workflows.css'

const FREE_LIMIT = 5
const MINUTES_PER_RUN = 3

const CATEGORY_OF = {
  'Lead created': 'Leads',
  'Deal moved to Won': 'Deals',
  'Meeting booked': 'Meetings',
  'Email replied': 'Leads',
  'No activity for 14 days': 'Deals',
  'Health score below 40': 'Customers',
}

const act = (label) => WORKFLOW_ACTIONS.find((a) => a.label === label)
const trig = (label) => WORKFLOW_TRIGGERS.find((t) => t.label === label)

const TEMPLATES = [
  { id: 'tp1', name: 'Welcome new leads', blurb: 'Say hello and route every new lead to a rep.', trigger: trig('Lead created'), steps: [act('Send email'), act('Assign to rep'), act('Add tag')], tone: 'accent' },
  { id: 'tp2', name: 'Celebrate every win', blurb: 'Cheer the team and kick off onboarding.', trigger: trig('Deal moved to Won'), steps: [act('Post to team chat'), act('Create task'), act('Send email')], tone: 'green' },
  { id: 'tp3', name: 'Revive stale deals', blurb: 'Nudge owners when a deal goes quiet.', trigger: trig('No activity for 14 days'), steps: [act('Notify owner'), act('Create task')], tone: 'amber' },
  { id: 'tp4', name: 'Follow up on replies', blurb: 'Turn every reply into a next step.', trigger: trig('Email replied'), steps: [act('Create task'), act('Notify owner'), act('Add tag')], tone: 'pink' },
]

/* ---------------- the trigger → steps row ---------------- */
function Flow({ trigger, steps, step = -1, compact = false, bare = false }) {
  const nodes = [{ ...trigger, kind: 'trigger' }, ...steps.map((s) => ({ ...s, kind: 'step' }))]
  return (
    <div className={cx('flow', compact && 'compact', bare && 'bare')}>
      {nodes.map((n, i) => (
        <div key={`${n.label}-${i}`} className="flow-seg" style={{ '--i': i }}>
          {i > 0 ? (
            <i className={cx('flow-link', step >= i && 'lit')}>
              <b />
            </i>
          ) : null}
          <div className={cx('flow-node', n.kind, step > i && 'done', step === i && 'active')}>
            <span className="flow-ic">
              <Icon name={step > i ? 'check' : n.icon} size={compact ? 15 : 17} stroke={step > i ? 2.6 : 1.9} />
            </span>
            {bare ? null : <small>{n.label}</small>}
          </div>
        </div>
      ))}
    </div>
  )
}

/* ---------------- one workflow card ---------------- */
function WorkflowCard({ w, d, k, onDelete, onDuplicate }) {
  const { setWorkflows, toast, log } = useApp()
  const now = useNow(30000)
  const [step, setStep] = useState(-1)
  const timers = useRef([])
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), [])
  const running = step >= 0
  const total = w.steps.length + 1

  const toggle = (on) => {
    setWorkflows((list) => list.map((x) => (x.id === w.id ? { ...x, enabled: on } : x)))
    log({ type: 'system', icon: 'bolt', tone: on ? 'green' : 'amber', title: on ? 'Workflow turned on' : 'Workflow paused', body: w.name })
    toast({ title: on ? 'Workflow is live' : 'Workflow paused', body: w.name, icon: on ? 'play' : 'pause' })
  }

  const run = () => {
    if (running) return
    timers.current.forEach((t) => window.clearTimeout(t))
    timers.current = []
    setStep(0)
    for (let i = 1; i <= total; i++) {
      timers.current.push(window.setTimeout(() => setStep(i), i * 520))
    }
    timers.current.push(
      window.setTimeout(() => {
        setStep(-1)
        setWorkflows((list) => list.map((x) => (x.id === w.id ? { ...x, runs: x.runs + 1, last: Date.now() } : x)))
        log({ type: 'system', icon: 'bolt', tone: 'accent', title: 'Workflow ran', body: `“${w.name}” finished ${w.steps.length} step${w.steps.length === 1 ? '' : 's'}` })
        toast({ title: 'Workflow ran', body: `${w.name} · all ${w.steps.length} steps passed`, icon: 'bolt' })
      }, total * 520 + 650),
    )
  }

  return (
    <Card className={cx('wf', !w.enabled && 'off', running && 'running')} d={d} k={k}>
      <header className="wf-head rv" style={{ '--i': 0 }}>
        <span className="wf-ic">
          <Icon name={w.trigger.icon} size={19} />
        </span>
        <div className="wf-title">
          <h4>{w.name}</h4>
          <span className="wf-sub">
            <Chip tone="muted" className="sm">
              {w.category}
            </Chip>
            <span>{running ? 'Running now…' : `Last run ${ago(w.last, now).toLowerCase()}`}</span>
          </span>
        </div>
        <Toggle on={w.enabled} onChange={toggle} label={`${w.enabled ? 'Pause' : 'Enable'} ${w.name}`} />
        <Menu
          items={[
            { label: w.enabled ? 'Run now' : 'Test run', icon: 'play', run },
            { label: 'Duplicate', icon: 'copy', run: () => onDuplicate(w) },
            'divider',
            { label: 'Delete', icon: 'trash', tone: 'danger', run: () => onDelete(w) },
          ]}
        />
      </header>

      <div className="rv" style={{ '--i': 1 }}>
        <Flow trigger={w.trigger} steps={w.steps} step={step} />
      </div>

      <footer className="wf-foot rv" style={{ '--i': 2 }}>
        <span className="wf-stat">
          <b>
            <CountUp value={w.runs} duration={900} />
          </b>
          runs
        </span>
        <span className="wf-rate">
          <Ring value={w.success / 100} size={30} stroke={4} color={w.success >= 97 ? 'var(--green)' : 'var(--amber)'} />
          <b>{w.success}%</b> success
        </span>
        <button type="button" className={cx('btn sm', running ? 'soft' : 'outline')} onClick={run} disabled={running}>
          <Icon name={running ? 'refresh' : 'play'} size={14} className={running ? 'spin' : ''} />
          {running ? `Step ${Math.min(step + 1, total)} of ${total}` : w.enabled ? 'Run now' : 'Test run'}
        </button>
      </footer>
      {running ? <i className="wf-bar" style={{ transform: `scaleX(${Math.min(1, (step + 1) / (total + 1))})` }} /> : null}
    </Card>
  )
}

/* ---------------- builder dialog ---------------- */
function Builder({ open, onClose, init, locked }) {
  const { setWorkflows, toast, log, openModal } = useApp()
  const [name, setName] = useState(init?.name ?? '')
  const [trigger, setTrigger] = useState(init?.trigger?.label ?? WORKFLOW_TRIGGERS[0].label)
  const [steps, setSteps] = useState(() => (init?.steps ?? [act('Send email')]).map((s) => ({ ...s, key: uid() })))
  const [tried, setTried] = useState(false)
  const t = trig(trigger)
  const full = steps.length >= 4

  const save = () => {
    if (!name.trim() || !steps.length) {
      setTried(true)
      return
    }
    if (locked) {
      openModal('upgrade')
      return
    }
    const row = {
      id: `w${uid()}`,
      name: name.trim(),
      category: CATEGORY_OF[trigger] ?? 'General',
      trigger: t,
      steps: steps.map(({ icon, label }) => ({ icon, label })),
      enabled: true,
      runs: 0,
      success: 100,
      last: Date.now(),
    }
    setWorkflows((list) => [row, ...list])
    log({ type: 'system', icon: 'bolt', tone: 'accent', title: 'Workflow created', body: row.name })
    toast({ title: 'Workflow created', body: `${row.name} is live`, icon: 'bolt' })
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={init?.name ? 'Customise template' : 'Create workflow'}
      sub="When something happens, do these steps automatically"
      icon="workflow"
      width={660}
      className="wf-builder"
      footer={
        <>
          {locked ? (
            <span className="wb-lock">
              <Icon name="lock" size={14} /> Starter includes {FREE_LIMIT} workflows
            </span>
          ) : null}
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn accent" onClick={save}>
            <Icon name={locked ? 'crown' : 'check'} size={16} stroke={2.2} /> {locked ? 'Upgrade to save' : 'Save workflow'}
          </button>
        </>
      }
    >
      <div className="form">
        <Field label="Name">
          <input className={cx('input', tried && !name.trim() && 'invalid')} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Welcome new leads" autoFocus maxLength={40} />
        </Field>
        <Field label="When this happens">
          <div className="wb-triggers">
            {WORKFLOW_TRIGGERS.map((tr, i) => (
              <button key={tr.label} type="button" className={cx('wb-trigger', trigger === tr.label && 'on')} onClick={() => setTrigger(tr.label)} style={{ '--i': i }} aria-pressed={trigger === tr.label}>
                <span>
                  <Icon name={tr.icon} size={17} />
                </span>
                {tr.label}
              </button>
            ))}
          </div>
        </Field>
        <Field label={`Then do this (${steps.length}/4)`} hint={tried && !steps.length ? 'Add at least one step' : null}>
          <ol className="wb-steps">
            {steps.map((s, i) => (
              <li key={s.key} style={{ '--i': i }}>
                <em>{i + 1}</em>
                <Icon name={s.icon} size={16} />
                <span>{s.label}</span>
                <button type="button" onClick={() => setSteps((l) => l.filter((x) => x.key !== s.key))} aria-label={`Remove ${s.label}`}>
                  <Icon name="close" size={14} stroke={2.2} />
                </button>
              </li>
            ))}
          </ol>
          <div className="wb-add">
            {WORKFLOW_ACTIONS.map((a) => (
              <button key={a.label} type="button" disabled={full} onClick={() => setSteps((l) => [...l, { ...a, key: uid() }])}>
                <Icon name="plus" size={13} stroke={2.6} /> {a.label}
              </button>
            ))}
          </div>
        </Field>
        <div className="wb-preview">
          <span className="eyebrow">Preview</span>
          <Flow trigger={t} steps={steps} compact />
        </div>
      </div>
    </Modal>
  )
}

/* ============================================================
   Page
   ============================================================ */
export default function Workflows() {
  const { workflows, setWorkflows, premium, openModal, toast, log } = useApp()
  const [cat, setCat] = useState('All')
  const [q, setQ] = useState('')
  const [builder, setBuilder] = useState(null)

  const locked = !premium && workflows.length >= FREE_LIMIT
  const cats = ['All', ...new Set(workflows.map((w) => w.category))]
  const term = q.trim().toLowerCase()
  const shown = workflows
    .filter((w) => cat === 'All' || w.category === cat)
    .filter((w) => !term || w.name.toLowerCase().includes(term) || w.trigger.label.toLowerCase().includes(term) || w.steps.some((s) => s.label.toLowerCase().includes(term)))

  const active = workflows.filter((w) => w.enabled).length
  const runs = sum(workflows.map((w) => w.runs))
  const rate = runs ? sum(workflows.map((w) => w.runs * w.success)) / runs : 100

  const openBuilder = (init = null) => setBuilder({ key: uid(), open: true, init })
  const closeBuilder = () => {
    setBuilder((b) => (b ? { ...b, open: false } : b))
    window.setTimeout(() => setBuilder((b) => (b && !b.open ? null : b)), 280)
  }

  const remove = (w) => {
    const at = workflows.findIndex((x) => x.id === w.id)
    setWorkflows((list) => list.filter((x) => x.id !== w.id))
    toast({
      title: 'Workflow deleted',
      body: w.name,
      icon: 'trash',
      tone: 'danger',
      action: { label: 'Undo', run: () => setWorkflows((list) => [...list.slice(0, at), w, ...list.slice(at)]) },
    })
  }
  const duplicate = (w) => {
    if (locked) {
      toast({ title: 'Workflow limit reached', body: `Starter includes ${FREE_LIMIT} workflows`, icon: 'lock', action: { label: 'Upgrade', run: () => openModal('upgrade') } })
      return
    }
    const copy = { ...w, id: `w${uid()}`, name: `${w.name} (copy)`, runs: 0, enabled: false }
    setWorkflows((list) => [copy, ...list])
    log({ type: 'system', icon: 'copy', tone: 'accent', title: 'Workflow duplicated', body: copy.name })
    toast({ title: 'Workflow duplicated', body: 'The copy starts paused', icon: 'copy' })
  }

  return (
    <div className="wf-page">
      <PageHead eyebrow="Automation" title="Workflows" sub="Put the busywork on autopilot — every rule runs the moment its trigger fires.">
        <button type="button" className="btn outline" onClick={() => document.getElementById('wf-templates')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>
          <Icon name="layers" size={17} /> Templates
        </button>
        <button type="button" className="btn accent" onClick={() => openBuilder()}>
          <Icon name="plus" size={17} stroke={2.4} /> Create workflow
        </button>
      </PageHead>

      <section className="wf-kpis">
        <Card className="wk" d={80}>
          <span className="wk-ic rv" style={{ '--i': 0 }}>
            <Icon name="bolt" size={18} />
          </span>
          <small className="rv" style={{ '--i': 1 }}>
            Active workflows
          </small>
          <strong className="rv" style={{ '--i': 2 }}>
            <CountUp value={active} /> <em>/ {workflows.length}</em>
          </strong>
        </Card>
        <Card className="wk" d={160}>
          <span className="wk-ic green rv" style={{ '--i': 0 }}>
            <Icon name="refresh" size={18} />
          </span>
          <small className="rv" style={{ '--i': 1 }}>
            Runs this month
          </small>
          <strong className="rv" style={{ '--i': 2 }}>
            <CountUp value={runs} />
          </strong>
        </Card>
        <Card className="wk" d={240}>
          <span className="wk-ic amber rv" style={{ '--i': 0 }}>
            <Icon name="clock" size={18} />
          </span>
          <small className="rv" style={{ '--i': 1 }}>
            Time saved
          </small>
          <strong className="rv" style={{ '--i': 2 }}>
            <CountUp value={(runs * MINUTES_PER_RUN) / 60} format={(n) => `${num(Math.round(n))} h`} />
          </strong>
        </Card>
        <Card className="wk wk-ring" d={320}>
          <div>
            <small className="rv" style={{ '--i': 0 }}>
              Success rate
            </small>
            <strong className="rv" style={{ '--i': 1 }}>
              <CountUp value={rate} format={(n) => `${n.toFixed(1)}%`} />
            </strong>
          </div>
          <Ring value={rate / 100} size={64} stroke={8} color="var(--green)">
            <Icon name="checkCircle" size={20} style={{ color: 'var(--green)' }} />
          </Ring>
        </Card>
      </section>

      <Card className="wf-templates" d={400} id="wf-templates">
        <header className="card-head rv">
          <div>
            <h3>Start from a template</h3>
            <p>Proven automations you can switch on in seconds</p>
          </div>
          {!premium ? (
            <span className={cx('chip', locked ? 'amber' : 'accent')}>
              <Icon name={locked ? 'lock' : 'bolt'} size={13} /> {workflows.length}/{FREE_LIMIT} on Starter
            </span>
          ) : (
            <span className="chip green">
              <Icon name="crown" size={13} /> Unlimited on Pro
            </span>
          )}
        </header>
        <div className="tpl-grid">
          {TEMPLATES.map((tp, i) => (
            <button key={tp.id} type="button" className={cx('tpl', tp.tone)} onClick={() => openBuilder(tp)} style={{ '--i': i }}>
              <Flow trigger={tp.trigger} steps={tp.steps} compact bare />
              <strong>{tp.name}</strong>
              <small>{tp.blurb}</small>
              <span className="tpl-go">
                Use template <Icon name="arrowRight" size={14} />
              </span>
            </button>
          ))}
        </div>
      </Card>

      <div className="toolbar wf-toolbar rv" style={{ '--i': 0 }}>
        <Segmented items={cats.map((c) => ({ value: c, label: c, count: c === 'All' ? workflows.length : workflows.filter((w) => w.category === c).length }))} value={cat} onChange={setCat} label="Category" />
        <span className="grow" />
        <SearchInput value={q} onChange={setQ} placeholder="Search workflows…" />
      </div>

      {shown.length ? (
        <div className="wf-grid">
          {shown.map((w, i) => (
            <WorkflowCard key={w.id} w={w} d={480 + i * 80} k={i} onDelete={remove} onDuplicate={duplicate} />
          ))}
        </div>
      ) : (
        <Card className="wf-empty" d={480}>
          <Empty
            icon="workflow"
            title={workflows.length ? 'No workflows match' : 'No workflows yet'}
            body={workflows.length ? 'Try another category or search term.' : 'Start from a template or build your own.'}
            action={
              <button type="button" className="btn accent sm" onClick={() => (workflows.length ? (setQ(''), setCat('All')) : openBuilder())}>
                {workflows.length ? 'Clear filters' : 'Create workflow'}
              </button>
            }
          />
        </Card>
      )}

      {builder ? <Builder key={builder.key} open={builder.open} onClose={closeBuilder} init={builder.init} locked={locked} /> : null}
    </div>
  )
}
