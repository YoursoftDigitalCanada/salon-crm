import Icon from '../../components/Icon'
import { Avatar, CountUp, Progress, Ring } from '../../components/ui'
import { useApp } from '../../app/store'
import { cx, usd } from '../../lib/format'

/** Blurs its content behind a "Pro" veil until the workspace is upgraded. Unlocking animates the blur away. */
export function Locked({ locked, title, body, children }) {
  const { openModal } = useApp()
  return (
    <div className={cx('lock', locked && 'on')}>
      <div className="lock-body" aria-hidden={locked || undefined} inert={locked || undefined}>
        {children}
      </div>
      <div className="lock-veil" aria-hidden={!locked}>
        <span className="lock-ic">
          <Icon name="lock" size={22} />
        </span>
        <strong>{title}</strong>
        <p>{body}</p>
        <button type="button" className="btn accent sm" onClick={() => openModal('upgrade')} tabIndex={locked ? 0 : -1}>
          <Icon name="crown" size={15} /> Unlock with Premium
        </button>
      </div>
    </div>
  )
}

export function ProChip({ premium }) {
  return premium ? (
    <span className="chip green sm">
      <Icon name="check" size={12} stroke={2.6} /> Pro
    </span>
  ) : (
    <span className="chip accent sm">
      <Icon name="lock" size={12} /> Pro
    </span>
  )
}

const ringColor = (p) => (p >= 0.9 ? 'var(--green)' : p >= 0.7 ? 'var(--accent)' : p >= 0.5 ? 'var(--amber)' : 'var(--red)')

/** Team leaderboard ranked by quota attainment. */
export function Leaderboard({ team }) {
  const { go } = useApp()
  const rows = [...team].map((t) => ({ ...t, att: t.quota ? t.won / t.quota : 0 })).sort((a, b) => b.att - a.att)
  return (
    <div className="table-wrap">
      <table className="table lb-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Rep</th>
            <th className="num">Closed won</th>
            <th>Quota attainment</th>
            <th className="num lb-hide">Calls</th>
            <th className="num lb-hide">Meetings</th>
            <th aria-label="Attainment ring" />
          </tr>
        </thead>
        <tbody>
          {rows.map((t, i) => (
            <tr key={t.id} className="click" style={{ '--i': i }} onClick={() => go('deals')}>
              <td>
                <span className={cx('lb-rank', i < 3 && `top${i + 1}`)}>{i < 3 ? <Icon name="trophy" size={14} /> : i + 1}</span>
              </td>
              <td>
                <div className="person">
                  <Avatar name={t.name} hue={t.hue} size={36} online={t.online} />
                  <div>
                    <strong>{t.id === 'me' ? `${t.name} (you)` : t.name}</strong>
                    <small>{t.role}</small>
                  </div>
                </div>
              </td>
              <td className="num">
                <CountUp value={t.won} format={(n) => usd(n)} delay={500 + i * 60} />
              </td>
              <td>
                <span className="lb-att">
                  <Progress value={Math.min(100, t.att * 100)} color={ringColor(t.att)} />
                  <b>{Math.round(t.att * 100)}%</b>
                </span>
              </td>
              <td className="num lb-hide">{t.calls}</td>
              <td className="num lb-hide">{t.meetings}</td>
              <td className="lb-ring">
                <Ring value={t.att} size={36} stroke={4} color={ringColor(t.att)} delay={i * 60}>
                  <Icon name={t.att >= 1 ? 'check' : 'target'} size={13} stroke={2.2} style={{ color: ringColor(t.att) }} />
                </Ring>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
