import { useEffect, useMemo, useState } from 'react'
import Icon from '../components/Icon'
import { AvatarStack, Card, Checkbox, Chip, CountUp, Empty, Menu, PageHead, Priority, Progress, Ring, SearchInput, Segmented, Select } from '../components/ui'
import { useApp } from '../app/store'
import { TASK_STATUSES } from '../data/config'
import { cx, dateShort, duration, sameDay, startOfDay, until, addDays } from '../lib/format'
import { useNow } from '../lib/hooks'
import '../styles/pages/tasks.css'

const statusOf = (id) => TASK_STATUSES.find((s) => s.id === id) ?? TASK_STATUSES[0]
const STATUS_ICON = { todo: 'note', progress: 'clock', review: 'eye', done: 'checkCircle' }
const STATUS_TONE = { todo: 'muted', progress: 'accent', review: 'amber', done: 'green' }
const PRI_RANK = { high: 0, medium: 1, low: 2 }

const VIEWS = [
  { value: 'board', label: 'Board', icon: 'board' },
  { value: 'list', label: 'List', icon: 'list' },
]

/** Shared task actions: move with undo, complete, bump progress, delete with undo. */
function useTaskActions() {
  const { updateTask, removeTasks, restoreTasks, toast, log } = useApp()
  const move = (t, status) => {
    if (t.status === status) return
    const prev = { status: t.status, progress: t.progress }
    const patch = status === 'done' ? { status, progress: 100 } : { status, progress: t.status === 'done' ? Math.min(t.progress, 90) : t.progress }
    updateTask(t.id, patch)
    if (status === 'done') log({ type: 'task', icon: 'check', tone: 'green', title: 'Task completed', body: t.title })
    toast({
      title: status === 'done' ? 'Task completed' : `Moved to ${statusOf(status).label}`,
      body: t.title,
      icon: status === 'done' ? 'checkCircle' : 'arrowRight',
      action: { label: 'Undo', run: () => updateTask(t.id, prev) },
    })
  }
  const complete = (t) => move(t, t.status === 'done' ? 'progress' : 'done')
  const bump = (t) => {
    const next = Math.min(100, t.progress + 25)
    if (next >= 100) move(t, 'done')
    else {
      updateTask(t.id, { progress: next, status: t.status === 'todo' ? 'progress' : t.status })
      toast({ title: `Progress ${next}%`, body: t.title, icon: 'trend' })
    }
  }
  const remove = (t) => {
    removeTasks([t.id])
    toast({ title: 'Task deleted', body: t.title, icon: 'trash', tone: 'danger', action: { label: 'Undo', run: () => restoreTasks([t]) } })
  }
  const menu = (t) => [
    ...(t.status !== 'done' ? [{ label: 'Add 25% progress', icon: 'trend', run: () => bump(t) }] : []),
    ...TASK_STATUSES.filter((s) => s.id !== t.status).map((s) => ({ label: `Move to ${s.label}`, icon: STATUS_ICON[s.id], run: () => move(t, s.id) })),
    'divider',
    { label: 'Delete', icon: 'trash', tone: 'danger', run: () => remove(t) },
  ]
  return { move, complete, menu }
}

