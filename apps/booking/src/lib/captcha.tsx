import { useEffect, useRef } from 'react'

/**
 * The bot check (PLAN.md §G bot protection, review log #80): Turnstile or hCaptcha, whichever the API names in
 * `booking.captcha` (CAPTCHA_PROVIDER). Only drawn when the API has the provider's secret; otherwise null (MOCKED until
 * a site exists: no widget, the API skips the check). Both widgets share one explicit-render shape:
 * render(el, { sitekey, callback, 'expired-callback' }) → id, then remove/reset by id (Turnstile:
 * developers.cloudflare.com/turnstile; hCaptcha: docs.hcaptcha.com, api.js?render=explicit).
 */
import type { CaptchaConfig, CaptchaProvider } from './captcha-config'

interface Widget {
  render: (el: HTMLElement, o: { sitekey: string; action?: string; callback: (token: string) => void; 'expired-callback': () => void }) => string
  reset: (id: string) => void
  remove: (id: string) => void
}

declare global {
  interface Window {
    turnstile?: Widget
    hcaptcha?: Widget
  }
}

const SCRIPT: Record<CaptchaProvider, string> = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
  hcaptcha: 'https://js.hcaptcha.com/1/api.js?render=explicit',
}

const loading: Partial<Record<CaptchaProvider, Promise<void>>> = {}
function load(p: CaptchaProvider): Promise<void> {
  if (window[p]) return Promise.resolve()
  loading[p] ??= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = SCRIPT[p]
    s.async = true
    s.onload = () => resolve()
    s.onerror = () => {
      delete loading[p]
      reject(new Error(p))
    }
    document.head.appendChild(s)
  })
  return loading[p]
}

/**
 * `action` names the form the token is for (the API checks it on Turnstile: booking, otp or signup; Phase 17 review).
 * hCaptcha has no action outside its Enterprise plan, so it isn't passed there.
 */
export function Captcha({ config, action, onToken, resetKey }: { config: CaptchaConfig | null | undefined; action: 'booking' | 'otp' | 'signup'; onToken: (t: string | undefined) => void; resetKey: number }) {
  const box = useRef<HTMLDivElement>(null)
  const provider = config?.siteKey ? config.provider : null
  const siteKey = config?.siteKey ?? null
  useEffect(() => {
    if (!provider || !siteKey || !box.current) return
    let id: string | null = null
    let gone = false
    load(provider)
      .then(() => {
        const w = window[provider]
        if (gone || !box.current || !w) return
        id = w.render(box.current, { sitekey: siteKey, ...(provider === 'turnstile' ? { action } : {}), callback: (t) => onToken(t), 'expired-callback': () => onToken(undefined) })
      })
      .catch(() => onToken(undefined))
    return () => {
      gone = true
      const w = window[provider]
      if (id && w) w.remove(id)
      // The token belonged to the widget just removed (spent, expired, or for another action).
      onToken(undefined)
    }
  }, [provider, siteKey, action, onToken, resetKey])
  return provider ? <div ref={box} className="bk-turnstile" data-captcha={provider} /> : null
}

