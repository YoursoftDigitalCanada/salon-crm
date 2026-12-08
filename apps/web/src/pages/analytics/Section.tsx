// Pieces the Analytics page's calls and WhatsApp sections share (Phase 15, Dev B; charts.ts has the chart handles and
// the range hook): the section head with its range switch and downloads, and a KPI tile in the page's own style (.an-kpi).
import type { CSSProperties, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Card, CardHead, CountUp, Icon, Menu, Segmented } from '../../components/typed'
import { useNav } from '../clients/data'
import { useErrorText } from '../../auth/kit'
import { download } from '../../lib/api'
import { reportPath, type RangeKey } from './insights'
import { Sparkline, type Range } from './charts'
import './insights.css'

/** The section's title, its range switch (when it has its own) and CSV / XLSX downloads of the same report. */
export function SectionHead({ kind, title, sub, range, rangeKey, setKey, own }: { kind: 'calls' | 'whatsapp'; title: string; sub: string; range: Range; rangeKey: RangeKey; setKey: (k: RangeKey) => void; own: boolean }) {
  const { t } = useTranslation()
  const { toast } = useNav()
  const errorText = useErrorText()
  const save = (format: 'csv' | 'xlsx') =>
    download(reportPath(kind, range, format), `${kind}-${range.from}-${range.to}.${format}`).catch((err) => toast({ title: t('analytics.calls.downloadFailed'), body: errorText(err), icon: 'info', tone: 'danger' }))
  return (
    <div className="an-sec-head" data-section={kind}>
      <div>
        <h2>{title}</h2>
        <p className="muted">{sub}</p>
      </div>
      <div className="an-sec-actions">
        {own ? (
          <Segmented<RangeKey>
            size="sm"
            label={t('analytics.calls.range')}
            value={rangeKey}
            onChange={setKey}
            items={[
              { value: '7d', label: t('analytics.calls.days', { count: 7 }) },
              { value: '30d', label: t('analytics.calls.days', { count: 30 }) },
              { value: '90d', label: t('analytics.calls.days', { count: 90 }) },
            ]}
          />
        ) : null}
        <Menu
          icon="download"
          label={t('analytics.calls.download')}
          items={[
            { label: t('analytics.calls.csv'), icon: 'download', run: () => void save('csv') },
            { label: t('analytics.calls.xlsx'), icon: 'download', run: () => void save('xlsx') },
          ]}
        />
      </div>
    </div>
  )
}

/** One KPI tile in the Analytics page's style. `value` is drawn with `fmt`; `text` replaces it (e.g. "—"). */
export function Tile({ id, i, label, icon, color, value, fmt, text, foot, spark }: { id: string; i: number; label: string; icon: string; color: string; value: number; fmt?: (n: number) => string; text?: string; foot: string; spark?: number[] }) {
  return (
    <Card className="an-kpi" d={140 + i * 80} style={{ '--kc': color } as CSSProperties}>
      <div className="an-kpi-top rv" style={{ '--i': 0 } as CSSProperties}>
        <span className="an-kpi-ic">
          <Icon name={icon} size={17} stroke={2} />
        </span>
        <span>{label}</span>
      </div>
      <strong className="an-kpi-val rv" style={{ '--i': 1 } as CSSProperties} data-kpi={id} data-value={value}>
        {text ?? <CountUp value={value} format={fmt} />}
      </strong>
      {spark && spark.length > 1 ? (
        <div className="an-kpi-spark">
          <Sparkline values={spark} color={color} height={46} />
        </div>
      ) : null}
      <small className="rv" style={{ '--i': 2 } as CSSProperties}>
        {foot}
      </small>
    </Card>
  )
}

/** A refresh failed but earlier figures are still shown: a small note with Try again (not the error card). */
export function StaleNote({ text, retry, onRetry, busy }: { text: string; retry: string; onRetry: () => void; busy?: boolean }) {
  return (
    <p className="stale-note" role="status" data-testid="stale-note">
      <Icon name="info" size={14} stroke={2} />
      <span>{text}</span>
      <button type="button" className="link-btn" onClick={onRetry} disabled={busy}>
        {retry}
      </button>
    </p>
  )
}

/** A card with a title, for the charts and lists. */
export function Panel({ d, title, sub, children, className }: { d: number; title: string; sub?: string; children: ReactNode; className?: string }) {
  return (
    <Card className={className} d={d}>
      <CardHead title={title} sub={sub} />
      {children}
    </Card>
  )
}
