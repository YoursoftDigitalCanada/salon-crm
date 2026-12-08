import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { e164Schema } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Pick } from '../settings/common'
import { AGENTS_KEY, type AgentSummary, aiAnswers, NUMBER_MODES, type NumberMode, NUMBERS_KEY, needsForward, type PhoneNumber } from './data'
import { AiTabs } from './Tabs'

/**
 * Phone numbers (PLAN.md §2O "Phone numbers", §8): the salon's numbers and, per number, when the AI answers, the
 * salon's own line calls are put through to, and which receptionist answers. After ai-agent-platform's phone numbers
 * page (voice/phone-numbers/page.tsx: number, provider, assigned agent, status). Buying, forwarding and porting a
 * number come later: numbers are added for the salon by support for now.
 */
export function NumbersPage() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [editing, setEditing] = useState<PhoneNumber | null>(null)
  const list = useQuery({ queryKey: NUMBERS_KEY, queryFn: () => api<{ data: PhoneNumber[] }>('/phone-numbers').then((r) => r.data) })
  const rows = list.data ?? []

  return (
    <>
      <PageHead title={t('ai.title')} sub={t('ai.numbers.sub')} />
      <AiTabs current="numbers" />
      <Card className="ai-list" aria-label={t('ai.tabs.numbers')}>
        {list.error ? (
          <>
            <Alert tone="error">{errorText(list.error)}</Alert>
            <button type="button" className="btn soft" onClick={() => void list.refetch()}>
              {t('common.tryAgain')}
            </button>
          </>
        ) : rows.length ? (
          <div className="table-wrap">
            <table className="table ai-table">
              <thead>
                <tr>
                  <th>{t('ai.numbers.col.number')}</th>
                  <th>{t('ai.numbers.col.mode')}</th>
                  <th>{t('ai.numbers.col.forwardTo')}</th>
                  <th>{t('ai.numbers.col.agent')}</th>
                  <th>{t('ai.numbers.col.status')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((n) => (
                  <tr key={n.id} data-testid="number-row">
                    <td>
                      <strong>{n.e164}</strong>
                      <small className="muted">{t(`ai.numbers.provider.${n.provider}`, { defaultValue: n.provider })}</small>
                    </td>
                    <td data-testid="number-mode">{t(`ai.numbers.mode.${n.mode}`)}</td>
                    <td className="muted">{n.forwardTo ?? '—'}</td>
                    <td>{n.agent?.name ?? <span className="muted">{t('ai.numbers.noAgent')}</span>}</td>
                    <td>
                      <Chip tone={n.status === 'active' ? 'green' : 'muted'} dot>
                        {t(`ai.numbers.status.${n.status}`, { defaultValue: n.status })}
                      </Chip>
                    </td>
                    <td className="num">
                      <button type="button" className="btn sm soft" onClick={() => setEditing(n)} aria-label={t('ai.numbers.editFor', { number: n.e164 })}>
                        <Icon name="edit" size={14} /> {t('ai.numbers.edit')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="phone" title={list.isSuccess ? t('ai.numbers.none') : t('common.loading')} body={list.isSuccess ? t('ai.numbers.noneBody') : undefined} />
        )}
      </Card>
      {editing ? <NumberModal number={editing} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

/** How one number is answered: the mode, the salon's line and the receptionist. */
function NumberModal({ number, onClose }: { number: PhoneNumber; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const agents = useQuery({ queryKey: AGENTS_KEY, queryFn: () => api<{ data: AgentSummary[] }>('/agents').then((r) => r.data) })
  const [mode, setMode] = useState<NumberMode>(number.mode)
  const [forwardTo, setForwardTo] = useState(number.forwardTo ?? '')
  const [agentId, setAgentId] = useState(number.agent?.id ?? '')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => api<PhoneNumber>(`/phone-numbers/${number.id}`, { method: 'PATCH', body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: NUMBERS_KEY })
      void qc.invalidateQueries({ queryKey: AGENTS_KEY })
      toast({ title: t('ai.numbers.saved', { number: number.e164 }), icon: 'phone' })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const line = forwardTo.trim()
    if (needsForward(mode) && !line) return setErrors({ forwardTo: t('ai.numbers.forwardNeeded') })
    if (line && !e164Schema.safeParse(line).success) return setErrors({ forwardTo: t('ai.numbers.forwardFormat') })
    if (aiAnswers(mode) && !agentId) return setErrors({ agentId: t('ai.numbers.agentNeeded') })
    const agent = (agents.data ?? []).find((a) => a.id === agentId)
    if (aiAnswers(mode) && agent && agent.status !== 'live') return setErrors({ agentId: t('ai.numbers.agentNotLive', { name: agent.name }) })
    setErrors({})
    save.mutate({ mode, forwardTo: line || null, agentId: agentId || null })
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null

  return (
    <Modal
      open
      onClose={onClose}
      title={number.e164}
      sub={t('ai.numbers.editSub')}
      icon="phone"
      width={560}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="number-form" className="btn accent" disabled={save.isPending}>
            {t('settings.saveChanges')}
          </button>
        </>
      }
    >
      <form id="number-form" className="form" onSubmit={submit} noValidate aria-label={number.e164}>
        <Pick label={t('ai.numbers.col.mode')} value={mode} onChange={(v) => setMode(v as NumberMode)} error={errors.mode}>
          {NUMBER_MODES.map((m) => (
            <option key={m} value={m}>
              {t(`ai.numbers.mode.${m}`)}
            </option>
          ))}
        </Pick>
        <small className="field-hint">{t(`ai.numbers.modeHint.${mode}`)}</small>
        <TextField
          label={t('ai.numbers.col.forwardTo')}
          value={forwardTo}
          inputMode="tel"
          placeholder="+919876543210"
          onChange={(e) => setForwardTo(e.target.value)}
          error={errors.forwardTo}
          hint={needsForward(mode) ? t('ai.numbers.forwardHintNeeded') : t('ai.numbers.forwardHint')}
        />
        <Pick label={t('ai.numbers.col.agent')} value={agentId} onChange={setAgentId} error={errors.agentId}>
          <option value="">{t('ai.numbers.noAgent')}</option>
          {(agents.data ?? []).map((a) => (
            // Only a live receptionist answers calls; draft and paused ones can stay on a number that only forwards.
            <option key={a.id} value={a.id} disabled={aiAnswers(mode) && a.status !== 'live' && a.id !== agentId}>
              {a.status === 'live' ? a.name : t('ai.numbers.agentWithStatus', { name: a.name, status: t(`ai.agent.status.${a.status}`) })}
            </option>
          ))}
        </Pick>
        <small className="field-hint">{aiAnswers(mode) ? t('ai.numbers.agentHintAi') : t('ai.numbers.agentHintForward')}</small>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
      </form>
    </Modal>
  )
}
