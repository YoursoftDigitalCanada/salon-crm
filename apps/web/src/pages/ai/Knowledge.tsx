import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Empty, Icon, Modal, PageHead } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { useWhen } from './hooks'
import { type Faq, FAQS_KEY, KB_KEY, type KbOverview } from './data'
import { NotesCard, UploadsCard, WebsiteCard } from './KnowledgeSources'
import { AiTabs } from './Tabs'

const STATUS_TONE: Record<KbOverview['status'], string> = { never: 'muted', queued: 'blue', syncing: 'blue', synced: 'green', failed: 'red' }
const SOURCE_ICON: Record<string, string> = { salon: 'building', branch: 'pin', service: 'tag', policies: 'shield', faq: 'help', upload: 'file', website: 'globe', note: 'note', other: 'file' }

/**
 * Knowledge base (PLAN.md §2O "Knowledge base: auto-filled from services/prices/hours/policies, plus … FAQs"): what the
 * AI knows, kept in step with the salon by itself, when it was last synced and a "Sync now"; the salon's FAQs; and
 * every document with its chunks, as ai-agent-platform's knowledge base screens show them (chunk-viewer.tsx,
 * faq-form.tsx). Phase 18D adds the owner's own sources (KnowledgeSources.tsx): uploaded documents, the salon's
 * website and notes, each becoming documents in the list like the rest.
 */
export function KnowledgePage() {
  const { t } = useTranslation()
  return (
    <>
      <PageHead title={t('ai.title')} sub={t('ai.kb.sub')} />
      <AiTabs current="knowledge" />
      <div className="st-stack">
        <SyncCard />
        <FaqsCard />
        <UploadsCard />
        <WebsiteCard />
        <NotesCard />
        <DocumentsCard />
      </div>
    </>
  )
}

function useOverview() {
  return useQuery({
    queryKey: KB_KEY,
    queryFn: () => api<KbOverview>('/kb'),
    // While a sync is queued or running, look again every few seconds.
    refetchInterval: (q) => (q.state.data?.status === 'queued' || q.state.data?.status === 'syncing' ? 2000 : false),
  })
}

function SyncCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const when = useWhen()
  const qc = useQueryClient()
  const kb = useOverview()
  const sync = useMutation({
    mutationFn: () => api<{ status: 'done' | 'running' }>('/kb/sync-from-crm', { method: 'POST' }),
    onSuccess: (r) => toast({ title: t(r.status === 'done' ? 'ai.kb.synced' : 'ai.kb.syncRunning'), icon: 'refresh', tone: r.status === 'done' ? 'success' : undefined }),
    onSettled: () => void qc.invalidateQueries({ queryKey: KB_KEY }),
  })
  const k = kb.data
  return (
    <Card className="st-card" d={60}>
      <CardHead title={t('ai.kb.title')} sub={t('ai.kb.cardSub')} />
      {kb.error ? <Alert tone="error">{errorText(kb.error)}</Alert> : null}
      {sync.error ? <Alert tone="error">{errorText(sync.error)}</Alert> : null}
      <div className="st-row" data-testid="kb-sync">
        <span className="st-row-ic">
          <Icon name="refresh" size={18} />
        </span>
        <div>
          <strong>{k ? (k.lastSyncedAt ? t('ai.kb.lastSynced', { when: when.format(new Date(k.lastSyncedAt)) }) : t('ai.kb.neverSynced')) : t('common.loading')}</strong>
          <small>
            {k ? t('ai.kb.counts', { documents: k.counts.documents, chunks: k.counts.chunks }) : ''}
            {k?.status === 'failed' ? ` · ${t(k.aiUnavailable ? 'ai.kb.failedAi' : 'ai.kb.failed')}` : ''}
          </small>
        </div>
        {k ? (
          <Chip tone={STATUS_TONE[k.status]} dot>
            <span data-testid="kb-status">{t(`ai.kb.status.${k.status}`)}</span>
          </Chip>
        ) : null}
        <div className="st-actions">
          <button type="button" className="btn accent sm" disabled={sync.isPending} onClick={() => sync.mutate()}>
            <Icon name="refresh" size={16} /> {sync.isPending ? t('ai.kb.syncing') : t('ai.kb.syncNow')}
          </button>
        </div>
      </div>
    </Card>
  )
}

function FaqsCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const faqs = useQuery({ queryKey: FAQS_KEY, queryFn: () => api<{ data: Faq[] }>('/kb/faqs').then((r) => r.data) })
  const [editing, setEditing] = useState<Faq | 'new' | null>(null)
  const [removing, setRemoving] = useState<Faq | null>(null)
  const rows = faqs.data ?? []
  return (
    <Card className="st-card" d={120}>
      <CardHead title={t('ai.kb.faqs')} sub={t('ai.kb.faqsSub')}>
        <button type="button" className="btn soft sm" onClick={() => setEditing('new')}>
          <Icon name="plus" size={14} /> {t('ai.kb.addFaq')}
        </button>
      </CardHead>
      {faqs.error ? <Alert tone="error">{errorText(faqs.error)}</Alert> : null}
      {rows.length ? (
        <ul className="st-list" aria-label={t('ai.kb.faqs')}>
          {rows.map((f) => (
            <li key={f.id} className={f.isActive ? 'st-row' : 'st-row off'} data-testid="faq">
              <span className="st-row-ic">
                <Icon name="help" size={18} />
              </span>
              <div>
                <strong>{f.question}</strong>
                <small>{f.answer}</small>
              </div>
              {f.isActive ? null : <Chip>{t('ai.kb.inactive')}</Chip>}
              <div className="st-actions">
                <button type="button" className="btn ghost sm" onClick={() => setEditing(f)} aria-label={t('ai.kb.editFaq', { question: f.question })}>
                  <Icon name="edit" size={14} />
                </button>
                <button type="button" className="btn ghost sm" onClick={() => setRemoving(f)} aria-label={t('ai.kb.removeFaq', { question: f.question })}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : faqs.isSuccess ? (
        <Empty icon="help" title={t('ai.kb.noFaqs')} body={t('ai.kb.noFaqsBody')} />
      ) : null}
      {editing ? <FaqModal faq={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      {removing ? (
        <Confirm
          title={t('ai.kb.removeTitle')}
          body={removing.question}
          action={t('ai.kb.remove')}
          run={async () => {
            await api(`/kb/faqs/${removing.id}`, { method: 'DELETE' })
            await qc.invalidateQueries({ queryKey: ['ai'] })
          }}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  )
}

/** Add an FAQ or change one (ai-agent-platform's faq-form.tsx: question, answer, active). */
function FaqModal({ faq, onClose }: { faq: Faq | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [question, setQuestion] = useState(faq?.question ?? '')
  const [answer, setAnswer] = useState(faq?.answer ?? '')
  const [isActive, setActive] = useState(faq?.isActive ?? true)
  const save = useMutation({
    mutationFn: () => (faq ? api<Faq>(`/kb/faqs/${faq.id}`, { method: 'PATCH', body: { question, answer, isActive } }) : api<Faq>('/kb/faqs', { body: { question, answer, isActive } })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ai'] })
      toast({ title: t(faq ? 'ai.kb.faqSaved' : 'ai.kb.faqAdded'), icon: 'help' })
      onClose()
    },
  })
  const fields = save.error ? apiFields(save.error) : {}
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate()
  }
  const title = faq ? t('ai.kb.editFaqTitle') : t('ai.kb.addFaq')
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      sub={t('ai.kb.faqHint')}
      icon="help"
      width={560}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="faq-form" className="btn accent" disabled={save.isPending}>
            {faq ? t('settings.saveChanges') : t('ai.kb.addFaq')}
          </button>
        </>
      }
    >
      <form id="faq-form" className="form" onSubmit={submit} noValidate aria-label={title}>
        <TextField label={t('ai.kb.question')} value={question} maxLength={500} autoFocus onChange={(e) => setQuestion(e.target.value)} error={fields.question} placeholder={t('ai.kb.questionPlaceholder')} />
        <div className="field">
          <label className="field-label" htmlFor="faq-answer">
            {t('ai.kb.answer')}
          </label>
          <textarea id="faq-answer" className={fields.answer ? 'input invalid' : 'input'} rows={5} maxLength={10_000} value={answer} onChange={(e) => setAnswer(e.target.value)} />
          {fields.answer ? <small className="field-error">{fields.answer}</small> : null}
        </div>
        <label className="st-row st-switch slim">
          <div>
            <strong>{t('ai.kb.active')}</strong>
            <small>{t('ai.kb.activeHint')}</small>
          </div>
          <input type="checkbox" checked={isActive} onChange={(e) => setActive(e.target.checked)} />
        </label>
        {save.error && !Object.keys(fields).length ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
      </form>
    </Modal>
  )
}

function DocumentsCard() {
  const { t } = useTranslation()
  const kb = useOverview()
  const [open, setOpen] = useState<string | null>(null)
  const docs = kb.data?.documents ?? []
  return (
    <Card className="st-card" d={180}>
      <CardHead title={t('ai.kb.documents')} sub={t('ai.kb.documentsSub')} />
      {docs.length ? (
        <ul className="st-list" aria-label={t('ai.kb.documents')}>
          {docs.map((d) => (
            <li key={d.id} className="st-row ai-doc" data-testid="kb-document">
              <span className="st-row-ic">
                <Icon name={SOURCE_ICON[d.source] ?? 'file'} size={18} />
              </span>
              <div>
                <strong>{d.title}</strong>
                <small>
                  {t(`ai.kb.source.${d.source}`)} · {t('ai.kb.chunks', { count: d.chunks.length })}
                </small>
              </div>
              <div className="st-actions">
                <button type="button" className="btn ghost sm" aria-expanded={open === d.id} onClick={() => setOpen(open === d.id ? null : d.id)}>
                  <Icon name={open === d.id ? 'chevUp' : 'chevDown'} size={14} /> {open === d.id ? t('ai.kb.hide') : t('ai.kb.show')}
                </button>
              </div>
              {open === d.id ? (
                <ol className="ai-chunks">
                  {d.chunks.map((c) => (
                    <li key={c.id}>{c.content}</li>
                  ))}
                </ol>
              ) : null}
            </li>
          ))}
        </ul>
      ) : kb.isSuccess ? (
        <Empty icon="file" title={t('ai.kb.noDocuments')} body={t('ai.kb.noDocumentsBody')} />
      ) : null}
    </Card>
  )
}
