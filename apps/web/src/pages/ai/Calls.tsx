import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Drawer, Empty, Icon, PageHead, SearchInput, Segmented, Select } from '../../components/typed'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { useNav } from '../clients/data'
import { CALL_STATUSES, type CallDetail, type CallFilters, type CallList, type CallRow, CALLS_KEY, callQuery, clock, isFiltered, NO_FILTERS, otherParty, SENTIMENT_TONE, STATUS_TONE } from './data'
import { useWhen } from './hooks'
import { AiTabs } from './Tabs'

const PAGE = 25

/** Previous and next page, with where we are; nothing when everything fits on one page. */
export function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (p: number) => void }) {
  const { t } = useTranslation()
  if (pages <= 1) return null
  return (
    <div className="ai-pager">
      <small className="muted">{t('ai.calls.page', { page, pages })}</small>
      <button type="button" className="btn sm soft" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        <Icon name="chevLeft" size={14} /> {t('ai.calls.prev')}
      </button>
      <button type="button" className="btn sm soft" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        {t('ai.calls.next')} <Icon name="chevRight" size={14} />
      </button>
    </div>
  )
}

/**
 * Calls (PLAN.md §2O "Calls page: list, filters, search, recording player, transcript, summary, outcome"): the salon's
 * calls, newest first, filtered by day, direction, status and number, as ai-agent-platform's calls page lists them
 * (voice/calls/page.tsx: who, when, status, recording at a glance); a call opens in a drawer with its recording,
 * summary, transcript and the tools the AI used.
 */
export function CallsPage() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const when = useWhen()
  const [f, setF] = useState<CallFilters>(NO_FILTERS)
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<string | null>(null)
  const set = <K extends keyof CallFilters>(k: K, v: CallFilters[K]) => (setF((x) => ({ ...x, [k]: v })), setPage(1))
  const list = useQuery({ queryKey: [...CALLS_KEY, 'list', f, page], queryFn: () => api<CallList>(`/calls${callQuery(f, page, PAGE)}`), placeholderData: keepPreviousData })
  const rows = list.data?.data ?? []
  const filtered = isFiltered(f)
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / PAGE)) : 1

  return (
    <>
      <PageHead title={t('ai.title')} sub={t('ai.calls.sub')} />
      <AiTabs current="calls" />
      <Card className="ai-list" aria-label={t('ai.tabs.calls')}>
        <div className="ai-filters">
          <SearchInput value={f.q} onChange={(v) => set('q', v)} placeholder={t('ai.calls.search')} />
          <Segmented
            label={t('ai.calls.direction')}
            size="sm"
            value={f.direction}
            onChange={(v) => set('direction', v)}
            items={[
              { value: '' as const, label: t('ai.calls.all') },
              { value: 'inbound' as const, label: t('ai.calls.dir.inbound') },
              { value: 'outbound' as const, label: t('ai.calls.dir.outbound') },
            ]}
          />
          <Select label={t('ai.calls.status')} icon="filter" value={f.status} onChange={(v) => set('status', v)} options={[{ value: '' as const, label: t('ai.calls.anyStatus') }, ...CALL_STATUSES.map((s) => ({ value: s, label: t(`ai.calls.st.${s}`) }))]} />
          <input className="input sm" type="date" aria-label={t('ai.calls.from')} value={f.from} max={f.to || undefined} onChange={(e) => set('from', e.target.value)} />
          <input className="input sm" type="date" aria-label={t('ai.calls.to')} value={f.to} min={f.from || undefined} onChange={(e) => set('to', e.target.value)} />
          {filtered ? (
            <button type="button" className="btn sm ghost" onClick={() => (setF(NO_FILTERS), setPage(1))}>
              {t('ai.calls.clear')}
            </button>
          ) : null}
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <>
            <div className="table-wrap">
              <table className="table ai-table">
                <thead>
                  <tr>
                    <th>{t('ai.calls.col.who')}</th>
                    <th>{t('ai.calls.col.when')}</th>
                    <th>{t('ai.calls.col.agent')}</th>
                    <th className="num">{t('ai.calls.col.duration')}</th>
                    <th>{t('ai.calls.col.status')}</th>
                    <th>{t('ai.calls.col.outcome')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => (
                    <tr key={c.id} className="click" data-testid="call-row" onClick={() => setOpen(c.id)}>
                      <td>
                        <button type="button" className="ai-name" onClick={() => setOpen(c.id)}>
                          <Icon name={c.direction === 'inbound' ? 'arrowDownRight' : 'arrowUpRight'} size={14} /> {otherParty(c)}
                        </button>
                        <small className="muted">{t(`ai.calls.dir.${c.direction}`)}</small>
                      </td>
                      <td className="muted">{when.format(new Date(c.startedAt ?? c.createdAt))}</td>
                      <td className="muted">{c.agent?.name ?? '—'}</td>
                      <td className="num">{clock(c.durationS)}</td>
                      <td>
                        <Chip tone={STATUS_TONE[c.status]} dot>
                          {t(`ai.calls.st.${c.status}`)}
                        </Chip>
                      </td>
                      <td>
                        {c.outcome ? <Chip tone={c.sentiment ? SENTIMENT_TONE[c.sentiment] : 'muted'}>{t(`ai.calls.outcome.${c.outcome}`)}</Chip> : <span className="muted">—</span>}
                        {c.hasRecording ? <Icon name="mic" size={14} className="muted" title={t('ai.calls.recorded')} /> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={page} pages={pages} onPage={setPage} />
          </>
        ) : list.error ? null : (
          <Empty icon="phone" title={list.isSuccess ? (filtered ? t('ai.calls.noneFound') : t('ai.calls.none')) : t('common.loading')} body={list.isSuccess && !filtered ? t('ai.calls.noneBody') : undefined} />
        )}
      </Card>
      {open ? <CallDrawer id={open} onClose={() => setOpen(null)} /> : null}
    </>
  )
}

