import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { Avatar, Card, Checkbox, Chip, CountUp, Empty, Menu, PageHead, Priority, Progress, Ring, SearchInput, Segmented, Select } from '../components/ui'
import { useApp } from '../app/store'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { cx, hueOf } from '../lib/format'
import { useNow } from '../lib/hooks'
import { TASK_STATUSES } from '../data/config'
import { usePeople } from './leads/data'
import { byUrgency, fetchTasks, LIST_CAP, salonDateShort, salonUntil, salonZone, STATUS_ICON, STATUS_TONE, TASKS_KEY, taskTest, THEME_PRIORITY } from './tasks/data'
import '../styles/pages/tasks.css'

/* The theme's Tasks page on GET /tasks (Phase 14): To do / In progress / Done (the API's todo / doing / done), one
   assignee, priority low / normal / high / urgent, a due date. Moving a card or ticking it is PATCH /tasks/:id; the
   API keeps completed_at in step. Owners and managers see every task; others what is assigned to or made by them. */

const VIEWS = (t) => [
  { value: 'board', label: t('tasks.viewBoard'), icon: 'board' },
  { value: 'list', label: t('tasks.viewList'), icon: 'list' },
]

/** Shared task actions: move, complete / reopen, edit, delete. */
function useTaskActions() {
  const { t } = useTranslation()
  const { toast, openModal } = useApp()
  const qc = useQueryClient()
  const settle = () => void qc.invalidateQueries({ queryKey: TASKS_KEY })
  const fail = (err) => toast({ title: t('tasks.toast.failed'), body: err.message, icon: 'info', tone: 'danger' })
  const patch = useMutation({
    mutationFn: ({ task, status }) => api(`/tasks/${task.id}`, { method: 'PATCH', body: { status } }),
    onMutate: async ({ task, status }) => {
      await qc.cancelQueries({ queryKey: TASKS_KEY })
      qc.setQueriesData({ queryKey: [...TASKS_KEY, 'list'] }, (old) => (old?.data ? { ...old, data: old.data.map((x) => (x.id === task.id ? { ...x, status } : x)) } : old))
    },
    onSuccess: (_r, { task, status }) =>
      toast({ title: status === 'done' ? t('tasks.toast.completed') : t('tasks.toast.moved', { status: t(`tasks.status.${status}`) }), body: task.title, icon: status === 'done' ? 'checkCircle' : 'arrowRight', action: { label: t('tasks.undo'), run: () => patch.mutate({ task: { ...task, status }, status: task.status }) } }),
    onError: fail,
    onSettled: settle,
  })
  const remove = useMutation({
    mutationFn: (task) => api(`/tasks/${task.id}`, { method: 'DELETE' }),
    onSuccess: (_r, task) => toast({ title: t('tasks.toast.deleted'), body: task.title, icon: 'trash', tone: 'danger' }),
    onError: fail,
    onSettled: settle,
  })
  const move = (task, status) => task.status !== status && patch.mutate({ task, status })
  const complete = (task) => move(task, task.status === 'done' ? 'todo' : 'done')
  const menu = (task) => [
    { label: t('tasks.edit'), icon: 'edit', run: () => openModal('task', { task }) },
    ...TASK_STATUSES.filter((s) => s.id !== task.status).map((s) => ({ label: t('tasks.moveTo', { status: t(`tasks.status.${s.id}`) }), icon: STATUS_ICON[s.id], run: () => move(task, s.id) })),
    'divider',
    { label: t('tasks.delete'), icon: 'trash', tone: 'danger', run: () => window.confirm(t('tasks.confirmDelete', { title: task.title })) && remove.mutate(task) },
  ]
  return { move, complete, menu }
}

/** The salon's time zone: "today", "overdue" and due dates on this page are the salon's, not the browser's. */
function useTz() {
  return salonZone(useAuth().session)
}

