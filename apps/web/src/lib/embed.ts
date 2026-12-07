/* What a salon pastes into its own website to take bookings there (apps/booking/public/widget.js reads the options). */

export type WidgetMode = 'button' | 'inline'
export interface WidgetOptions {
  /** The widget script's address, from GET /business booking.widget. */
  widget: string
  slug: string
  mode: WidgetMode
  label: string
  color: string
  position: 'right' | 'left'
}

const attr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

/** The <script> tag, with only the options that differ from the widget's own defaults. */
export function widgetSnippet(o: WidgetOptions): string {
  const parts = [`src="${attr(o.widget)}"`, `data-salon="${attr(o.slug)}"`]
  if (o.mode === 'inline') parts.push('data-mode="inline"')
  const label = o.label.trim()
  if (o.mode === 'button' && label && label !== 'Book now') parts.push(`data-label="${attr(label.slice(0, 40))}"`)
  if (o.mode === 'button' && HEX.test(o.color) && o.color.toLowerCase() !== '#7c5cff') parts.push(`data-color="${o.color.toLowerCase()}"`)
  if (o.mode === 'button' && o.position === 'left') parts.push('data-position="left"')
  return `<script ${parts.join(' ')} async></script>`
}

/** For site builders that don't allow scripts: the booking page in a plain frame (fixed height). */
export function iframeSnippet(page: string, title: string): string {
  const src = `${page}${page.includes('?') ? '&' : '?'}embed=1`
  return `<iframe src="${attr(src)}" title="${attr(title)}" style="width:100%;height:760px;border:0" allow="payment"></iframe>`
}
