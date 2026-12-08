import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import Illustration, { ART_KEYS } from '../components/Illustrations'
import { Avatar, Field, Modal, Segmented, Select } from '../components/ui'
import { useApp } from '../app/store'
import { useAuth } from '../app/auth'
import { NAV } from '../app/nav'
import { EVENT_TYPES, TASK_STATUSES } from '../data/config'
import { api, ApiError } from '../lib/api'
import { LEADS_KEY, usePeople, useStages } from '../pages/leads/data'
import { dueFromForm, formFromDue, salonTomorrow, salonZone, TASKS_KEY } from '../pages/tasks/data'
import { cx, isoDay, uid } from '../lib/format'

/** Small form helper: values, a setter per field and "touched" validation. */
function useForm(initial) {
  const [v, setV] = useState(initial)
  const [tried, setTried] = useState(false)
  const set = (k) => (e) => setV((s) => ({ ...s, [k]: e?.target ? e.target.value : e }))
  return { v, setV, set, tried, setTried }
}

const shake = (e) => {
  const el = e.currentTarget.closest('.modal')
  el?.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(7px)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(0)' }], { duration: 360, easing: 'ease-out' })
}

/* ---------------- New lead (the theme's "New deal"; Phase 14: POST /leads) ---------------- */
const LEAD_SOURCE_PICK = ['manual', 'walk_in', 'phone', 'whatsapp', 'instagram', 'facebook', 'referral', 'booking_page', 'other']

/** The API's field errors, by field, from a failed save. */
const fieldErrors = (err) => (err instanceof ApiError ? Object.fromEntries(Object.entries(err.fields).map(([k, v]) => [k, v[0]])) : {})

export function DealModal({ open, onClose, stageId }) {
  const { t } = useTranslation()
  const { toast, go } = useApp()
  const qc = useQueryClient()
  const stages = useStages()
  const people = usePeople()
  const f = useForm({ name: '', phone: '', email: '', value: '', stageId: stageId ?? '', ownerUserId: '', source: 'manual', serviceInterest: '' })
  const [errs, setErrs] = useState({})
  const open_ = (stages.data ?? []).filter((s) => s.kind !== 'lost')
  const save = useMutation({
    mutationFn: (body) => api('/leads', { method: 'POST', body }),
    onSuccess: (l) => {
      void qc.invalidateQueries({ queryKey: LEADS_KEY })
      toast({ title: t('leads.toast.created'), body: l.name, icon: 'board', action: { label: t('leads.view.open'), run: () => go('deals', l.id) } })
      onClose()
    },
    onError: (err) => setErrs({ ...fieldErrors(err), _: err.message }),
  })
  const valid = f.v.name.trim() && (!f.v.value || /^\d{1,10}(\.\d{1,2})?$/.test(f.v.value))
  const submit = (e) => {
    e.preventDefault()
    if (!valid) {
      f.setTried(true)
      shake(e)
      return
    }
    setErrs({})
    save.mutate({
      name: f.v.name.trim(),
      phone: f.v.phone || null,
      email: f.v.email || null,
      value: f.v.value || '0',
      source: f.v.source,
      ...(f.v.stageId ? { stageId: f.v.stageId } : {}),
      ownerUserId: f.v.ownerUserId || null,
      serviceInterest: f.v.serviceInterest || null,
    })
  }
  const bad = (k, local) => cx('input', ((f.tried && local) || errs[k]) && 'invalid')
  return (
    <Modal open={open} onClose={onClose} title={t('leads.newTitle')} sub={t('leads.newSub')} icon="board" width={540}>
      <form className="form" onSubmit={submit} id="deal-form" noValidate>
        {errs._ && !Object.keys(errs).some((k) => k !== '_') ? <p className="form-error" role="alert">{errs._}</p> : null}
        <Field label={t('leads.col.name')} hint={errs.name}>
          <input className={bad('name', !f.v.name.trim())} value={f.v.name} onChange={f.set('name')} placeholder={t('leads.namePlaceholder')} autoFocus />
        </Field>
        <div className="field-row">
          <Field label={t('leads.col.phone')} hint={errs.phone}>
            <input className={bad('phone')} type="tel" value={f.v.phone} onChange={f.set('phone')} placeholder="+91 98765 43210" />
          </Field>
          <Field label={t('leads.col.email')} hint={errs.email}>
            <input className={bad('email')} type="email" value={f.v.email} onChange={f.set('email')} placeholder="name@example.com" />
          </Field>
        </div>
        <div className="field-row">
          <Field label={t('leads.col.value')} hint={errs.value}>
            <input className={bad('value', f.v.value && !/^\d{1,10}(\.\d{1,2})?$/.test(f.v.value))} inputMode="decimal" value={f.v.value} onChange={f.set('value')} placeholder="0" />
          </Field>
          <Field label={t('leads.col.interest')}>
            <input className="input" value={f.v.serviceInterest} onChange={f.set('serviceInterest')} placeholder={t('leads.interestPlaceholder')} />
          </Field>
        </div>
        <div className="field-row">
          <Field label={t('leads.col.stage')}>
            <Select block value={f.v.stageId || open_[0]?.id || ''} onChange={f.set('stageId')} options={open_.length ? open_.map((s) => ({ value: s.id, label: s.name })) : [{ value: '', label: '—' }]} />
          </Field>
          <Field label={t('leads.col.owner')} hint={errs.ownerUserId}>
            <Select block value={f.v.ownerUserId} onChange={f.set('ownerUserId')} options={[{ value: '', label: t('leads.owner.none') }, ...(people.data ?? []).map((p) => ({ value: p.userId, label: p.isYou ? t('leads.you', { name: p.name }) : p.name }))]} />
          </Field>
        </div>
        <Field label={t('leads.col.source')}>
          <Select block value={f.v.source} onChange={f.set('source')} options={LEAD_SOURCE_PICK.map((s) => ({ value: s, label: t(`leads.source.${s}`) }))} />
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          {t('leads.cancel')}
        </button>
        <button type="submit" form="deal-form" className="btn accent" disabled={save.isPending}>
          <Icon name="plus" size={17} stroke={2.4} /> {t('leads.create')}
        </button>
      </footer>
    </Modal>
  )
}

