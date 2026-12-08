import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { TestCallAudio } from '../../lib/test-call-audio'
import { type Phase, type SocketLike, type TestCallTicket, TestCallSession } from '../../lib/test-call-session'
import { PanelPending, Pick } from './common'
import '../../styles/pages/settings-salon.css'

/**
 * Settings → AI receptionist: the browser test call (PLAN.md §8 "AI Agent … browser test call"; review log #74, step 6).
 * The salon talks to its AI receptionist with this browser's microphone: the API saves the test call and gives a
 * one-time WebSocket URL on the voice service (POST /agents/:id/test-call), and the audio goes both ways in the phone's
 * format (lib/test-call-audio.ts); the call's stages are lib/test-call-session.ts. Neither the AI calling agent nor
 * Pronto has one, so this card is ours, in the style of the other Settings cards (ChannelsPanel, WhatsAppCard). The
 * receptionists themselves are set up on the AI Agent page, which comes later; until then this lists the salon's.
 */

interface Agent {
  id: string
  name: string
  language: string
  status: string
}
/** Why a call ended, as the voice service says it (telephony/browser-test.ts), and the words for it. */
const ENDED: Record<string, string> = { caller_hung_up: 'you', stream_closed: 'you', max_duration: 'limit' }

/** Why the microphone couldn't be used, as a translation key. */
function micProblem(err: unknown): string {
  const name = err instanceof DOMException ? err.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'settings.aiTest.micDenied'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'settings.aiTest.micMissing'
  return 'settings.aiTest.micFailed'
}

export default function AiReceptionistPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: ['settings', 'agents'], queryFn: () => api<{ data: Agent[] }>('/agents'), enabled: canEdit })
  if (!canEdit) return <Alert>{t('settings.readOnly')}</Alert>
  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  return <TestCallCard agents={q.data.data} />
}

export function TestCallCard({ agents }: { agents: Agent[] }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [agentId, setAgentId] = useState(agents[0]?.id ?? '')
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState<string | null>(null)
  const [ended, setEnded] = useState<string | null>(null)
  const session = useRef<TestCallSession | null>(null)
  // Leaving the page hangs up and releases the microphone, at whatever stage the call is.
  useEffect(() => () => session.current?.dispose(), [])

  const start = () => {
    setError(null)
    setEnded(null)
    if (!navigator.mediaDevices?.getUserMedia) return setError(t('settings.aiTest.micUnsupported'))
    session.current?.dispose()
    const s = new TestCallSession(
      {
        getUserMedia: () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }),
        startCall: () => api<TestCallTicket>(`/agents/${agentId}/test-call`, { method: 'POST' }),
        // The DOM's handler types take an Event; the session only uses `data`.
        openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
        audio: (mic, onFrame) => new TestCallAudio(mic, onFrame),
      },
      {
        phase: setPhase,
        micError: (err) => setError(t(micProblem(err))),
        apiError: (err) => setError(errorText(err)),
        notConnected: () => setError(t('settings.aiTest.connectFailed')),
        ended: (reason) => {
          const why = !reason ? 'you' : /^(failed|openai_closed)/.test(reason) ? 'failed' : (ENDED[reason] ?? 'agent')
          setEnded(t(`settings.aiTest.ended.${why}`))
        },
      },
    )
    session.current = s
    void s.start()
  }

  const end = () => session.current?.end()

  const busy = phase === 'mic' || phase === 'connecting' || phase === 'live' || phase === 'ending'
  const status = phase === 'mic' ? 'settings.aiTest.status.mic' : phase === 'connecting' ? 'settings.aiTest.status.connecting' : phase === 'live' ? 'settings.aiTest.status.live' : phase === 'ending' ? 'settings.aiTest.status.ending' : null
  return (
    <Card className="st-card" d={120}>
      <CardHead title={t('settings.aiTest.title')} sub={t('settings.aiTest.sub')} />
      {agents.length === 0 ? (
        <Alert>{t('settings.aiTest.none')}</Alert>
      ) : (
        <div className="form st-fields">
          {error ? <Alert tone="error">{error}</Alert> : null}
          {ended && phase === 'ended' ? <Alert>{ended}</Alert> : null}
          {agents.length > 1 ? (
            <Pick label={t('settings.aiTest.agent')} value={agentId} onChange={setAgentId}>
              {agents.map((a) => (
                <option key={a.id} value={a.id} disabled={busy}>
                  {a.name}
                </option>
              ))}
            </Pick>
          ) : null}
          <ul className="st-list" aria-label={t('settings.aiTest.title')}>
            <li className="st-row" data-testid="ai-test-call">
              <span className="st-row-ic">
                <Icon name="phone" size={18} />
              </span>
              <div>
                <strong>{agents.find((a) => a.id === agentId)?.name}</strong>
                <small role="status" data-testid="ai-test-status">
                  {status ? t(status) : t('settings.aiTest.status.idle')}
                </small>
              </div>
              {phase === 'live' ? <Chip tone="green">{t('settings.aiTest.live')}</Chip> : null}
              <div className="st-actions">
                {busy ? (
                  <button type="button" className="btn danger sm" onClick={end} disabled={phase === 'ending'}>
                    <Icon name="phone" size={16} /> {t('settings.aiTest.end')}
                  </button>
                ) : (
                  <button type="button" className="btn accent sm" onClick={start} disabled={!agentId}>
                    <Icon name="phone" size={16} /> {t('settings.aiTest.start')}
                  </button>
                )}
              </div>
            </li>
          </ul>
          <small className="field-hint">{t('settings.aiTest.hint')}</small>
        </div>
      )}
    </Card>
  )
}
