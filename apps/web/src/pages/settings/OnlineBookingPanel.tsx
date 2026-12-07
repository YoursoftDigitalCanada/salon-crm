import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import QRCode from 'qrcode'
import { Card, CardHead, Icon, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { HEX, iframeSnippet, widgetSnippet, type WidgetMode } from '../../lib/embed'
import { useAuth } from '../../app/auth'
import DomainCard from './DomainCard'
import { PanelPending, Pick } from './common'
import '../../styles/pages/settings-salon.css'

interface Business {
  name: string
  slug: string
  brandColor: string | null
  booking: { site: string; page: string; widget: string }
}

/** Copy text, then say so on the button for a moment. */
function CopyButton({ text, label, testId }: { text: string; label: string; testId?: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return undefined
    const id = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(id)
  }, [copied])
  return (
    <button type="button" className="btn ghost sm" data-testid={testId} onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined)}>
      <Icon name={copied ? 'check' : 'copy'} size={14} /> {copied ? t('settings.online.copied') : label}
    </button>
  )
}

/** A file the browser saves, from a data: URL or text. */
function save(name: string, href: string) {
  const a = document.createElement('a')
  a.href = href
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/**
 * Settings → Online booking (PLAN.md §2D "Embeddable widget", "QR code"): where clients book the salon. Its booking page
 * link, a QR code to print for the front desk, mirrors and cards, and what to paste into the salon's own website: a
 * "Book now" button that opens booking over the page, the booking page right on a page, or a plain frame for site
 * builders that don't allow scripts.
 */
export default function OnlineBookingPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const q = useQuery({ queryKey: ['settings', 'business'], queryFn: () => api<Business>('/business') })
  const [qr, setQr] = useState<{ url: string; svg: string } | null>(null)
  const [mode, setMode] = useState<WidgetMode>('button')
  const [label, setLabel] = useState('')
  const [color, setColor] = useState('')
  const [position, setPosition] = useState<'right' | 'left'>('right')
  const page = q.data?.booking.page

  useEffect(() => {
    if (!page) return undefined
    let live = true
    void QRCode.toString(page, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }).then((svg) => {
      if (live) setQr({ url: page, svg })
    })
    return () => {
      live = false
    }
  }, [page])

  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  const b = q.data
  const fileName = `booking-qr-${b.slug}`
  const buttonColor = HEX.test(color) ? color : HEX.test(b.brandColor ?? '') ? b.brandColor! : '#7c5cff'
  const buttonLabel = label.trim() || t('settings.online.defaultLabel')
  const script = widgetSnippet({ widget: b.booking.widget, slug: b.slug, mode, label: buttonLabel, color: buttonColor, position })
  const frame = iframeSnippet(b.booking.page, t('settings.online.frameTitle', { name: b.name }))
  const svgUrl = qr && qr.url === page ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}` : null

  return (
    <div className="st-stack" aria-label={t('settings.online.title')}>
      <Card className="st-card" d={120}>
        <CardHead title={t('settings.online.link')} sub={t('settings.online.linkSub')} />
        <div className="st-share">
          <code data-testid="booking-url">{b.booking.page}</code>
          <span className="st-actions">
            <CopyButton text={b.booking.page} label={t('settings.online.copyLink')} testId="copy-link" />
            <a className="btn ghost sm" href={b.booking.page} target="_blank" rel="noopener noreferrer">
              <Icon name="external" size={14} /> {t('settings.online.open')}
            </a>
          </span>
        </div>
      </Card>

      <Card className="st-card" d={180}>
        <CardHead title={t('settings.online.qr')} sub={t('settings.online.qrSub')} />
        <div className="st-qr">
          {svgUrl ? <img src={svgUrl} width={180} height={180} alt={t('settings.online.qrAlt', { url: b.booking.page })} data-testid="qr" /> : <span className="st-qr-wait" />}
          <div className="st-stack-sm">
            <p className="field-hint">{t('settings.online.qrHint')}</p>
            <span className="st-actions">
              <button
                type="button"
                className="btn soft sm"
                disabled={!svgUrl}
                onClick={() => void QRCode.toDataURL(b.booking.page, { width: 1024, margin: 2, errorCorrectionLevel: 'M' }).then((png) => save(`${fileName}.png`, png))}
              >
                <Icon name="download" size={14} /> {t('settings.online.png')}
              </button>
              <button type="button" className="btn ghost sm" disabled={!svgUrl} onClick={() => svgUrl && save(`${fileName}.svg`, svgUrl)}>
                <Icon name="download" size={14} /> {t('settings.online.svg')}
              </button>
            </span>
          </div>
        </div>
      </Card>

      <Card className="st-card" d={240}>
        <CardHead title={t('settings.online.website')} sub={t('settings.online.websiteSub')} />
        <div className="form st-fields">
          <Segmented
            label={t('settings.online.mode')}
            size="sm"
            value={mode}
            onChange={setMode}
            items={[
              { value: 'button', label: t('settings.online.modeButton') },
              { value: 'inline', label: t('settings.online.modeInline') },
            ]}
          />
          <p className="field-hint">{mode === 'button' ? t('settings.online.modeButtonHint') : t('settings.online.modeInlineHint')}</p>
          {mode === 'button' ? (
            <div className="field-row three">
              <div className="field">
                <label className="field-label" htmlFor="wg-label">
                  {t('settings.online.label')}
                </label>
                <input id="wg-label" className="input" maxLength={40} value={label} placeholder={t('settings.online.defaultLabel')} onChange={(e) => setLabel(e.target.value)} />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="wg-color">
                  {t('settings.online.color')}
                </label>
                <input id="wg-color" className="input st-color" type="color" value={buttonColor} onChange={(e) => setColor(e.target.value)} />
              </div>
              <Pick label={t('settings.online.position')} value={position} onChange={(v) => setPosition(v as 'right' | 'left')}>
                <option value="right">{t('settings.online.right')}</option>
                <option value="left">{t('settings.online.left')}</option>
              </Pick>
            </div>
          ) : null}
          {mode === 'button' ? (
            <div className="st-preview" aria-hidden="true">
              <span className="st-preview-btn" style={{ background: buttonColor, [position]: 14 }}>
                {buttonLabel}
              </span>
            </div>
          ) : null}
          <div className="field">
            <label className="field-label" htmlFor="wg-code">
              {t('settings.online.code')}
            </label>
            <textarea id="wg-code" className="input st-code" rows={3} readOnly value={script} data-testid="widget-code" onFocus={(e) => e.currentTarget.select()} />
            <small className="field-hint">{mode === 'button' ? t('settings.online.codeHintButton') : t('settings.online.codeHintInline')}</small>
            <span className="st-actions">
              <CopyButton text={script} label={t('settings.online.copyCode')} testId="copy-widget" />
            </span>
          </div>
          <details className="st-details">
            <summary>{t('settings.online.noScripts')}</summary>
            <div className="field">
              <label className="field-label" htmlFor="wg-frame">
                {t('settings.online.frame')}
              </label>
              <textarea id="wg-frame" className="input st-code" rows={3} readOnly value={frame} data-testid="iframe-code" onFocus={(e) => e.currentTarget.select()} />
              <span className="st-actions">
                <CopyButton text={frame} label={t('settings.online.copyCode')} />
              </span>
            </div>
          </details>
        </div>
      </Card>

      {can('settings.manage') ? <DomainCard /> : null}
    </div>
  )
}
