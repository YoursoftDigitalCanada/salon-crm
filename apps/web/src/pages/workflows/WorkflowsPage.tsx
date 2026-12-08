// Automations → Workflows (PLAN.md §2I "Workflow builder: trigger → conditions → actions … on/off, run log", review
// log #45-46): the salon's workflows on the theme's workflow cards, switched on and off in place, built and changed in
// the theme's builder dialog, and each one's runs, step by step.
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isMarketingEvent } from '@salon/domain'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BEFORE_END_DAYS,
  BEFORE_END_TRIGGERS,
  MESSAGE_TRIGGER,
  NO_VISIT_DAYS,
  WORKFLOW_MAX_CONDITIONS,
  WORKFLOW_MAX_STEPS,
  WORKFLOW_MESSAGES,
  WORKFLOW_TRIGGERS,
  type WorkflowCallReason,
  type WorkflowCondition,
  type WorkflowMessage,
  workflowSaveSchema,
  type WorkflowStep,
  type WorkflowTrigger,
} from '@salon/shared'
import { Alert, apiFields, useErrorText } from '../../auth/kit'
import { Card, Chip, CountUp, Empty, Icon, Menu, Modal, PageHead, Toggle } from '../../components/typed'
import { api } from '../../lib/api'
import { type Tag, useNav, useTags } from '../clients/data'
import { Confirm } from '../settings/common'
import { callReasonsFor, fitCallReason, ownCallReason } from './callReasons'
import { AutomationTabs } from './Tabs'
import '../../styles/pages/workflows.css'
import './messaging.css'

export interface Workflow {
  id: string
  name: string
  triggerType: WorkflowTrigger
  triggerConfig: { days?: number }
  conditions: WorkflowCondition[]
  steps: WorkflowStep[]
  isActive: boolean
  presetKey: string | null
  runs: number
  lastRunAt: string | null
}
type Outcome = 'conditions' | 'sent' | 'skipped' | 'waiting' | 'tagged' | 'task' | 'mocked' | 'call_queued' | 'failed' | 'done'
interface Run {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  client: { id: string; name: string | null } | null
  nextRunAt: string | null
  log: { at: string; step: number | null; outcome: Outcome; detail?: string }[]
  createdAt: string
}

const KEY = ['workflows'] as const
const TRIGGER_ICON: Record<WorkflowTrigger, string> = {
  'appointment.completed': 'checkCircle',
  'appointment.no_show': 'flag',
  'client.birthday': 'gift',
  'client.no_visit': 'clock',
  'client.rebook_due': 'calendar',
  'client.package_expiring': 'layers',
  'client.membership_ending': 'crown',
}
/** The trigger's words: workflows.trigger.<key>. */
const TRIGGER_KEY: Record<WorkflowTrigger, string> = {
  'appointment.completed': 'completed',
  'appointment.no_show': 'noShow',
  'client.birthday': 'birthday',
  'client.no_visit': 'noVisit',
  'client.rebook_due': 'rebookDue',
  'client.package_expiring': 'packageExpiring',
  'client.membership_ending': 'membershipEnding',
}
/** Triggers counted in days before something ends (review log #67), with how many days the owner picks. */
const beforeEnd = (tr: WorkflowTrigger) => (BEFORE_END_TRIGGERS as readonly WorkflowTrigger[]).includes(tr)
const hasDays = (tr: WorkflowTrigger) => tr === 'client.no_visit' || beforeEnd(tr)
/** The message a trigger brings when it replaces one that can't follow it. */
const OWN_MESSAGE = (tr: WorkflowTrigger): WorkflowMessage =>
  (Object.entries(MESSAGE_TRIGGER).find(([, v]) => v?.trigger === tr)?.[0] as WorkflowMessage | undefined) ?? (tr === 'client.birthday' ? 'birthday' : 'reactivation')
const fits = (m: WorkflowMessage, tr: WorkflowTrigger) => !MESSAGE_TRIGGER[m] || MESSAGE_TRIGGER[m]!.trigger === tr
const STEP_ICON: Record<WorkflowStep['type'], string> = { send_message: 'send', send_whatsapp: 'chat', ai_call: 'phone', wait: 'clock', add_tag: 'tag', create_task: 'check' }
const STATUS_TONE: Record<Run['status'], string> = { queued: 'amber', running: 'accent', completed: 'green', failed: 'red' }