/* ---------------- New contact ---------------- */
const STATUS_ITEMS = [
  { value: 'lead', label: 'Lead' },
  { value: 'prospect', label: 'Prospect' },
  { value: 'customer', label: 'Customer' },
]
export function ContactModal({ open, onClose, company }) {
  const { companies, team, addContact, toast, openModal } = useApp()
  const f = useForm({ name: '', email: '', phone: '', role: '', company: company ?? companies[0].id, status: 'lead', owner: 'me' })
  const emailOk = /^\S+@\S+\.\S+$/.test(f.v.email)
  const valid = f.v.name.trim() && emailOk
  const submit = (e) => {
    e.preventDefault()
    if (!valid) {
      f.setTried(true)
      shake(e)
      return
    }
    const co = companies.find((c) => c.id === f.v.company)
    const c = addContact({ ...f.v, name: f.v.name.trim(), city: co?.city, hue: Math.floor(Math.random() * 360), score: 40 + Math.floor(Math.random() * 40) })
    toast({ title: 'Contact added', body: `${c.name} · ${co?.name}`, icon: 'userPlus', action: { label: 'Open', run: () => openModal('contactDrawer', { id: c.id }) } })
    onClose()
  }
  return (
    <Modal open={open} onClose={onClose} title="New contact" sub="Add a person to your CRM" icon="userPlus" width={540}>
      <form className="form" onSubmit={submit} id="contact-form">
        <div className="field-row">
          <Field label="Full name">
            <input className={cx('input', f.tried && !f.v.name.trim() && 'invalid')} value={f.v.name} onChange={f.set('name')} placeholder="Jane Cooper" autoFocus />
          </Field>
          <Field label="Job title">
            <input className="input" value={f.v.role} onChange={f.set('role')} placeholder="Head of Sales" />
          </Field>
        </div>
        <div className="field-row">
          <Field label="Email">
            <input className={cx('input', f.tried && !emailOk && 'invalid')} type="email" value={f.v.email} onChange={f.set('email')} placeholder="jane@company.com" />
          </Field>
          <Field label="Phone">
            <input className="input" value={f.v.phone} onChange={f.set('phone')} placeholder="+1 (555) 000-0000" />
          </Field>
        </div>
        <div className="field-row">
          <Field label="Company">
            <Select block value={f.v.company} onChange={f.set('company')} options={companies.map((c) => ({ value: c.id, label: c.name }))} />
          </Field>
          <Field label="Owner">
            <Select block value={f.v.owner} onChange={f.set('owner')} options={team.map((t) => ({ value: t.id, label: t.id === 'me' ? `${t.name} (you)` : t.name }))} />
          </Field>
        </div>
        <Field label="Status">
          <Segmented items={STATUS_ITEMS} value={f.v.status} onChange={f.set('status')} />
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" form="contact-form" className="btn accent">
          <Icon name="check" size={17} stroke={2.4} /> Save contact
        </button>
      </footer>
    </Modal>
  )
}