/* ---------------- summary ---------------- */
function Summary({ tasks, now }) {
  const { t } = useTranslation()
  const tz = useTz()
  const total = tasks.length || 1
  const done = tasks.filter((x) => x.status === 'done').length
  const today = tasks.filter((x) => x.status !== 'done' && taskTest('today', now, tz)(x)).length
  const overdue = tasks.filter(taskTest('overdue', now, tz)).length
  const stats = [
    ...TASK_STATUSES.filter((s) => s.id !== 'done').map((s) => ({ id: s.id, label: t(`tasks.status.${s.id}`), icon: STATUS_ICON[s.id], color: s.color, value: tasks.filter((x) => x.status === s.id).length })),
    { id: 'overdue', label: t('tasks.filter.overdue'), icon: 'flag', color: 'var(--red)', value: overdue },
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
          <span className="eyebrow">{t('tasks.overall')}</span>
          <h3>{t('tasks.doneOf', { done, count: tasks.length })}</h3>
          <p>
            {today ? t('tasks.dueToday', { count: today }) : t('tasks.nothingToday')}
            {overdue ? ` · ${t('tasks.overdueCount', { count: overdue })}` : ''}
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

function DueLine({ task, now }) {
  const { t, i18n } = useTranslation()
  const tz = useTz()
  if (!task.dueAt) return t('tasks.noDue')
  const at = Date.parse(task.dueAt)
  return task.status === 'done' ? t('tasks.doneOn', { date: salonDateShort(at, tz, i18n.resolvedLanguage) }) : `${salonUntil(at, now, tz)} · ${salonDateShort(at, tz, i18n.resolvedLanguage)}`
}

/* ---------------- a task on the board ---------------- */
function TaskCard({ task, i, now, hl, dragging, onDragStart, onDragEnd, actions }) {
  const { t } = useTranslation()
  const tz = useTz()
  const done = task.status === 'done'
  const late = taskTest('overdue', now, tz)(task)
  const link = task.leadName ?? task.clientName
  return (
    <article
      id={`task-${task.id}`}
      className={cx('tcard', done && 'done', hl && 'hl', dragging && 'is-drag')}
      style={{ '--i': i }}
      draggable
      tabIndex={0}
      aria-label={task.title}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', task.id)
        onDragStart(task.id)
      }}
      onDragEnd={onDragEnd}
    >
      <div className="tcard-top">
        {task.priority === 'urgent' ? (
          <Chip tone="red" className="sm">
            {t('tasks.priority.urgent')}
          </Chip>
        ) : (
          <Priority value={THEME_PRIORITY[task.priority]} />
        )}
        <span className="grow" />
        <Menu icon="dotsV" size={18} label={t('tasks.actionsFor', { title: task.title })} items={actions.menu(task)} />
      </div>
      <div className="tcard-title">
        <Checkbox checked={done} onChange={() => actions.complete(task)} label={done ? t('tasks.reopen', { title: task.title }) : t('tasks.complete', { title: task.title })} />
        <strong>{task.title}</strong>
      </div>
      <div className={cx('tcard-due', late && 'late')}>
        <Icon name={late ? 'flag' : 'calendar'} size={13} />
        <DueLine task={task} now={now} />
      </div>
      <div className="tcard-foot">
        {task.assigneeName ? <Avatar name={task.assigneeName} hue={hueOf(task.assigneeUserId ?? '')} size={26} /> : <small>{t('tasks.nobody')}</small>}
        {link ? (
          <span className="tcard-counts">
            <span>
              <Icon name={task.leadName ? 'board' : 'user'} size={13} /> {link}
            </span>
          </span>
        ) : null}
      </div>
    </article>
  )
}