/** Every message in a zod error, by its whole path ("steps.0.event"). */
const issuesByPath = (issues: { path: PropertyKey[]; message: string }[]) => {
  const out: Record<string, string> = {}
  for (const i of issues) {
    const k = i.path.map(String).join('.')
    if (!out[k]) out[k] = i.message
  }
  return out
}

function useWords() {
  const { t } = useTranslation()
  const tags = useTags(true)
  const tagName = (id: string) => (tags.data ?? []).find((x) => x.id === id)?.name ?? t('workflows.tagGone')
  const trigger = (w: Pick<Workflow, 'triggerType' | 'triggerConfig'>) =>
    w.triggerType === 'client.no_visit'
      ? t('workflows.trigger.noVisitDays', { count: w.triggerConfig.days ?? 0 })
      : beforeEnd(w.triggerType)
        ? t(`workflows.trigger.${TRIGGER_KEY[w.triggerType]}Days`, { count: w.triggerConfig.days ?? 0 })
        : t(`workflows.trigger.${TRIGGER_KEY[w.triggerType]}`)
  const step = (s: WorkflowStep) =>
    s.type === 'send_message'
      ? t('workflows.step.sendThe', { message: t(`messaging.events.${s.event}`) })
      : s.type === 'send_whatsapp'
        ? t('workflows.step.whatsappThe', { message: t(`messaging.events.${s.event}`) })
      : s.type === 'ai_call'
        ? t('workflows.step.callFor', { reason: t(`workflows.callReason.${s.reason}`) })
      : s.type === 'wait'
        ? t('workflows.step.waitHours', { count: s.hours })
        : s.type === 'add_tag'
          ? t('workflows.step.tagWith', { tag: tagName(s.tagId) })
          : t('workflows.step.taskTitled', { title: s.title })
  const condition = (c: WorkflowCondition) =>
    c.type === 'min_visits' ? t('workflows.condition.minVisitsCount', { count: c.count }) : t(`workflows.condition.${c.type === 'has_tag' ? 'hasTagNamed' : 'lacksTagNamed'}`, { tag: tagName(c.tagId) })
  return { trigger, step, condition, tags: tags.data ?? [] }
}

/* ---------------- the trigger → steps row (the theme's) ---------------- */
function FlowRow({ w, compact = false }: { w: Pick<Workflow, 'triggerType' | 'triggerConfig' | 'steps'>; compact?: boolean }) {
  const words = useWords()
  const nodes = [
    { icon: TRIGGER_ICON[w.triggerType], label: words.trigger(w), kind: 'trigger' },
    ...w.steps.map((s) => ({ icon: STEP_ICON[s.type], label: words.step(s), kind: 'step' })),
  ]
  return (
    <div className={`flow${compact ? ' compact' : ''}`}>
      {nodes.map((n, i) => (
        <div key={`${n.kind}-${i}`} className="flow-seg" style={{ ['--i' as string]: i }}>
          {i > 0 ? (
            <i className="flow-link">
              <b />
            </i>
          ) : null}
          <div className={`flow-node ${n.kind}`}>
            <span className="flow-ic">
              <Icon name={n.icon} size={compact ? 15 : 17} stroke={1.9} />
            </span>
            <small>{n.label}</small>
          </div>
        </div>
      ))}
    </div>
  )
}

