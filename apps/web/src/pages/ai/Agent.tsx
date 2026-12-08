import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, CardHead, Empty, Icon, Modal, PageHead } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { useNav } from '../clients/data'
import { TestCallCard } from '../settings/AiReceptionistPanel'
import { Confirm, Pick } from '../settings/common'
import { AFTER_HOURS_MODES, type Agent, AGENT_LANGUAGES, AGENT_STATUSES, AGENT_TOOLS, AGENT_VOICES, AGENTS_KEY, type AgentSummary, reminderHoursOf, TURN_TAKING, type TurnTaking, turnTakingOf, vadConfigOf } from './data'
import { AiTabs } from './Tabs'

interface Draft {
  name: string
  status: string
  language: string
  voice: string
  greeting: string
  persona: string
  transferNumber: string
  afterHoursMode: string
  allTools: boolean
  enabledTools: string[]
  turnTaking: TurnTaking
  eagerness: string
  silenceMs: string
  reminderHours: string
}
const draftOf = (a: Agent): Draft => ({
  name: a.name,
  status: a.status,
  language: a.language,
  voice: a.voice ?? 'alloy',
  greeting: a.greeting ?? '',
  persona: a.persona ?? '',
  transferNumber: a.transferNumber ?? '',
  afterHoursMode: a.afterHoursMode ?? '',
  allTools: a.enabledTools.length === 0,
  enabledTools: a.enabledTools.length ? a.enabledTools : [...AGENT_TOOLS],
  turnTaking: turnTakingOf(a.vadConfig),
  eagerness: typeof a.vadConfig.eagerness === 'string' ? a.vadConfig.eagerness : '',
  silenceMs: typeof a.vadConfig.silenceDurationMs === 'number' ? String(a.vadConfig.silenceDurationMs) : '',
  reminderHours: a.reminderCallAfterHours == null ? '' : String(a.reminderCallAfterHours),
})

/**
 * AI Agent (PLAN.md §2O "AI Agent page: voice, persona, greeting, language, business hours behaviour, transfer number,
 * which tools are enabled", §8 "… browser test call"): the salon's AI receptionists, one at a time, and the browser
 * test call (Settings → AI receptionist's card). Fields as ai-agent-platform's agent form (name, language, voice,
 * instructions, status) plus what the salon's voice service reads (greeting, transfer number, tools, turn-taking).
 */
export function AgentPage() {
  const { t } = useTranslation()
  const [adding, setAdding] = useState(false)
  const [picked, setPicked] = useState('')
  const list = useQuery({ queryKey: AGENTS_KEY, queryFn: () => api<{ data: AgentSummary[] }>('/agents').then((r) => r.data) })
  const agents = list.data ?? []
  const current = agents.find((a) => a.id === picked) ?? agents[0]

  return (
    <>
      <PageHead title={t('ai.title')} sub={t('ai.agent.sub')}>
        <button type="button" className="btn accent" onClick={() => setAdding(true)}>
          <Icon name="plus" size={16} /> {t('ai.agent.add')}
        </button>
      </PageHead>
      <AiTabs current="agent" />
      {list.error ? (
        <Card className="st-card">
          <PendingError error={list.error} retry={() => void list.refetch()} />
        </Card>
      ) : !list.data ? (
        <Card className="st-card">
          <p className="field-hint">{t('common.loading')}</p>
        </Card>
      ) : !current ? (
        <Card className="st-card">
          <Empty
            icon="sparkle"
            title={t('ai.agent.none')}
            body={t('ai.agent.noneBody')}
            action={
              <button type="button" className="btn accent" onClick={() => setAdding(true)}>
                <Icon name="plus" size={16} /> {t('ai.agent.add')}
              </button>
            }
          />
        </Card>
      ) : (
        <div className="st-stack">
          {agents.length > 1 ? (
            <Card className="st-card">
              <div className="form st-fields">
                <Pick label={t('ai.agent.pick')} value={current.id} onChange={setPicked}>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </Pick>
              </div>
            </Card>
          ) : null}
          <AgentEditor key={current.id} id={current.id} onDeleted={() => setPicked('')} />
          <TestCallCard agents={agents} />
        </div>
      )}
      {adding ? <AddAgent onClose={() => setAdding(false)} onAdded={(id) => setPicked(id)} /> : null}
    </>
  )
}