/* ---------------- summary ---------------- */
function Summary({ tasks, now }) {
  const total = tasks.length || 1
  const done = tasks.filter((t) => t.status === 'done').length
  const today = tasks.filter((t) => t.status !== 'done' && sameDay(new Date(t.due), new Date(now))).length
  const overdue = tasks.filter((t) => t.status !== 'done' && t.due < now).length
  const stats = [
    ...TASK_STATUSES.filter((s) => s.id !== 'done').map((s) => ({ id: s.id, label: s.label, icon: STATUS_ICON[s.id], color: s.color, value: tasks.filter((t) => t.status === s.id).length })),
    { id: 'overdue', label: 'Overdue', icon: 'flag', color: 'var(--red)', value: overdue },
  ]
  return (
    <section className="tsum">
      <Card className="tsum-main" d={0}>
        <Ring value={done / total} size={92} stroke={9} color="var(--green)">
          <strong className="tsum-pct">
            <CountUp value={Math.round((done / total) * 100)} format={(n) => `${Math.round(n)}%`} />
          </strong>
        </Ring>
        <div className="rv" style={{ '--i': 0 }}>
          <span className="eyebrow">Overall progress</span>
          <h3>
            {done} of {tasks.length} tasks done
          </h3>
          <p>
            {today ? `${today} due today` : 'Nothing else due today'}
            {overdue ? ` · ${overdue} overdue` : ''}
          </p>
        </div>
      </Card>
      {stats.map((s, i) => (
        <Card key={s.id} className={cx('tstat', s.id === 'overdue' && s.value && 'alert')} d={70 + i * 70} style={{ '--tc': s.color }}>
          <span className="tstat-ic rv" style={{ '--i': 0 }}>
            <Icon name={s.icon} size={17} stroke={2} />
          </span>
          <strong className="rv" style={{ '--i': 1 }}>
            <CountUp value={s.value} delay={i * 80} />
          </strong>
          <small className="rv" style={{ '--i': 2 }}>
            {s.label}
          </small>
          <Progress value={(s.value / total) * 100} color={s.color} thin />
        </Card>
      ))}
    </section>
  )
}

/* ---------------- a task on the board ---------------- */
function TaskCard({ t, i, now, hl, isNew, dragging, onDragStart, onDragEnd, actions }) {
  const done = t.status === 'done'
  const late = !done && t.due < now
  return (
    <article
      id={`task-${t.id}`}
      className={cx('tcard', done && 'done', hl && 'hl', isNew && 'is-new', dragging && 'is-drag')}
      style={{ '--i': i }}
      draggable
      tabIndex={0}
      aria-label={t.title}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', t.id)
        onDragStart(t.id)
      }}
      onDragEnd={onDragEnd}
    >
      <div className="tcard-top">
        <Chip tone="muted" className="sm">
          #{t.tag}
        </Chip>
        <Priority value={t.priority} />
        <span className="grow" />
        <Menu icon="dotsV" size={18} label={`Actions for ${t.title}`} items={actions.menu(t)} />
      </div>
      <div className="tcard-title">
        <Checkbox checked={done} onChange={() => actions.complete(t)} label={done ? `Reopen ${t.title}` : `Complete ${t.title}`} />
        <strong>{t.title}</strong>
      </div>
      <div className={cx('tcard-due', late && 'late')}>
        <Icon name={late ? 'flag' : 'calendar'} size={13} />
        {done ? `Done · ${dateShort(t.due)}` : `${until(t.due, now)} · ${dateShort(t.due)}`}
        <span className="tcard-est">
          <Icon name="clock" size={13} /> {duration(t.mins)}
        </span>
      </div>
      <div className="tcard-prog">
        <Progress value={t.progress} color={done ? 'var(--green)' : t.progress >= 60 ? 'var(--accent)' : 'var(--accent-2)'} thin />
        <span>{t.progress}%</span>
      </div>
      <div className="tcard-foot">
        <AvatarStack ids={t.assignees} size={26} max={3} />
        <span className="tcard-counts">
          <span>
            <Icon name="comment" size={13} /> {t.comments}
          </span>
          <span>
            <Icon name="paperclip" size={13} /> {t.files}
          </span>
        </span>
      </div>
    </article>
  )
}