/* ---------------- page ---------------- */
export function WorkflowsPage() {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: KEY, queryFn: () => api<{ data: Workflow[] }>('/workflows').then((r) => r.data) })
  const [editing, setEditing] = useState<Workflow | 'new' | null>(null)
  const [deleting, setDeleting] = useState<Workflow | null>(null)
  const [runsOf, setRunsOf] = useState<Workflow | null>(null)
  const rows = list.data ?? []
  const when = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' })

  const toggle = useMutation({
    mutationFn: ({ w, on }: { w: Workflow; on: boolean }) => api<Workflow>(`/workflows/${w.id}/active`, { method: 'PATCH', body: { isActive: on } }),
    onSuccess: (w) => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t(w.isActive ? 'workflows.on' : 'workflows.off', { name: w.name }), icon: w.isActive ? 'play' : 'pause' })
    },
    onError: (err) => toast({ title: errorText(err), icon: 'info', tone: 'danger' }),
  })

  const active = rows.filter((w) => w.isActive).length
  const runs = rows.reduce((n, w) => n + w.runs, 0)

  return (
    <div className="wf-page">
      <PageHead title={t('messaging.title')} sub={t('workflows.sub')}>
        <button type="button" className="btn accent" onClick={() => setEditing('new')}>
          <Icon name="plus" size={17} stroke={2.4} /> {t('workflows.create')}
        </button>
      </PageHead>
      <AutomationTabs current="automations" />
      {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}

      <section className="wf-kpis">
        <Card className="wk" d={80}>
          <span className="wk-ic">
            <Icon name="bolt" size={18} />
          </span>
          <small>{t('workflows.kpi.active')}</small>
          <strong data-testid="wf-active">
            <CountUp value={active} /> <em>/ {rows.length}</em>
          </strong>
        </Card>
        <Card className="wk" d={160}>
          <span className="wk-ic green">
            <Icon name="refresh" size={18} />
          </span>
          <small>{t('workflows.kpi.runs')}</small>
          <strong>
            <CountUp value={runs} />
          </strong>
        </Card>
      </section>

      {list.data && !rows.length ? (
        <Card className="wf-empty" d={240}>
          <Empty
            icon="workflow"
            title={t('workflows.empty')}
            body={t('workflows.emptyBody')}
            action={
              <button type="button" className="btn accent sm" onClick={() => setEditing('new')}>
                {t('workflows.create')}
              </button>
            }
          />
        </Card>
      ) : (
        <div className="wf-grid">
          {rows.map((w, i) => (
            <Card key={w.id} className={`wf${w.isActive ? '' : ' off'}`} d={240 + i * 60} aria-label={w.name}>
              <header className="wf-head">
                <span className="wf-ic">
                  <Icon name={TRIGGER_ICON[w.triggerType]} size={19} />
                </span>
                <div className="wf-title">
                  <h4>{w.name}</h4>
                  <span className="wf-sub">
                    {w.presetKey ? <Chip className="sm">{t('workflows.ready')}</Chip> : null}
                    {w.steps.some((s) => (s.type === 'send_message' || s.type === 'send_whatsapp') && isMarketingEvent(s.event)) ? <Chip tone="amber" className="sm">{t('messaging.templates.marketing')}</Chip> : null}
                    <span>{w.lastRunAt ? t('workflows.lastRun', { when: when.format(new Date(w.lastRunAt)) }) : t('workflows.neverRun')}</span>
                  </span>
                </div>
                <Toggle on={w.isActive} onChange={(on) => toggle.mutate({ w, on })} label={t(w.isActive ? 'workflows.turnOff' : 'workflows.turnOn', { name: w.name })} />
                <Menu
                  label={t('workflows.actionsFor', { name: w.name })}
                  align="end"
                  items={[
                    { label: t('workflows.edit'), icon: 'edit', run: () => setEditing(w) },
                    { label: t('workflows.runLog'), icon: 'list', run: () => setRunsOf(w) },
                    'divider',
                    { label: t('workflows.delete'), icon: 'trash', tone: 'danger', run: () => setDeleting(w) },
                  ]}
                />
              </header>
              <FlowRow w={w} />
              <footer className="wf-foot">
                <span className="wf-stat">
                  <b>{w.runs}</b> {t('workflows.runsCount', { count: w.runs })}
                </span>
                <span className="grow" />
                <button type="button" className="btn sm outline" onClick={() => setRunsOf(w)}>
                  <Icon name="list" size={14} /> {t('workflows.runLog')}
                </button>
              </footer>
            </Card>
          ))}
        </div>
      )}

      {editing ? <Builder key={editing === 'new' ? 'new' : editing.id} init={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      {runsOf ? <RunLog w={runsOf} onClose={() => setRunsOf(null)} /> : null}
      {deleting ? (
        <Confirm
          title={t('workflows.deleteTitle', { name: deleting.name })}
          body={t('workflows.deleteBody')}
          action={t('workflows.delete')}
          run={() => api(`/workflows/${deleting.id}`, { method: 'DELETE' }).then(() => qc.invalidateQueries({ queryKey: KEY }))}
          onClose={() => setDeleting(null)}
        />
      ) : null}
    </div>
  )
}

/* ---------------- builder (the theme's dialog) ---------------- */
type Keyed<T> = T & { key: number }
let seq = 0
const keyed = <T,>(x: T): Keyed<T> => ({ ...x, key: ++seq })

function Builder({ init, onClose }: { init: Workflow | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const words = useWords()
  const tags = words.tags
  const [name, setName] = useState(init?.name ?? '')
  const [trigger, setTrigger] = useState<WorkflowTrigger>(init?.triggerType ?? 'appointment.completed')
  const [days, setDays] = useState(String(init?.triggerConfig.days ?? 60))
  const [conditions, setConditions] = useState(() => (init?.conditions ?? []).map(keyed))
  const [steps, setSteps] = useState<Keyed<WorkflowStep>[]>(() => (init?.steps ?? [{ type: 'send_message', event: 'thank_you' } as WorkflowStep]).map(keyed))
  const [errors, setErrors] = useState<Record<string, string>>({})

  const body = {
    name,
    triggerType: trigger,
    triggerConfig: hasDays(trigger) ? { days: days.trim() === '' ? NaN : Number(days) } : {},
    conditions: conditions.map(({ key: _k, ...c }) => c),
    steps: steps.map(({ key: _k, ...s }) => s),
    isActive: init?.isActive ?? false,
  }
  const save = useMutation({
    mutationFn: (b: unknown) => (init ? api<Workflow>(`/workflows/${init.id}`, { method: 'PUT', body: b }) : api<Workflow>('/workflows', { body: b })),
    onSuccess: (w) => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t(init ? 'workflows.saved' : 'workflows.created', { name: w.name }), icon: 'check' })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = workflowSaveSchema.safeParse(body)
    if (!p.success) return setErrors(issuesByPath(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const firstTag = tags[0]?.id ?? ''
  // Errors name a step or condition by its place: when the list changes, they no longer point at the right one.
  const clearList = (prefix: 'steps' | 'conditions') => setErrors((e) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== prefix && !k.startsWith(`${prefix}.`))))
  const setStep = (i: number, s: WorkflowStep) => setSteps((l) => l.map((x, j) => (j === i ? { ...s, key: x.key } : x)))
  const setCondition = (i: number, c: WorkflowCondition) => setConditions((l) => l.map((x, j) => (j === i ? { ...c, key: x.key } : x)))
  const err = (k: string) => errors[k]
  const messages = WORKFLOW_MESSAGES.filter((m) => fits(m, trigger))
  const reasons = callReasonsFor(trigger)

  const tagSelect = (value: string, onChange: (v: string) => void, label: string, error?: string) => (
    <select className={`input sm${error ? ' invalid' : ''}`} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={error ? true : undefined}>
      {!tags.some((x: Tag) => x.id === value) ? <option value={value}>{t('workflows.chooseTag')}</option> : null}
      {tags.map((x: Tag) => (
        <option key={x.id} value={x.id}>
          {x.name}
        </option>
      ))}
    </select>
  )

  return (
    <Modal
      open
      onClose={onClose}
      title={init ? init.name : t('workflows.create')}
      sub={t('workflows.builderSub')}
      icon="workflow"
      width={720}
      className="wf-builder"
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="wf-form" className="btn accent" disabled={save.isPending}>
            <Icon name="check" size={16} stroke={2.2} /> {t('workflows.save')}
          </button>
        </>
      }
    >
      <form id="wf-form" className="form" onSubmit={submit} noValidate aria-label={t('workflows.builder')}>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <div className="field">
          <label className="field-label" htmlFor="wf-name">
            {t('workflows.name')}
          </label>
          <input id="wf-name" className={`input${err('name') ? ' invalid' : ''}`} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} aria-invalid={err('name') ? true : undefined} />
          {err('name') ? <small className="field-error">{err('name')}</small> : null}
        </div>

        <div className="field">
          <span className="field-label">{t('workflows.when')}</span>
          <div className="wb-triggers" role="radiogroup" aria-label={t('workflows.when')}>
            {WORKFLOW_TRIGGERS.map((tr) => (
              <button
                key={tr}
                type="button"
                role="radio"
                aria-checked={trigger === tr}
                className={`wb-trigger${trigger === tr ? ' on' : ''}`}
                onClick={() => {
                  setTrigger(tr)
                  // Days count from a different point for a lapse and before an end: each starts from its own default.
                  if (hasDays(tr) && beforeEnd(tr) !== beforeEnd(trigger)) setDays(beforeEnd(tr) ? '7' : '60')
                  // A thank-you needs a visit, a rebooking reminder its service, a package reminder its package…:
                  // another trigger swaps them for its own message, and an AI call it can't follow for its own reason.
                  const own = OWN_MESSAGE(tr)
                  setSteps((l) =>
                      l.map((s) =>
                        (s.type === 'send_message' || s.type === 'send_whatsapp') && !fits(s.event, tr)
                          ? { ...s, event: own }
                          : s.type === 'ai_call'
                            ? { ...s, reason: fitCallReason(s.reason, tr) }
                            : s,
                      ),
                    )
                }}
              >
                <span>
                  <Icon name={TRIGGER_ICON[tr]} size={17} />
                </span>
                {t(`workflows.trigger.${TRIGGER_KEY[tr]}`)}
              </button>
            ))}
          </div>
          {hasDays(trigger) ? (
            <div className="wb-inline">
              <label htmlFor="wf-days">{t(beforeEnd(trigger) ? 'workflows.daysBeforeLabel' : 'workflows.daysLabel')}</label>
              <input id="wf-days" className={`input sm${err('triggerConfig.days') ? ' invalid' : ''}`} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} aria-invalid={err('triggerConfig.days') ? true : undefined} />
              <small className={err('triggerConfig.days') ? 'field-error' : 'field-hint'}>
                {err('triggerConfig.days') ??
                  (beforeEnd(trigger) ? t(trigger === 'client.package_expiring' ? 'workflows.packageHint' : 'workflows.membershipHint', BEFORE_END_DAYS) : t('workflows.daysHint', NO_VISIT_DAYS))}
              </small>
            </div>
          ) : (
            <small className="field-hint">{t(trigger === 'client.birthday' ? 'workflows.birthdayHint' : trigger === 'client.rebook_due' ? 'workflows.rebookHint' : 'workflows.completedHint')}</small>
          )}
        </div>

        <div className="field">
          <span className="field-label">{t('workflows.onlyIf', { count: conditions.length, max: WORKFLOW_MAX_CONDITIONS })}</span>
          <ol className="wb-steps" aria-label={t('workflows.conditions')}>
            {conditions.map((c, i) => (
              <li key={c.key} data-testid="wf-condition">
                <em>{i + 1}</em>
                <Icon name={c.type === 'min_visits' ? 'star' : 'tag'} size={16} />
                <select className="input sm" aria-label={t('workflows.conditionKind')} value={c.type} onChange={(e) => setCondition(i, e.target.value === 'min_visits' ? { type: 'min_visits', count: 2 } : { type: e.target.value as 'has_tag' | 'lacks_tag', tagId: 'tagId' in c ? c.tagId : firstTag })}>
                  {(['has_tag', 'lacks_tag', 'min_visits'] as const).map((k) => (
                    <option key={k} value={k}>
                      {t(`workflows.condition.${k === 'has_tag' ? 'hasTag' : k === 'lacks_tag' ? 'lacksTag' : 'minVisits'}`)}
                    </option>
                  ))}
                </select>
                {c.type === 'min_visits' ? (
                  <input className={`input sm${err(`conditions.${i}.count`) ? ' invalid' : ''}`} inputMode="numeric" aria-label={t('workflows.visits')} value={Number.isNaN(c.count) ? '' : String(c.count)} onChange={(e) => setCondition(i, { type: 'min_visits', count: e.target.value === '' ? NaN : Number(e.target.value) })} />
                ) : (
                  tagSelect(c.tagId, (v) => setCondition(i, { type: c.type, tagId: v }), t('workflows.tag'), err(`conditions.${i}.tagId`))
                )}
                <button type="button" onClick={() => (setConditions((l) => l.filter((x) => x.key !== c.key)), clearList('conditions'))} aria-label={t('workflows.removeCondition', { n: i + 1 })}>
                  <Icon name="close" size={14} stroke={2.2} />
                </button>
                {err(`conditions.${i}.count`) || err(`conditions.${i}.tagId`) ? <small className="field-error">{err(`conditions.${i}.count`) ?? err(`conditions.${i}.tagId`)}</small> : null}
              </li>
            ))}
          </ol>
          <div className="wb-add">
            <button type="button" disabled={conditions.length >= WORKFLOW_MAX_CONDITIONS} onClick={() => setConditions((l) => [...l, keyed<WorkflowCondition>(firstTag ? { type: 'has_tag', tagId: firstTag } : { type: 'min_visits', count: 2 })])}>
              <Icon name="plus" size={13} stroke={2.6} /> {t('workflows.addCondition')}
            </button>
          </div>
        </div>

        <div className="field">
          <span className="field-label">{t('workflows.then', { count: steps.length, max: WORKFLOW_MAX_STEPS })}</span>
          <ol className="wb-steps" aria-label={t('workflows.steps')}>
            {steps.map((s, i) => {
              const e = err(`steps.${i}`) ?? err(`steps.${i}.event`) ?? err(`steps.${i}.reason`) ?? err(`steps.${i}.hours`) ?? err(`steps.${i}.tagId`) ?? err(`steps.${i}.title`) ?? err(`steps.${i}.dueInHours`)
              return (
                <li key={s.key} data-testid="wf-step">
                  <em>{i + 1}</em>
                  <Icon name={STEP_ICON[s.type]} size={16} />
                  {s.type === 'send_message' ? (
                    <select className="input sm" aria-label={t('workflows.message')} value={s.event} onChange={(ev) => setStep(i, { type: 'send_message', event: ev.target.value as WorkflowMessage })}>
                      {(messages.includes(s.event) ? messages : [s.event, ...messages]).map((m) => (
                        <option key={m} value={m}>
                          {t('workflows.step.sendThe', { message: t(`messaging.events.${m}`) })}
                        </option>
                      ))}
                    </select>
                  ) : s.type === 'send_whatsapp' ? (
                    <select className="input sm" aria-label={t('workflows.whatsappMessage')} value={s.event} onChange={(ev) => setStep(i, { type: 'send_whatsapp', event: ev.target.value as WorkflowMessage })}>
                      {(messages.includes(s.event) ? messages : [s.event, ...messages]).map((m) => (
                        <option key={m} value={m}>
                          {t('workflows.step.whatsappThe', { message: t(`messaging.events.${m}`) })}
                        </option>
                      ))}
                    </select>
                  ) : s.type === 'ai_call' ? (
                    <select className="input sm" aria-label={t('workflows.callReasonLabel')} value={s.reason} onChange={(ev) => setStep(i, { type: 'ai_call', reason: ev.target.value as WorkflowCallReason })}>
                      {(reasons.includes(s.reason) ? reasons : [s.reason, ...reasons]).map((r) => (
                        <option key={r} value={r}>
                          {t('workflows.step.callFor', { reason: t(`workflows.callReason.${r}`) })}
                        </option>
                      ))}
                    </select>
                  ) : s.type === 'wait' ? (
                    <>
                      <span>{t('workflows.step.wait')}</span>
                      <input className="input sm" inputMode="numeric" aria-label={t('workflows.hours')} value={Number.isNaN(s.hours) ? '' : String(s.hours)} onChange={(ev) => setStep(i, { type: 'wait', hours: ev.target.value === '' ? NaN : Number(ev.target.value) })} />
                      <span>{t('workflows.hoursUnit')}</span>
                    </>
                  ) : s.type === 'add_tag' ? (
                    <>
                      <span>{t('workflows.step.tag')}</span>
                      {tagSelect(s.tagId, (v) => setStep(i, { type: 'add_tag', tagId: v }), t('workflows.tag'), err(`steps.${i}.tagId`))}
                    </>
                  ) : (
                    <input className="input sm grow" aria-label={t('workflows.taskTitle')} placeholder={t('workflows.taskTitle')} maxLength={200} value={s.title} onChange={(ev) => setStep(i, { ...s, title: ev.target.value })} />
                  )}
                  <button type="button" onClick={() => (setSteps((l) => l.filter((x) => x.key !== s.key)), clearList('steps'))} aria-label={t('workflows.removeStep', { n: i + 1 })}>
                    <Icon name="close" size={14} stroke={2.2} />
                  </button>
                  {e ? <small className="field-error">{e}</small> : null}
                </li>
              )
            })}
          </ol>
          {err('steps') ? <small className="field-error">{err('steps')}</small> : null}
          <div className="wb-add">
            {(
              [
                ['send', () => ({ type: 'send_message', event: messages[0]! })],
                ['whatsapp', () => ({ type: 'send_whatsapp', event: messages[0]! })],
                ['call', () => ({ type: 'ai_call', reason: ownCallReason(trigger) })],
                ['wait', () => ({ type: 'wait', hours: 24 })],
                ['tag', () => ({ type: 'add_tag', tagId: firstTag })],
                ['task', () => ({ type: 'create_task', title: '', dueInHours: null })],
              ] as [string, () => WorkflowStep][]
            ).map(([k, make]) => (
              <button key={k} type="button" disabled={steps.length >= WORKFLOW_MAX_STEPS || (k === 'tag' && !firstTag)} onClick={() => (setSteps((l) => [...l, keyed(make())]), clearList('steps'))}>
                <Icon name="plus" size={13} stroke={2.6} /> {t(`workflows.add.${k}`)}
              </button>
            ))}
          </div>
        </div>

        <div className="wb-preview">
          <span className="eyebrow">{t('workflows.preview')}</span>
          <FlowRow w={{ triggerType: trigger, triggerConfig: { days: Number(days) || 0 }, steps: steps.map(({ key: _k, ...s }) => s) }} compact />
          {conditions.length ? <small className="muted">{t('workflows.onlyWhen', { list: conditions.map((c) => words.condition(c)).join(' · ') })}</small> : null}
        </div>
      </form>
    </Modal>
  )
}