function Board({ rows, now, hl, actions }) {
  const { t } = useTranslation()
  const { openModal } = useApp()
  const [drag, setDrag] = useState(null)
  const [over, setOver] = useState(null)
  const end = () => {
    setDrag(null)
    setOver(null)
  }
  return (
    <div className="tboard">
      {TASK_STATUSES.map((s, ci) => {
        const items = rows.filter((x) => x.status === s.id)
        const label = t(`tasks.status.${s.id}`)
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
              const task = rows.find((x) => x.id === id)
              if (task) actions.move(task, s.id)
            }}
          >
            <header className="tcol-head rv" style={{ '--i': 0 }}>
              <span className="tcol-name">
                <i />
                {label}
                <em>{items.length}</em>
              </span>
              <button type="button" className="icon-btn sm" onClick={() => openModal('task', { status: s.id })} aria-label={t('tasks.addTo', { status: label })} data-tip={t('tasks.add')}>
                <Icon name="plus" size={16} stroke={2.4} />
              </button>
            </header>
            <div className="tcol-body">
              {items.map((x, i) => (
                <TaskCard key={x.id} task={x} i={i} now={now} hl={hl === x.id} dragging={drag === x.id} onDragStart={setDrag} onDragEnd={end} actions={actions} />
              ))}
              {!items.length ? (
                <div className="tcol-empty">
                  <Icon name={STATUS_ICON[s.id]} size={18} />
                  {drag ? t('tasks.dropHere') : t('tasks.columnEmpty')}
                </div>
              ) : null}
              {drag && over === s.id && items.length ? <div className="tcol-drop">{t('tasks.dropTo', { status: label })}</div> : null}
            </div>
            <button type="button" className="tcol-add" onClick={() => openModal('task', { status: s.id })}>
              <Icon name="plus" size={15} stroke={2.4} /> {t('tasks.add')}
            </button>
          </Card>
        )
      })}
    </div>
  )
}

