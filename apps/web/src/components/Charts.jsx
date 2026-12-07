/* Plain-SVG charts. No chart library: every chart is a few dozen
   lines, animates with CSS and reads its colours from tokens. */
import { useId, useMemo, useState } from 'react'
import { CountUp } from './ui'
import { clamp, cx } from '../lib/format'
import { niceMax, niceScale, smooth } from '../lib/scale'

/* ============================================================
   Area / line chart with a hover crosshair (the "up and down"
   wave chart). series: [{ name, values, color, fill, dashed }]
   ============================================================ */
export function AreaChart({ labels, series, height = 240, format = (v) => v, tickFormat, every = 1, zero = false }) {
  const id = useId().replace(/:/g, '')
  const [hover, setHover] = useState(null)
  const W = 1000
  const H = height
  const top = 14
  const bottom = 6
  const all = series.flatMap((s) => s.values)
  const { lo, hi, ticks } = niceScale(Math.min(...all), Math.max(...all), zero)
  const n = labels.length
  const x = (i) => (n === 1 ? W / 2 : (i / (n - 1)) * W)
  const y = (v) => top + (1 - (v - lo) / (hi - lo)) * (H - top - bottom)
  const tf = tickFormat ?? format

  const lines = useMemo(
    () =>
      series.map((s) => {
        const pts = s.values.map((v, i) => [x(i), y(v)])
        const d = smooth(pts)
        return { ...s, d, area: `${d} L ${W} ${H} L 0 ${H} Z`, last: pts[pts.length - 1] }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [series, lo, hi, H, n],
  )

  const move = (e) => {
    const r = e.currentTarget.getBoundingClientRect()
    const i = Math.round(((e.clientX - r.left) / r.width) * (n - 1))
    setHover(clamp(i, 0, n - 1))
  }

  const main = lines[0]
  return (
    <div className="ac">
      <div className="ac-axis" aria-hidden="true">
        {ticks.map((t) => (
          <span key={t} style={{ top: `${(y(t) / H) * 100}%` }}>
            {tf(t)}
          </span>
        ))}
      </div>
      <div className="ac-plot" style={{ height: H }} onMouseMove={move} onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <i key={t} className="ac-grid" style={{ top: `${(y(t) / H) * 100}%` }} />
        ))}
        <svg className="ac-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height={H} role="img" aria-label={series.map((s) => s.name).join(' vs ')}>
          <defs>
            {lines.map((l, i) => (
              <linearGradient key={l.name} id={`${id}-g${i}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={l.color} stopOpacity=".26" />
                <stop offset=".75" stopColor={l.color} stopOpacity=".03" />
                <stop offset="1" stopColor={l.color} stopOpacity="0" />
              </linearGradient>
            ))}
          </defs>
          {lines.map((l, i) => (l.fill ? <path key={`a${l.name}`} className="ac-area" d={l.area} fill={`url(#${id}-g${i})`} /> : null))}
          {lines.map((l) => (
            <path
              key={l.name}
              className="ac-line"
              d={l.d}
              fill="none"
              stroke={l.color}
              strokeWidth={l.dashed ? 2 : 3}
              strokeDasharray={l.dashed ? '7 7' : undefined}
              vectorEffect="non-scaling-stroke"
              strokeLinecap="round"
              opacity={l.dashed ? 0.7 : 1}
            />
          ))}
        </svg>
        {main && hover == null ? <i className="ac-end" style={{ left: `${(main.last[0] / W) * 100}%`, top: `${(main.last[1] / H) * 100}%`, '--pc': main.color }} /> : null}
        {hover != null ? (
          <>
            <i className="ac-cursor" style={{ left: `${(x(hover) / W) * 100}%` }} />
            {lines.map((l) => (
              <i key={l.name} className="ac-dot" style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(l.values[hover]) / H) * 100}%`, '--pc': l.color }} />
            ))}
            <div
              className={cx('chart-tip', hover > n * 0.62 && 'left')}
              style={{ left: `${(x(hover) / W) * 100}%`, top: `${(Math.min(...lines.map((l) => y(l.values[hover]))) / H) * 100}%` }}
            >
              <b>{labels[hover]}</b>
              {lines.map((l) => (
                <span key={l.name}>
                  <i className="sw" style={{ background: l.color }} />
                  {l.name}
                  <strong>{format(l.values[hover])}</strong>
                </span>
              ))}
            </div>
          </>
        ) : null}
      </div>
      <div className="ac-labels" aria-hidden="true">
        {labels.map((lb, i) => (
          <span key={`${lb}-${i}`} className={cx(hover === i && 'hot', i % every !== 0 && i !== n - 1 && 'skip')} style={{ left: `${(x(i) / W) * 100}%` }}>
            {lb}
          </span>
        ))}
      </div>
    </div>
  )
}

/* ---------------- Sparkline ---------------- */
export function Sparkline({ values, color = 'var(--accent)', height = 44, width = 120, fill = true, className }) {
  const id = useId().replace(/:/g, '')
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const pts = values.map((v, i) => [(i / (values.length - 1)) * width, 4 + (1 - (v - min) / span) * (height - 8)])
  const d = smooth(pts, 0.2)
  const last = pts[pts.length - 1]
  return (
    <span className={cx('spark', className)} style={{ height }} aria-hidden="true">
      <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={`${id}s`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={color} stopOpacity=".28" />
            <stop offset="1" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {fill ? <path d={`${d} L ${width} ${height} L 0 ${height} Z`} fill={`url(#${id}s)`} /> : null}
        <path d={d} fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <i className="spark-end" style={{ left: `${(last[0] / width) * 100}%`, top: `${(last[1] / height) * 100}%`, background: color, '--pc': color }} />
    </span>
  )
}

/* ---------------- Mini bars (KPI tiles) ---------------- */
export function MiniBars({ values, color = 'var(--accent)', height = 44 }) {
  const max = Math.max(...values) || 1
  return (
    <span className="minibars" style={{ height }} aria-hidden="true">
      {values.map((v, i) => (
        <i key={i} style={{ height: `${(v / max) * 100}%`, '--i': i, background: i === values.length - 1 ? color : undefined }} />
      ))}
    </span>
  )
}

/* ============================================================
   Donut. data: [{ name, v }]
   ============================================================ */
export function Donut({ data, colors, size = 200, stroke = 26, active, onActive, children, gap = 3 }) {
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const total = data.reduce((s, d) => s + d.v, 0) || 1
  const lens = data.map((d) => (d.v / total) * c)
  const segs = data.map((d, i) => ({ ...d, i, len: Math.max(0, lens[i] - gap), before: lens.slice(0, i).reduce((a, b) => a + b, 0) }))
  return (
    <div className="donut" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={data.map((d) => `${d.name} ${d.v}`).join(', ')}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--soft)" strokeWidth={stroke} />
        {segs.map((s) => (
          <circle
            key={s.name}
            className={cx('donut-seg', active != null && active !== s.i && 'dim', active === s.i && 'hot')}
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={colors[s.i % colors.length]}
            strokeWidth={stroke}
            strokeLinecap="butt"
            strokeDasharray={`${s.len} ${c}`}
            strokeDashoffset={-s.before}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
            style={{ '--i': s.i, '--len': s.len, '--c': c }}
            onMouseEnter={() => onActive?.(s.i)}
            onMouseLeave={() => onActive?.(null)}
          />
        ))}
      </svg>
      <div className="donut-center">{children}</div>
    </div>
  )
}

/* ============================================================
   Concentric activity rings. items: [{ label, value, goal, color }]
   ============================================================ */
export function MultiRing({ items, size = 190, stroke = 14, gap = 6, active, onActive }) {
  return (
    <div className="mring" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={items.map((it) => `${it.label} ${Math.round((it.value / it.goal) * 100)}%`).join(', ')}>
        {items.map((it, i) => {
          const r = size / 2 - stroke / 2 - i * (stroke + gap)
          const c = 2 * Math.PI * r
          const v = clamp(it.value / it.goal, 0, 1)
          return (
            <g key={it.label} className={cx('mring-g', active != null && active !== i && 'dim')} onMouseEnter={() => onActive?.(i)} onMouseLeave={() => onActive?.(null)}>
              <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={it.color} strokeOpacity=".14" strokeWidth={stroke} />
              <circle
                className="mring-arc"
                cx={size / 2}
                cy={size / 2}
                r={r}
                fill="none"
                stroke={it.color}
                strokeWidth={stroke}
                strokeLinecap="round"
                strokeDasharray={c}
                strokeDashoffset={c * (1 - v)}
                transform={`rotate(-90 ${size / 2} ${size / 2})`}
                style={{ '--c': c, '--i': i }}
              />
            </g>
          )
        })}
      </svg>
    </div>
  )
}

/* ============================================================
   Semicircle gauge with a needle. value: 0..1
   ============================================================ */
export function Gauge({ value, size = 220, stroke = 18, children }) {
  const id = useId().replace(/:/g, '')
  const r = (size - stroke) / 2
  const cx0 = size / 2
  const cy0 = size / 2
  const len = Math.PI * r
  const arc = `M ${cx0 - r} ${cy0} A ${r} ${r} 0 0 1 ${cx0 + r} ${cy0}`
  const v = clamp(value, 0, 1)
  const angle = -90 + v * 180
  return (
    <div className="gauge" style={{ width: size }}>
      <svg width={size} height={size / 2 + stroke} viewBox={`0 0 ${size} ${size / 2 + stroke}`} aria-hidden="true">
        <defs>
          <linearGradient id={`${id}gg`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="var(--red)" />
            <stop offset=".5" stopColor="var(--amber)" />
            <stop offset="1" stopColor="var(--green)" />
          </linearGradient>
        </defs>
        <path d={arc} fill="none" stroke="var(--soft-2)" strokeWidth={stroke} strokeLinecap="round" />
        <path
          className="gauge-arc"
          d={arc}
          fill="none"
          stroke={`url(#${id}gg)`}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={len}
          strokeDashoffset={len * (1 - v)}
          style={{ '--c': len }}
        />
        {Array.from({ length: 11 }, (_, i) => {
          const a = Math.PI - (i / 10) * Math.PI
          const r1 = r - stroke / 2 - 8
          const r2 = r1 - (i % 5 === 0 ? 9 : 5)
          return (
            <line
              key={i}
              x1={cx0 + Math.cos(a) * r1}
              y1={cy0 - Math.sin(a) * r1}
              x2={cx0 + Math.cos(a) * r2}
              y2={cy0 - Math.sin(a) * r2}
              stroke="var(--faint)"
              strokeWidth={i % 5 === 0 ? 2 : 1.4}
              strokeLinecap="round"
            />
          )
        })}
        <g className="gauge-needle" style={{ '--a': `${angle}deg`, transformOrigin: `${cx0}px ${cy0}px` }}>
          <path d={`M ${cx0 - 4} ${cy0} L ${cx0} ${cy0 - r + stroke + 14} L ${cx0 + 4} ${cy0} Z`} fill="var(--ink)" />
          <circle cx={cx0} cy={cy0} r="9" fill="var(--card)" stroke="var(--ink)" strokeWidth="3.5" />
        </g>
      </svg>
      <div className="gauge-body">{children}</div>
    </div>
  )
}

/* ============================================================
   Diverging bars: won above the axis, lost below it.
   data: [{ m, won, lost }]
   ============================================================ */
export function DivergingBars({ data, height = 220, format = (v) => v }) {
  const [hover, setHover] = useState(null)
  const max = niceMax(Math.max(...data.map((d) => Math.max(d.won, d.lost))))
  return (
    <div className="dvb">
      <div className="dvb-plot" style={{ height }} onMouseLeave={() => setHover(null)}>
        <span className="dvb-axis" aria-hidden="true">
          <em style={{ top: 0 }}>{format(max)}</em>
          <em style={{ top: '50%' }}>0</em>
          <em style={{ top: '100%' }}>-{format(max)}</em>
        </span>
        <i className="dvb-zero" />
        <div className="dvb-cols">
          {data.map((d, i) => (
            <div key={d.m} className={cx('dvb-col', hover != null && hover !== i && 'dim')} onMouseEnter={() => setHover(i)} style={{ '--i': i }}>
              <span className="dvb-up" style={{ height: `${(d.won / max) * 50}%` }} />
              <span className="dvb-down" style={{ height: `${(d.lost / max) * 50}%` }} />
              {hover === i ? (
                <div className="chart-tip dvb-tip">
                  <b>{d.m}</b>
                  <span>
                    <i className="sw" style={{ background: 'var(--accent)' }} />
                    Won <strong>{format(d.won)}</strong>
                  </span>
                  <span>
                    <i className="sw" style={{ background: 'var(--red)' }} />
                    Lost <strong>{format(d.lost)}</strong>
                  </span>
                  <span className="net">
                    Net <strong>{format(d.won - d.lost)}</strong>
                  </span>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </div>
      <div className="dvb-labels" aria-hidden="true">
        {data.map((d, i) => (
          <span key={d.m} className={hover === i ? 'hot' : ''}>
            {d.m}
          </span>
        ))}
      </div>
    </div>
  )
}

/* ---------------- Column bars ---------------- */
export function Bars({ data, height = 200, color = 'var(--accent)', format = (v) => v, highlight }) {
  const [hover, setHover] = useState(null)
  const max = niceMax(Math.max(...data.map((d) => d.v)))
  return (
    <div className="bars" style={{ height }} onMouseLeave={() => setHover(null)}>
      {data.map((d, i) => (
        <div key={d.label} className={cx('bars-col', hover != null && hover !== i && 'dim', (highlight ?? data.length - 1) === i && 'hl')} onMouseEnter={() => setHover(i)} style={{ '--i': i }}>
          <span className="bars-track">
            <i style={{ height: `${(d.v / max) * 100}%`, background: d.color ?? color }} />
            {hover === i ? <em className="bars-tip">{format(d.v)}</em> : null}
          </span>
          <small>{d.label}</small>
        </div>
      ))}
    </div>
  )
}

/* ---------------- Funnel ---------------- */
export function Funnel({ data, format = (v) => v.toLocaleString('en-US') }) {
  const max = data[0]?.v || 1
  return (
    <ol className="funnel">
      {data.map((d, i) => {
        const w = 22 + (Math.log10(d.v + 1) / Math.log10(max + 1)) * 78
        const conv = i ? Math.round((d.v / data[i - 1].v) * 1000) / 10 : null
        return (
          <li key={d.label} style={{ '--i': i }}>
            <span className="funnel-label">{d.label}</span>
            <span className="funnel-bar" style={{ width: `${w}%`, '--o': 1 - i * 0.14 }}>
              <strong>
                <CountUp value={d.v} format={(n) => format(Math.round(n))} delay={500 + i * 120} />
              </strong>
            </span>
            <span className="funnel-conv">{conv != null ? `${conv}%` : '—'}</span>
          </li>
        )
      })}
    </ol>
  )
}

/* ---------------- Heatmap ---------------- */
export function Heatmap({ data, rows, cols, label = (v) => v }) {
  const max = Math.max(...data.flat()) || 1
  return (
    <div className="heat" style={{ '--cols': cols.length }}>
      <span />
      {cols.map((c) => (
        <small key={c} className="heat-col">
          {c}
        </small>
      ))}
      {data.map((row, ri) => (
        <div key={rows[ri]} className="heat-row">
          <small className="heat-rowlabel">{rows[ri]}</small>
          {row.map((v, ci) => (
            <i
              key={ci}
              className="heat-cell"
              style={{ '--v': v / max, '--i': ri + ci }}
              data-tip={`${rows[ri]} ${cols[ci]} · ${label(v)}`}
            />
          ))}
        </div>
      ))}
    </div>
  )
}