/* ---------------- New / edit task (Phase 14: POST /tasks, PATCH /tasks/:id) ---------------- */
const PRIORITIES = ['low', 'normal', 'high', 'urgent']

export function TaskModal({ open, onClose, status = 'todo', task, leadId, clientId, title }) {
  const { t } = useTranslation()
  const { toast, go } = useApp()
  const qc = useQueryClient()
  const people = usePeople()
  const me = (people.data ?? []).find((p) => p.isYou)
  // The due date and time are the salon's (its time zone), not the browser's (Phase 14 review).
  const { session } = useAuth()
  const tz = salonZone(session)
  const due = task?.dueAt ? formFromDue(task.dueAt, tz) : null
  const f = useForm({
    title: task?.title ?? title ?? '',
    description: task?.description ?? '',
    priority: task?.priority ?? 'normal',
    status: task?.status ?? status,
    date: due ? due.date : salonTomorrow(tz),
    time: due ? due.time : '17:00',
    assigneeUserId: task ? (task.assigneeUserId ?? '') : null,
  })
  const [errs, setErrs] = useState({})
  const assignee = f.v.assigneeUserId ?? me?.userId ?? ''
  const save = useMutation({
    mutationFn: (body) => api(task ? `/tasks/${task.id}` : '/tasks', { method: task ? 'PATCH' : 'POST', body }),
    onSuccess: (x) => {
      void qc.invalidateQueries({ queryKey: TASKS_KEY })
      toast({ title: task ? t('tasks.toast.saved') : t('tasks.toast.created'), body: x.title, icon: 'note', action: task ? undefined : { label: t('tasks.view'), run: () => go('tasks', x.id) } })
      onClose()
    },
    onError: (err) => setErrs({ ...fieldErrors(err), _: err.message }),
  })
  const submit = (e) => {
    e.preventDefault()
    if (!f.v.title.trim()) {
      f.setTried(true)
      shake(e)
      return
    }
    setErrs({})
    save.mutate({
      title: f.v.title.trim(),
      description: f.v.description.trim() || null,
      priority: f.v.priority,
      status: f.v.status,
      dueAt: dueFromForm(f.v.date, f.v.time, tz),
      assigneeUserId: assignee || null,
      ...(!task && leadId ? { leadId } : {}),
      ...(!task && clientId ? { clientId } : {}),
    })
  }
  return (
    <Modal open={open} onClose={onClose} title={task ? t('tasks.editTitle') : t('tasks.newTitle')} sub={t('tasks.newSub')} icon="note" width={520}>
      <form className="form" onSubmit={submit} id="task-form" noValidate>
        {errs._ && !Object.keys(errs).some((k) => k !== '_') ? <p className="form-error" role="alert">{errs._}</p> : null}
        <Field label={t('tasks.field.title')} hint={errs.title}>
          <input className={cx('input', ((f.tried && !f.v.title.trim()) || errs.title) && 'invalid')} value={f.v.title} onChange={f.set('title')} placeholder={t('tasks.titlePlaceholder')} autoFocus />
        </Field>
        <div className="field-row">
          <Field label={t('tasks.field.date')} hint={errs.dueAt}>
            <input className="input" type="date" value={f.v.date} onChange={f.set('date')} />
          </Field>
          <Field label={t('tasks.field.time')}>
            <input className="input" type="time" value={f.v.time} onChange={f.set('time')} disabled={!f.v.date} />
          </Field>
        </div>
        <Field label={t('tasks.field.priority')}>
          <Segmented items={PRIORITIES.map((p) => ({ value: p, label: t(`tasks.priority.${p}`) }))} value={f.v.priority} onChange={f.set('priority')} />
        </Field>
        <div className="field-row">
          <Field label={t('tasks.field.assignee')} hint={errs.assigneeUserId}>
            <Select block value={assignee} onChange={f.set('assigneeUserId')} options={[{ value: '', label: t('tasks.nobody') }, ...(people.data ?? []).map((p) => ({ value: p.userId, label: p.isYou ? t('leads.you', { name: p.name }) : p.name }))]} />
          </Field>
          <Field label={t('tasks.field.status')}>
            <Select block value={f.v.status} onChange={f.set('status')} options={TASK_STATUSES.map((s) => ({ value: s.id, label: t(`tasks.status.${s.id}`) }))} />
          </Field>
        </div>
        <Field label={t('tasks.field.description')} hint={errs.description}>
          <textarea className="input" rows={3} value={f.v.description} onChange={f.set('description')} />
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          {t('leads.cancel')}
        </button>
        <button type="submit" form="task-form" className="btn accent" disabled={save.isPending}>
          <Icon name={task ? 'check' : 'plus'} size={17} stroke={2.4} /> {task ? t('tasks.save') : t('tasks.add')}
        </button>
      </footer>
    </Modal>
  )
}