function Board({ rows, now, hl, initial, actions }) {
  const { tasks, openModal } = useApp()
  const [drag, setDrag] = useState(null)
  const [over, setOver] = useState(null)
  const end = () => {
    setDrag(null)
    setOver(null)
  }
  return (
    <div className="tboard">
      {TASK_STATUSES.map((s, ci) => {
        const items = rows.filter((t) => t.status === s.id)
        return (
          <Card
            key={s.id}
            className={cx('tcol', over === s.id && 'over', drag && 'armed')}
            d={300 + ci * 80}
            style={{ '--sc': s.color }}
            onDragOver={(e) => {
              if (!drag) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              if (over !== s.id) setOver(s.id)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) setOver((o) => (o === s.id ? null : o))
            }}
            onDrop={(e) => {
              e.preventDefault()
              const id = e.dataTransfer.getData('text/plain') || drag
              end()
              const t = tasks.find((x) => x.id === id)
              if (t) actions.move(t, s.id)
            }}
          >
            <header className="tcol-head rv" style={{ '--i': 0 }}>
              <span className="tcol-name">
                <i />
                {s.label}
                <em>{items.length}</em>
              </span>
              <button type="button" className="icon-btn sm" onClick={() => openModal('task', { status: s.id })} aria-label={`Add task to ${s.label}`} data-tip="Add task">
                <Icon name="plus" size={16} stroke={2.4} />
              </button>
            </header>
            <div className="tcol-body">
              {items.map((t, i) => (
                <TaskCard key={t.id} t={t} i={i} now={now} hl={hl === t.id} isNew={!initial.has(t.id)} dragging={drag === t.id} onDragStart={setDrag} onDragEnd={end} actions={actions} />
              ))}
              {!items.length ? (
                <div className="tcol-empty">
                  <Icon name={STATUS_ICON[s.id]} size={18} />
                  {drag ? 'Drop here' : 'No tasks here'}
                </div>
              ) : null}
              {drag && over === s.id && items.length ? <div className="tcol-drop">Drop to move to {s.label}</div> : null}
            </div>
            <button type="button" className="tcol-add" onClick={() => openModal('task', { status: s.id })}>
              <Icon name="plus" size={15} stroke={2.4} /> Add task
            </button>
          </Card>
        )
      })}
    </div>
  )
}

