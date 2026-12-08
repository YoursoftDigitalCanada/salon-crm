// The bot-check settings a salon page carries (lib/captcha.tsx draws the widget). Kept apart from the component file
// so React fast refresh works.
export type CaptchaProvider = 'turnstile' | 'hcaptcha'
export interface CaptchaConfig {
  provider: CaptchaProvider
  siteKey: string | null
}

/** The widget to draw from a salon page: `captcha` (new API), else the older Turnstile-only `turnstileSiteKey`. */
export function captchaOf(b: { captcha?: CaptchaConfig | null; turnstileSiteKey?: string | null }): CaptchaConfig | null {
  if (b.captcha !== undefined) return b.captcha
  return b.turnstileSiteKey ? { provider: 'turnstile', siteKey: b.turnstileSiteKey } : null
}