/* ---------------- New event ---------------- */
export function EventModal({ open, onClose, date }) {
  const { team, addEvent, toast, go } = useApp()
  const f = useForm({ title: '', date: date ?? isoDay(new Date()), start: '10:00', end: '10:30', type: 'client', tag: '', location: 'Video call', attendees: ['me'] })
  const bad = f.v.end <= f.v.start
  const toggle = (id) => f.setV((s) => ({ ...s, attendees: s.attendees.includes(id) ? s.attendees.filter((x) => x !== id || x === 'me') : [...s.attendees, id] }))
  const submit = (e) => {
    e.preventDefault()
    if (!f.v.title.trim() || bad) {
      f.setTried(true)
      shake(e)
      return
    }
    const ev = addEvent({ ...f.v, title: f.v.title.trim(), tag: f.v.tag || EVENT_TYPES.find((t) => t.id === f.v.type).label })
    toast({ title: 'Event booked', body: `${ev.title} · ${ev.start}`, icon: 'calendar', action: { label: 'Calendar', run: () => go('calendar') } })
    onClose()
  }
  return (
    <Modal open={open} onClose={onClose} title="New event" sub="Book a meeting, call or demo" icon="calendar" width={540}>
      <form className="form" onSubmit={submit} id="event-form">
        <Field label="Title">
          <input className={cx('input', f.tried && !f.v.title.trim() && 'invalid')} value={f.v.title} onChange={f.set('title')} placeholder="e.g. Discovery call with Lumen Labs" autoFocus />
        </Field>
        <Field label="Type">
          <Segmented items={EVENT_TYPES.map((t) => ({ value: t.id, label: t.label }))} value={f.v.type} onChange={f.set('type')} />
        </Field>
        <div className="field-row three">
          <Field label="Date">
            <input className="input" type="date" value={f.v.date} onChange={f.set('date')} />
          </Field>
          <Field label="Starts">
            <input className="input" type="time" value={f.v.start} onChange={f.set('start')} />
          </Field>
          <Field label="Ends" hint={f.tried && bad ? 'Must be after the start' : null}>
            <input className={cx('input', f.tried && bad && 'invalid')} type="time" value={f.v.end} onChange={f.set('end')} />
          </Field>
        </div>
        <Field label="Location">
          <input className="input" value={f.v.location} onChange={f.set('location')} placeholder="Video call, office, phone…" />
        </Field>
        <Field label="Attendees">
          <div className="pick-people">
            {team.map((t) => (
              <button key={t.id} type="button" className={cx('pick-person', f.v.attendees.includes(t.id) && 'on')} onClick={() => toggle(t.id)} aria-pressed={f.v.attendees.includes(t.id)}>
                <Avatar name={t.name} hue={t.hue} size={28} />
                <span>{t.id === 'me' ? 'You' : t.name.split(' ')[0]}</span>
              </button>
            ))}
          </div>
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" form="event-form" className="btn accent">
          <Icon name="calendar" size={17} /> Book event
        </button>
      </footer>
    </Modal>
  )
}