function List({ rows, now, hl, actions }) {
  const { t } = useTranslation()
  const tz = useTz()
  if (!rows.length) {
    return (
      <Card className="tlist" d={300}>
        <Empty icon="checkCircle" title={t('tasks.noMatch')} body={t('tasks.noMatchBody')} />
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
              <th>{t('tasks.field.title')}</th>
              <th>{t('tasks.field.status')}</th>
              <th className="hide-sm">{t('tasks.field.priority')}</th>
              <th>{t('tasks.field.due')}</th>
              <th className="hide-sm">{t('tasks.field.assignee')}</th>
              <th className="col-menu" />
            </tr>
          </thead>
          <tbody>
            {rows.map((x, i) => {
              const done = x.status === 'done'
              const late = taskTest('overdue', now, tz)(x)
              return (
                <tr key={x.id} id={`task-${x.id}`} className={cx(done && 'is-done', hl === x.id && 'hl')} style={{ '--i': i }}>
                  <td className="col-check">
                    <Checkbox checked={done} onChange={() => actions.complete(x)} label={done ? t('tasks.reopen', { title: x.title }) : t('tasks.complete', { title: x.title })} />
                  </td>
                  <td>
                    <span className="tl-title">
                      <strong>{x.title}</strong>
                      <small>{x.leadName ?? x.clientName ?? ''}</small>
                    </span>
                  </td>
                  <td>
                    <Chip tone={STATUS_TONE[x.status]} dot>
                      {t(`tasks.status.${x.status}`)}
                    </Chip>
                  </td>
                  <td className="hide-sm">{x.priority === 'urgent' ? <Chip tone="red">{t('tasks.priority.urgent')}</Chip> : <Priority value={THEME_PRIORITY[x.priority]} />}</td>
                  <td className={cx('tl-due', late && 'late')}>
                    <DueLine task={x} now={now} />
                  </td>
                  <td className="hide-sm">{x.assigneeName ? <Avatar name={x.assigneeName} hue={hueOf(x.assigneeUserId ?? '')} size={26} /> : '—'}</td>
                  <td className="col-menu">
                    <Menu icon="dotsV" size={18} label={t('tasks.actionsFor', { title: x.title })} items={actions.menu(x)} />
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
  const { t } = useTranslation()
  const { openModal } = useApp()
  const now = useNow(60000)
  const actions = useTaskActions()
  const people = usePeople()
  const [view, setView] = useState('board')
  const [filter, setFilter] = useState('all')
  const [priority, setPriority] = useState('all')
  const [who, setWho] = useState('all')
  const [q, setQ] = useState('')
  const tz = useTz()
  // Every task (following the list's cursor; open ones first so done ones never crowd them out), up to a safety cap.
  const list = useQuery({ queryKey: [...TASKS_KEY, 'list'], queryFn: () => fetchTasks((p) => api(p)) })
  // A /tasks/<id> link to a task not in the list (past the cap) is read on its own.
  const missing = Boolean(param && list.data && !list.data.data.some((x) => x.id === param))
  const linked = useQuery({ queryKey: [...TASKS_KEY, 'one', param], queryFn: () => api(`/tasks/${param}`), enabled: missing, retry: false })
  const tasks = useMemo(() => {
    const all = list.data?.data ?? []
    return missing && linked.data ? [...all, linked.data] : all
  }, [list.data, missing, linked.data])

  /* /tasks/<id> scrolls to and highlights that task (notices and search link here) */
  useEffect(() => {
    if (!param || !tasks.some((x) => x.id === param)) return undefined
    const id = window.setTimeout(() => document.getElementById(`task-${param}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 600)
    return () => window.clearTimeout(id)
  }, [param, tasks])

  const term = q.trim().toLowerCase()
  const base = tasks
    .filter((x) => priority === 'all' || x.priority === priority)
    .filter((x) => who === 'all' || (who === 'none' ? !x.assigneeUserId : x.assigneeUserId === who))
    .filter((x) => !term || x.title.toLowerCase().includes(term) || (x.description ?? '').toLowerCase().includes(term))
  const rows = base.filter(taskTest(filter, now, tz)).sort(byUrgency)
  const count = (k) => base.filter(taskTest(k, now, tz)).length
  const FILTERS = ['all', 'today', 'upcoming', 'overdue', 'done'].map((k) => ({ value: k, label: t(`tasks.filter.${k}`), count: count(k) }))

  return (
    <div className="tasks-page">
      <PageHead title={t('tasks.title')} eyebrow={t('tasks.eyebrow')} sub={t('tasks.sub')}>
        <Segmented iconOnly items={VIEWS(t)} value={view} onChange={setView} label={t('tasks.viewLabel')} />
        <button type="button" className="btn accent" onClick={() => openModal('task')}>
          <Icon name="plus" size={17} stroke={2.4} /> {t('tasks.new')}
        </button>
      </PageHead>

      <Summary tasks={tasks} now={now} />
      {list.data?.capped ? (
        <p className="muted tasks-capped" role="status">
          {t('tasks.capped', { count: LIST_CAP })}
        </p>
      ) : null}

      <div className="toolbar tasks-toolbar rv" style={{ '--i': 6 }}>
        <Segmented items={FILTERS} value={filter} onChange={setFilter} label={t('tasks.filterLabel')} className="tfilter" />
        <span className="grow" />
        <Select
          value={priority}
          onChange={setPriority}
          icon="flag"
          label={t('tasks.filterPriority')}
          options={[{ value: 'all', label: t('tasks.anyPriority'), icon: 'flag' }, ...['urgent', 'high', 'normal', 'low'].map((p) => ({ value: p, label: t(`tasks.priority.${p}`), icon: 'flag' }))]}
        />
        <Select
          value={who}
          onChange={setWho}
          icon="users"
          label={t('tasks.filterAssignee')}
          options={[{ value: 'all', label: t('tasks.everyone'), icon: 'users' }, { value: 'none', label: t('tasks.nobody'), icon: 'user' }, ...(people.data ?? []).map((m) => ({ value: m.userId, label: m.isYou ? t('tasks.you') : m.name, icon: 'user' }))]}
        />
        <SearchInput value={q} onChange={setQ} placeholder={t('tasks.search')} />
      </div>

      <div key={view} className="tasks-view">
        {list.isError ? (
          <Card className="tlist" d={300}>
            <Empty
              icon="info"
              title={t('tasks.loadFailed')}
              body={list.error.message}
              action={
                <button type="button" className="btn outline" onClick={() => void list.refetch()}>
                  {t('tasks.retry')}
                </button>
              }
            />
          </Card>
        ) : !list.data ? (
          <div className="page-loader" aria-label={t('tasks.loading')}>
            <span />
            <span />
            <span />
          </div>
        ) : !tasks.length ? (
          <Card className="tlist" d={300}>
            <Empty
              icon="checkCircle"
              title={t('tasks.empty')}
              body={t('tasks.emptyBody')}
              action={
                <button type="button" className="btn accent" onClick={() => openModal('task')}>
                  <Icon name="plus" size={17} stroke={2.4} /> {t('tasks.new')}
                </button>
              }
            />
          </Card>
        ) : view === 'board' ? (
          <Board rows={rows} now={now} hl={param} actions={actions} />
        ) : (
          <List rows={rows} now={now} hl={param} actions={actions} />
        )}
      </div>
    </div>
  )
}