/** One call: who and when, the recording, the AI's summary, the transcript and the tools it used. */
export function CallDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { go } = useNav()
  const when = useWhen()
  const q = useQuery({ queryKey: [...CALLS_KEY, 'one', id], queryFn: () => api<CallDetail>(`/calls/${id}`) })
  const c = q.data
  const title = c ? otherParty(c) : t('ai.calls.call')
  return (
    <Drawer
      open
      onClose={onClose}
      title={title}
      width={520}
      head={
        <div className="dr-head">
          <span className="st-row-ic">
            <Icon name="phone" size={18} />
          </span>
          <div>
            <small>{c ? `${t(`ai.calls.dir.${c.direction}`)} · ${when.format(new Date(c.startedAt ?? c.createdAt))}` : ''}</small>
            <h3>{title}</h3>
          </div>
        </div>
      }
    >
      {q.error ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {!c ? (
        q.error ? null : <p className="muted">{t('common.loading')}</p>
      ) : (
        <div data-testid="call-detail">
          <dl className="dr-grid">
            <div>
              <dt>{t('ai.calls.col.status')}</dt>
              <dd>
                <Chip tone={STATUS_TONE[c.status]} dot>
                  {t(`ai.calls.st.${c.status}`)}
                </Chip>
              </dd>
            </div>
            <div>
              <dt>{t('ai.calls.col.duration')}</dt>
              <dd>{clock(c.durationS)}</dd>
            </div>
            <div>
              <dt>{t('ai.calls.from')}</dt>
              <dd>{c.fromE164}</dd>
            </div>
            <div>
              <dt>{t('ai.calls.to')}</dt>
              <dd>{c.toE164}</dd>
            </div>
            <div>
              <dt>{t('ai.calls.col.agent')}</dt>
              <dd>{c.agent?.name ?? '—'}</dd>
            </div>
            <div>
              <dt>{t('ai.calls.client')}</dt>
              <dd>
                {c.client ? (
                  <button type="button" className="ai-name" onClick={() => (onClose(), go('contacts', c.client!.id))}>
                    {c.client.name}
                  </button>
                ) : (
                  t('ai.calls.unknownCaller')
                )}
              </dd>
            </div>
          </dl>

          {c.recording ? (
            <>
              <h4 className="dr-title">{t('ai.calls.recording')}</h4>
              {c.recording.url ? <audio className="ai-audio" controls preload="none" src={c.recording.url} data-testid="call-recording" /> : <p className="muted">{t('ai.calls.recordingPending')}</p>}
            </>
          ) : null}

          <h4 className="dr-title">{t('ai.calls.summary')}</h4>
          {c.summary ? (
            <>
              <div className="dr-tags">
                {c.summary.outcome ? <Chip>{t(`ai.calls.outcome.${c.summary.outcome}`)}</Chip> : null}
                {c.summary.sentiment ? <Chip tone={SENTIMENT_TONE[c.summary.sentiment]}>{t(`ai.calls.sentiment.${c.summary.sentiment}`)}</Chip> : null}
              </div>
              <p data-testid="call-summary">{c.summary.summary}</p>
              {Array.isArray(c.summary.actionItems) && c.summary.actionItems.length ? (
                <ul>
                  {(c.summary.actionItems as unknown[]).map((x, i) => (
                    <li key={i}>{typeof x === 'string' ? x : JSON.stringify(x)}</li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : (
            <p className="muted">{t('ai.calls.noSummary')}</p>
          )}

          <h4 className="dr-title">{t('ai.calls.transcript')}</h4>
          {c.transcript.length ? (
            <div className="ai-transcript" data-testid="call-transcript">
              {c.transcript.map((s) => (
                <div key={s.id} className={cx('ms-group', s.speaker === 'agent' && 'mine')}>
                  <div className="ms-bubbles">
                    <div className="ms-bwrap">
                      <div className="ms-b">{s.text}</div>
                    </div>
                    <time>
                      {t(`ai.calls.speaker.${s.speaker}`)} · {clock(s.startMs / 1000)}
                    </time>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">{t('ai.calls.noTranscript')}</p>
          )}

          {c.tools.length ? (
            <>
              <h4 className="dr-title">{t('ai.calls.tools')}</h4>
              <div className="ai-tools">
                {c.tools.map((x) => (
                  <Chip key={x.id} tone={x.status === 'completed' ? 'green' : x.status === 'failed' ? 'red' : 'muted'}>
                    {t(`ai.agent.tool.${x.tool}`, { defaultValue: x.tool })}
                  </Chip>
                ))}
              </div>
            </>
          ) : null}
        </div>
      )}
    </Drawer>
  )
}

/** A list of calls inside another card (a client's Calls tab). */
export function CallRows({ rows, onOpen }: { rows: CallRow[]; onOpen: (id: string) => void }) {
  const { t } = useTranslation()
  const when = useWhen()
  return (
    <div className="table-wrap">
      <table className="table ai-table">
        <thead>
          <tr>
            <th>{t('ai.calls.col.when')}</th>
            <th>{t('ai.calls.direction')}</th>
            <th className="num">{t('ai.calls.col.duration')}</th>
            <th>{t('ai.calls.col.status')}</th>
            <th>{t('ai.calls.col.outcome')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id} className="click" data-testid="client-call" onClick={() => onOpen(c.id)}>
              <td>
                <button type="button" className="ai-name" onClick={() => onOpen(c.id)}>
                  {when.format(new Date(c.startedAt ?? c.createdAt))}
                </button>
              </td>
              <td className="muted">{t(`ai.calls.dir.${c.direction}`)}</td>
              <td className="num">{clock(c.durationS)}</td>
              <td>
                <Chip tone={STATUS_TONE[c.status]} dot>
                  {t(`ai.calls.st.${c.status}`)}
                </Chip>
              </td>
              <td>{c.outcome ? <Chip tone={c.sentiment ? SENTIMENT_TONE[c.sentiment] : 'muted'}>{t(`ai.calls.outcome.${c.outcome}`)}</Chip> : <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