function PendingError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  return (
    <>
      <Alert tone="error">{errorText(error)}</Alert>
      <button type="button" className="btn soft" onClick={retry}>
        {t('common.tryAgain')}
      </button>
    </>
  )
}

/** A new receptionist: a name is enough; it starts as a draft with the standard settings. */
function AddAgent({ onClose, onAdded }: { onClose: () => void; onAdded: (id: string) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const add = useMutation({
    mutationFn: () => api<Agent>('/agents', { body: { name } }),
    onSuccess: (a) => {
      void qc.invalidateQueries({ queryKey: AGENTS_KEY })
      void qc.invalidateQueries({ queryKey: ['settings', 'agents'] })
      toast({ title: t('ai.agent.added', { name: a.name }), icon: 'sparkle' })
      onAdded(a.id)
      onClose()
    },
  })
  const fields = add.error ? apiFields(add.error) : {}
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.mutate()
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t('ai.agent.add')}
      sub={t('ai.agent.addSub')}
      icon="sparkle"
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="agent-add" className="btn accent" disabled={add.isPending}>
            {t('ai.agent.create')}
          </button>
        </>
      }
    >
      <form id="agent-add" className="form" onSubmit={submit} noValidate aria-label={t('ai.agent.add')}>
        <TextField label={t('ai.agent.f.name')} value={name} maxLength={100} autoFocus onChange={(e) => setName(e.target.value)} error={fields.name} placeholder={t('ai.agent.f.namePlaceholder')} />
        {add.error && !Object.keys(fields).length ? <Alert tone="error">{errorText(add.error)}</Alert> : null}
      </form>
    </Modal>
  )
}