/* ---------------- New board ---------------- */
const BOARD_LINKS = NAV.filter((n) => n.id !== 'dashboard').map((n) => ({ value: n.id, label: n.label, icon: n.icon }))
export function BoardModal({ open, onClose }) {
  const { addBoard, toast } = useApp()
  const f = useForm({ title: '', sub: '', art: 'planner', to: 'deals' })
  const submit = (e) => {
    e.preventDefault()
    if (!f.v.title.trim()) {
      f.setTried(true)
      shake(e)
      return
    }
    addBoard({ ...f.v, title: f.v.title.trim(), sub: f.v.sub.trim() || `Opens ${BOARD_LINKS.find((b) => b.value === f.v.to).label}` })
    toast({ title: 'Board added', body: `“${f.v.title.trim()}” is pinned to your dashboard`, icon: 'grid' })
    onClose()
    window.setTimeout(() => {
      const strip = document.querySelector('.boards')
      strip?.scrollTo({ left: strip.scrollWidth, behavior: 'smooth' })
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }, 120)
  }
  return (
    <Modal open={open} onClose={onClose} title="Add new board" sub="Pin a shortcut card to the top of your dashboard" icon="grid" width={560}>
      <form className="form" onSubmit={submit} id="board-form">
        <div className="field-row">
          <Field label="Title">
            <input className={cx('input', f.tried && !f.v.title.trim() && 'invalid')} value={f.v.title} onChange={f.set('title')} placeholder="e.g. Renewals Q1" autoFocus maxLength={28} />
          </Field>
          <Field label="Opens">
            <Select block value={f.v.to} onChange={f.set('to')} options={BOARD_LINKS} />
          </Field>
        </div>
        <Field label="Description">
          <input className="input" value={f.v.sub} onChange={f.set('sub')} placeholder="A short line under the title" maxLength={42} />
        </Field>
        <Field label="Illustration">
          <div className="art-pick">
            {ART_KEYS.map((k) => (
              <button key={k} type="button" className={cx('art-opt', f.v.art === k && 'on')} onClick={() => f.set('art')(k)} aria-pressed={f.v.art === k} aria-label={k}>
                <Illustration name={k} />
              </button>
            ))}
          </div>
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" form="board-form" className="btn solid">
          <Icon name="plus" size={17} stroke={2.4} /> Add board
        </button>
      </footer>
    </Modal>
  )
}

/* ---------------- New assignment ---------------- */
const TONES = [
  { value: 'green', label: 'Green' },
  { value: 'accent', label: 'Accent' },
  { value: 'blue', label: 'Blue' },
  { value: 'amber', label: 'Amber' },
]
export function AssignmentModal({ open, onClose, edit }) {
  const { team, addAssignment, updateAssignment, toast } = useApp()
  const f = useForm(
    edit
      ? { ...edit, tags: edit.tags.join(', ') }
      : { title: '', tags: 'Proposal, Enterprise', priority: 'High', label: 'Contract review', tone: 'green', assignee: 'r1' },
  )
  const submit = (e) => {
    e.preventDefault()
    if (!f.v.title.trim()) {
      f.setTried(true)
      shake(e)
      return
    }
    const row = { ...f.v, title: f.v.title.trim(), tags: f.v.tags.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3) }
    if (edit) updateAssignment(edit.id, row)
    else addAssignment(row)
    toast({ title: edit ? 'Assignment updated' : 'Assignment added', body: row.title, icon: 'edit' })
    onClose()
  }
  return (
    <Modal open={open} onClose={onClose} title={edit ? 'Edit assignment' : 'New assignment'} sub="Hand a piece of work to a teammate" icon="edit" width={520}>
      <form className="form" onSubmit={submit} id="assign-form">
        <Field label="What needs doing">
          <input className={cx('input', f.tried && !f.v.title.trim() && 'invalid')} value={f.v.title} onChange={f.set('title')} placeholder="e.g. Design a packaging concept" autoFocus />
        </Field>
        <div className="field-row">
          <Field label="Tags" hint="Comma separated">
            <input className="input" value={f.v.tags} onChange={f.set('tags')} />
          </Field>
          <Field label="Assignee">
            <Select block value={f.v.assignee} onChange={f.set('assignee')} options={team.map((t) => ({ value: t.id, label: t.name }))} />
          </Field>
        </div>
        <div className="field-row">
          <Field label="Label">
            <input className="input" value={f.v.label} onChange={f.set('label')} />
          </Field>
          <Field label="Label colour">
            <Select block value={f.v.tone} onChange={f.set('tone')} options={TONES} />
          </Field>
        </div>
        <Field label="Priority">
          <Segmented items={['Low', 'Medium', 'High']} value={f.v.priority} onChange={f.set('priority')} />
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" form="assign-form" className="btn accent">
          <Icon name="check" size={17} stroke={2.4} /> {edit ? 'Save changes' : 'Add assignment'}
        </button>
      </footer>
    </Modal>
  )
}