function List({ rows, now, hl, actions }) {
  if (!rows.length) {
    return (
      <Card className="tlist" d={300}>
        <Empty icon="checkCircle" title="No tasks match" body="Try another filter, or add a new task." />
      </Card>
    )
  }
  return (
    <Card className="tlist" d={300}>
      <div className="table-wrap">
        <table className="table tasks-table">
          <thead>
            <tr>
              <th className="col-check" />
              <th>Task</th>
              <th>Status</th>
              <th className="hide-sm">Priority</th>
              <th>Due</th>
              <th className="hide-md">Progress</th>
              <th className="hide-sm">Assignees</th>
              <th className="col-menu" />
            </tr>
          </thead>
          <tbody>
            {rows.map((t, i) => {
              const done = t.status === 'done'
              const late = !done && t.due < now
              return (
                <tr key={t.id} id={`task-${t.id}`} className={cx(done && 'is-done', hl === t.id && 'hl')} style={{ '--i': i }}>
                  <td className="col-check">
                    <Checkbox checked={done} onChange={() => actions.complete(t)} label={done ? `Reopen ${t.title}` : `Complete ${t.title}`} />
                  </td>
                  <td>
                    <span className="tl-title">
                      <strong>{t.title}</strong>
                      <small>
                        #{t.tag} · {duration(t.mins)}
                      </small>
                    </span>
                  </td>
                  <td>
                    <Chip tone={STATUS_TONE[t.status]} dot>
                      {statusOf(t.status).label}
                    </Chip>
                  </td>
                  <td className="hide-sm">
                    <Priority value={t.priority} />
                  </td>
                  <td className={cx('tl-due', late && 'late')}>
                    {done ? dateShort(t.due) : until(t.due, now)}
                    <small>{dateShort(t.due)}</small>
                  </td>
                  <td className="hide-md">
                    <span className="tl-prog">
                      <Progress value={t.progress} color={done ? 'var(--green)' : undefined} thin />
                      <b>{t.progress}%</b>
                    </span>
                  </td>
                  <td className="hide-sm">
                    <AvatarStack ids={t.assignees} size={26} max={3} />
                  </td>
                  <td className="col-menu">
                    <Menu icon="dotsV" size={18} label={`Actions for ${t.title}`} items={actions.menu(t)} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

/* ============================================================
   Page
   ============================================================ */
export default function Tasks({ param }) {
  const { tasks, team, openModal } = useApp()
  const now = useNow(60000)
  const actions = useTaskActions()
  const [view, setView] = useState('board')
  const [filter, setFilter] = useState('all')
  const [priority, setPriority] = useState('all')
  const [who, setWho] = useState('all')
  const [q, setQ] = useState('')
  const [initial] = useState(() => new Set(tasks.map((t) => t.id)))

  /* #/tasks/t4 scrolls to and highlights that task */
  useEffect(() => {
    if (!param) return undefined
    const t = window.setTimeout(() => document.getElementById(`task-${param}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 900)
    return () => window.clearTimeout(t)
  }, [param])

  const tomorrow = addDays(startOfDay(new Date(now)), 1).getTime()
  const tests = useMemo(
    () => ({
      all: () => true,
      today: (t) => sameDay(new Date(t.due), new Date(now)),
      upcoming: (t) => t.status !== 'done' && t.due >= tomorrow,
      overdue: (t) => t.status !== 'done' && t.due < now,
      done: (t) => t.status === 'done',
    }),
    [now, tomorrow],
  )
  const term = q.trim().toLowerCase()
  const base = tasks
    .filter((t) => priority === 'all' || t.priority === priority)
    .filter((t) => who === 'all' || t.assignees.includes(who))
    .filter((t) => !term || t.title.toLowerCase().includes(term) || t.tag.toLowerCase().includes(term))
  const rows = base.filter(tests[filter]).sort((a, b) => PRI_RANK[a.priority] - PRI_RANK[b.priority] || a.due - b.due)
  const count = (k) => base.filter(tests[k]).length
  const FILTERS = [
    { value: 'all', label: 'All', count: count('all') },
    { value: 'today', label: 'Today', count: count('today') },
    { value: 'upcoming', label: 'Upcoming', count: count('upcoming') },
    { value: 'overdue', label: 'Overdue', count: count('overdue') },
    { value: 'done', label: 'Done', count: count('done') },
  ]

  return (
    <div className="tasks-page">
      <PageHead title="Tasks" eyebrow="Follow-ups" sub="Plan the day, drag work across the board and never miss a follow-up.">
        <Segmented iconOnly items={VIEWS} value={view} onChange={setView} label="Task view" />
        <button type="button" className="btn accent" onClick={() => openModal('task')}>
          <Icon name="plus" size={17} stroke={2.4} /> New task
        </button>
      </PageHead>

      <Summary tasks={tasks} now={now} />

      <div className="toolbar tasks-toolbar rv" style={{ '--i': 6 }}>
        <Segmented items={FILTERS} value={filter} onChange={setFilter} label="Filter tasks" className="tfilter" />
        <span className="grow" />
        <Select
          value={priority}
          onChange={setPriority}
          icon="flag"
          label="Filter by priority"
          options={[
            { value: 'all', label: 'Any priority', icon: 'flag' },
            { value: 'high', label: 'High', icon: 'flag' },
            { value: 'medium', label: 'Medium', icon: 'flag' },
            { value: 'low', label: 'Low', icon: 'flag' },
          ]}
        />
        <Select value={who} onChange={setWho} icon="users" label="Filter by assignee" options={[{ value: 'all', label: 'Everyone', icon: 'users' }, ...team.map((m) => ({ value: m.id, label: m.id === 'me' ? 'You' : m.name, icon: 'user' }))]} />
        <SearchInput value={q} onChange={setQ} placeholder="Search tasks…" />
      </div>

      <div key={view} className="tasks-view">
        {view === 'board' ? <Board rows={rows} now={now} hl={param} initial={initial} actions={actions} /> : <List rows={rows} now={now} hl={param} actions={actions} />}
      </div>
    </div>
  )
}