function AgentEditor({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { go, toast } = useNav()
  const qc = useQueryClient()
  const one = useQuery({ queryKey: [...AGENTS_KEY, id], queryFn: () => api<Agent>(`/agents/${id}`) })
  // What the form shows: the saved receptionist until something is changed.
  const [edits, setEdits] = useState<Draft | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [deleting, setDeleting] = useState(false)
  const save = useMutation({
    mutationFn: (body: unknown) => api<Agent>(`/agents/${id}`, { method: 'PATCH', body }),
    onSuccess: (a) => {
      qc.setQueryData([...AGENTS_KEY, id], (old: Agent | undefined) => ({ ...old, ...a }))
      void qc.invalidateQueries({ queryKey: AGENTS_KEY, exact: true })
      void qc.invalidateQueries({ queryKey: ['settings', 'agents'] })
      setEdits(null)
      setErrors({})
      toast({ title: t('ai.agent.saved', { name: a.name }), icon: 'checkCircle', tone: 'success' })
    },
    onError: (err) => setErrors(apiFields(err)),
  })

  if (one.error) return <Card className="st-card"><PendingError error={one.error} retry={() => void one.refetch()} /></Card>
  if (!one.data) return <Card className="st-card"><p className="field-hint">{t('common.loading')}</p></Card>
  const d = edits ?? draftOf(one.data)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setEdits({ ...d, [k]: v })
  const toggleTool = (tool: string, on: boolean) => set('enabledTools', on ? [...d.enabledTools, tool] : d.enabledTools.filter((x) => x !== tool))
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const reminderCallAfterHours = reminderHoursOf(d.reminderHours)
    const problems: Record<string, string> = {}
    if (!d.allTools && !d.enabledTools.length) problems.enabledTools = t('ai.agent.noTools')
    if (reminderCallAfterHours === undefined) problems.reminderCallAfterHours = t('ai.agent.f.reminderCallWhole')
    setErrors(problems)
    if (Object.keys(problems).length) return
    save.mutate({
      name: d.name,
      status: d.status,
      language: d.language,
      voice: d.voice,
      greeting: d.greeting,
      persona: d.persona,
      transferNumber: d.transferNumber.trim(),
      afterHoursMode: d.afterHoursMode || null,
      enabledTools: d.allTools ? [] : AGENT_TOOLS.filter((x) => d.enabledTools.includes(x)),
      vadConfig: vadConfigOf(d.turnTaking, d.eagerness, d.silenceMs, one.data.vadConfig),
      reminderCallAfterHours,
    })
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const numbers = one.data.phoneNumbers ?? []

  return (
    <form onSubmit={submit} noValidate aria-label={one.data.name} className="st-stack" data-testid="agent-form">
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      <fieldset disabled={save.isPending} className="st-fieldset">
        <Card className="st-card" d={60}>
          <CardHead title={t('ai.agent.who')} sub={numbers.length ? t('ai.agent.answers', { numbers: numbers.map((n) => n.e164).join(', ') }) : t('ai.agent.noNumbers')}>
            <button type="button" className="btn ghost sm" onClick={() => go('ai', 'numbers')}>
              <Icon name="phone" size={14} /> {t('ai.tabs.numbers')}
            </button>
          </CardHead>
          <div className="form st-fields">
            <div className="field-row">
              <TextField label={t('ai.agent.f.name')} value={d.name} maxLength={100} onChange={(e) => set('name', e.target.value)} error={errors.name} />
              <Pick label={t('ai.agent.f.status')} value={d.status} onChange={(v) => set('status', v)} error={errors.status}>
                {AGENT_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(`ai.agent.status.${s}`)}
                  </option>
                ))}
              </Pick>
            </div>
            <div className="field-row">
              <Pick label={t('ai.agent.f.language')} value={d.language} onChange={(v) => set('language', v)} error={errors.language}>
                {AGENT_LANGUAGES.map((l) => (
                  <option key={l} value={l}>
                    {t(`ai.agent.lang.${l}`)}
                  </option>
                ))}
              </Pick>
              <Pick label={t('ai.agent.f.voice')} value={d.voice} onChange={(v) => set('voice', v)} error={errors.voice}>
                {AGENT_VOICES.map((v) => (
                  <option key={v} value={v}>
                    {v[0]!.toUpperCase() + v.slice(1)}
                  </option>
                ))}
              </Pick>
            </div>
            <TextField label={t('ai.agent.f.greeting')} value={d.greeting} maxLength={500} onChange={(e) => set('greeting', e.target.value)} error={errors.greeting} hint={t('ai.agent.f.greetingHint')} />
            <div className="field">
              <label className="field-label" htmlFor="ag-persona">
                {t('ai.agent.f.persona')}
              </label>
              <textarea id="ag-persona" className={errors.persona ? 'input invalid' : 'input'} rows={5} maxLength={8000} value={d.persona} onChange={(e) => set('persona', e.target.value)} placeholder={t('ai.agent.f.personaPlaceholder')} />
              {errors.persona ? <small className="field-error">{errors.persona}</small> : <small className="field-hint">{t('ai.agent.f.personaHint')}</small>}
            </div>
          </div>
        </Card>

        <Card className="st-card" d={120}>
          <CardHead title={t('ai.agent.calls')} sub={t('ai.agent.callsSub')} />
          <div className="form st-fields">
            <div className="field-row">
              <TextField label={t('ai.agent.f.transfer')} value={d.transferNumber} inputMode="tel" placeholder="+919876543210" onChange={(e) => set('transferNumber', e.target.value)} error={errors.transferNumber} hint={t('ai.agent.f.transferHint')} />
              <Pick label={t('ai.agent.f.afterHours')} value={d.afterHoursMode} onChange={(v) => set('afterHoursMode', v)} error={errors.afterHoursMode}>
                <option value="">{t('ai.agent.afterHours.default')}</option>
                {AFTER_HOURS_MODES.map((m) => (
                  <option key={m} value={m}>
                    {t(`ai.agent.afterHours.${m}`)}
                  </option>
                ))}
              </Pick>
            </div>
            <div className="field-row">
              <Pick label={t('ai.agent.f.turnTaking')} value={d.turnTaking} onChange={(v) => set('turnTaking', v as TurnTaking)} error={errors.vadConfig}>
                {TURN_TAKING.map((m) => (
                  <option key={m} value={m}>
                    {t(`ai.agent.turn.${m}`)}
                  </option>
                ))}
              </Pick>
              {d.turnTaking === 'semantic_vad' ? (
                <Pick label={t('ai.agent.f.eagerness')} value={d.eagerness} onChange={(v) => set('eagerness', v)}>
                  <option value="">{t('ai.agent.turn.auto')}</option>
                  {['low', 'medium', 'high'].map((e) => (
                    <option key={e} value={e}>
                      {t(`ai.agent.turn.${e}`)}
                    </option>
                  ))}
                </Pick>
              ) : d.turnTaking === 'server_vad' ? (
                <TextField label={t('ai.agent.f.silence')} inputMode="numeric" placeholder="500" value={d.silenceMs} onChange={(e) => set('silenceMs', e.target.value)} hint={t('ai.agent.f.silenceHint')} />
              ) : (
                <span />
              )}
            </div>
            <div className="field-row">
              <TextField label={t('ai.agent.f.reminderCall')} inputMode="numeric" placeholder="4" value={d.reminderHours} onChange={(e) => set('reminderHours', e.target.value)} error={errors.reminderCallAfterHours} hint={t('ai.agent.f.reminderCallHint')} />
              <span />
            </div>
          </div>
        </Card>

        <Card className="st-card" d={180}>
          <CardHead title={t('ai.agent.tools')} sub={t('ai.agent.toolsSub')} />
          <label className="st-row st-switch">
            <span className="st-row-ic">
              <Icon name="bolt" size={18} />
            </span>
            <div>
              <strong>{t('ai.agent.allTools')}</strong>
              <small>{t('ai.agent.allToolsHint')}</small>
            </div>
            <input type="checkbox" checked={d.allTools} onChange={(e) => set('allTools', e.target.checked)} />
          </label>
          {!d.allTools
            ? AGENT_TOOLS.map((tool) => (
                <label key={tool} className="st-row st-switch slim">
                  <div>
                    <strong>{t(`ai.agent.tool.${tool}`)}</strong>
                  </div>
                  <input type="checkbox" checked={d.enabledTools.includes(tool)} onChange={(e) => toggleTool(tool, e.target.checked)} aria-label={t(`ai.agent.tool.${tool}`)} />
                </label>
              ))
            : null}
          {errors.enabledTools ? <small className="field-error">{errors.enabledTools}</small> : null}
        </Card>
      </fieldset>
      <div className="st-actions">
        <button type="button" className="btn ghost" onClick={() => setDeleting(true)}>
          <Icon name="trash" size={16} /> {t('ai.agent.delete')}
        </button>
        <span className="grow" />
        <button type="button" className="btn ghost" disabled={save.isPending} onClick={() => (setEdits(null), setErrors({}))}>
          {t('settings.reset')}
        </button>
        <button type="submit" className="btn accent" disabled={save.isPending}>
          <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
        </button>
      </div>
      {deleting ? (
        <Confirm
          title={t('ai.agent.deleteTitle', { name: one.data.name })}
          body={t('ai.agent.deleteBody')}
          action={t('ai.agent.delete')}
          run={async () => {
            try {
              await api(`/agents/${id}`, { method: 'DELETE' })
            } catch (err) {
              // Still answering numbers: say which, in the page's language.
              const numbers = err instanceof ApiError && err.code === 'AGENT_IN_USE' && Array.isArray(err.details.numbers) ? (err.details.numbers as string[]) : null
              if (numbers) throw new ApiError(409, 'AGENT_IN_USE', t('ai.agent.inUse', { name: one.data.name, numbers: numbers.join(', '), count: numbers.length }))
              throw err
            }
            await qc.invalidateQueries({ queryKey: ['ai'] })
            toast({ title: t('ai.agent.deleted', { name: one.data.name }), icon: 'trash' })
            onDeleted()
          }}
          onClose={() => setDeleting(false)}
        />
      ) : null}
    </form>
  )
}