/* ---------------- run log ---------------- */
function RunLog({ w, onClose }: { w: Workflow; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const words = useWords()
  const q = useQuery({ queryKey: [...KEY, w.id, 'runs'], queryFn: () => api<{ data: Run[] }>(`/workflows/${w.id}/runs?limit=50`).then((r) => r.data) })
  const when = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' })
  const line = (l: Run['log'][number]) => {
    const step = l.step !== null ? w.steps[l.step] : undefined
    const what = step ? words.step(step) : ''
    switch (l.outcome) {
      case 'conditions':
        return t('workflows.log.conditions')
      case 'sent':
        return t('workflows.log.sent', { what, channels: (l.detail ?? '').split(',').filter(Boolean).map((c) => t(`messaging.channels.${c}`)).join(', ') })
      case 'skipped':
        return t(`workflows.log.${({ no_consent: 'noConsent', no_whatsapp: 'noWhatsapp', no_template: 'noTemplate' } as Record<string, string>)[l.detail ?? ''] ?? 'noContact'}`, { what })
      case 'waiting':
        return t('workflows.log.waiting', { count: Number(l.detail ?? 0) })
      case 'tagged':
        return t('workflows.log.tagged', { tag: l.detail ?? '' })
      case 'task':
        return t('workflows.log.task', { title: l.detail ?? '' })
      case 'mocked':
        return t('workflows.log.whatsappLater', { what })
      case 'call_queued':
        return t('workflows.log.callQueued', { what })
      case 'failed':
        return t('workflows.log.failed', { reason: l.detail === 'client_gone' ? t('workflows.log.clientGone') : l.detail === 'tag_gone' ? t('workflows.tagGone') : (l.detail ?? '') })
      default:
        return t('workflows.log.done')
    }
  }
  return (
    <Modal open onClose={onClose} title={t('workflows.runLogOf', { name: w.name })} sub={t('workflows.runLogSub')} icon="list" width={680}>
      {q.error ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {q.data && !q.data.length ? <Empty icon="workflow" title={t('workflows.noRuns')} body={t('workflows.noRunsBody')} /> : null}
      <ul className="cl-note-list" aria-label={t('workflows.runs')}>
        {(q.data ?? []).map((r) => (
          <li key={r.id} className="cl-note" data-testid="wf-run">
            <div className="cl-note-head">
              <Chip tone={STATUS_TONE[r.status]}>{t(`workflows.status.${r.status}`)}</Chip>
              <strong>{r.client?.name ?? t('workflows.clientGone')}</strong>
              <small className="muted">{when.format(new Date(r.createdAt))}</small>
            </div>
            <ol className="wf-run-log">
              {r.log.map((l, i) => (
                <li key={i}>{line(l)}</li>
              ))}
              {r.status === 'queued' && r.nextRunAt ? <li className="muted">{t('workflows.log.next', { when: when.format(new Date(r.nextRunAt)) })}</li> : null}
            </ol>
          </li>
        ))}
      </ul>
    </Modal>
  )
}