/* ---------------- Compose email ---------------- */
export function ComposeModal({ open, onClose, to, subject = '' }) {
  const { contacts, setEmails, user, toast, log } = useApp()
  const f = useForm({ to: to ?? contacts[0].id, subject, body: '' })
  const contact = contacts.find((c) => c.id === f.v.to)
  const [sending, setSending] = useState(false)
  const submit = (e) => {
    e.preventDefault()
    if (!f.v.subject.trim() || !f.v.body.trim()) {
      f.setTried(true)
      shake(e)
      return
    }
    setSending(true)
    window.setTimeout(() => {
      setEmails((list) => [
        { id: `m${uid()}`, folder: 'sent', from: user.name, to: contact.name, email: contact.email, company: contact.company, subject: f.v.subject.trim(), body: f.v.body.split('\n\n'), time: Date.now(), unread: false, starred: false, labels: [] },
        ...list,
      ])
      log({ type: 'email', icon: 'send', tone: 'blue', title: 'Email sent', body: `“${f.v.subject.trim()}” to ${contact.name}` })
      toast({ title: 'Email sent', body: `To ${contact.name}`, icon: 'send' })
      onClose()
    }, 700)
  }
  return (
    <Modal open={open} onClose={onClose} title="New email" sub={contact ? contact.email : ''} icon="send" width={580}>
      <form className="form" onSubmit={submit} id="compose-form">
        <Field label="To">
          <Select block value={f.v.to} onChange={f.set('to')} options={contacts.map((c) => ({ value: c.id, label: `${c.name} — ${c.email}` }))} />
        </Field>
        <Field label="Subject">
          <input className={cx('input', f.tried && !f.v.subject.trim() && 'invalid')} value={f.v.subject} onChange={f.set('subject')} placeholder="Quick follow-up" autoFocus={!subject} />
        </Field>
        <Field label="Message">
          <textarea className={cx('input', f.tried && !f.v.body.trim() && 'invalid')} rows={6} value={f.v.body} onChange={f.set('body')} placeholder={`Hi ${contact?.name.split(' ')[0] ?? 'there'},`} autoFocus={!!subject} />
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          Discard
        </button>
        <button type="submit" form="compose-form" className="btn accent" disabled={sending}>
          <Icon name={sending ? 'refresh' : 'send'} size={17} className={sending ? 'spin' : ''} /> {sending ? 'Sending…' : 'Send email'}
        </button>
      </footer>
    </Modal>
  )
}

/* ---------------- Invite teammate ---------------- */
export function InviteModal({ open, onClose }) {
  const { toast } = useApp()
  const f = useForm({ email: '', role: 'Member' })
  const ok = /^\S+@\S+\.\S+$/.test(f.v.email)
  const submit = (e) => {
    e.preventDefault()
    if (!ok) {
      f.setTried(true)
      shake(e)
      return
    }
    toast({ title: 'Invite sent', body: `${f.v.email} will join as ${f.v.role}`, icon: 'send' })
    onClose()
  }
  return (
    <Modal open={open} onClose={onClose} title="Invite a teammate" sub="They’ll get an email with a link to join" icon="userPlus" width={460}>
      <form className="form" onSubmit={submit} id="invite-form">
        <Field label="Email address">
          <input className={cx('input', f.tried && !ok && 'invalid')} type="email" value={f.v.email} onChange={f.set('email')} placeholder="name@company.com" autoFocus />
        </Field>
        <Field label="Role">
          <Segmented items={['Member', 'Manager', 'Admin']} value={f.v.role} onChange={f.set('role')} />
        </Field>
      </form>
      <footer className="modal-foot flush">
        <button type="button" className="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" form="invite-form" className="btn accent">
          <Icon name="send" size={17} /> Send invite
        </button>
      </footer>
    </Modal>
  )
}
