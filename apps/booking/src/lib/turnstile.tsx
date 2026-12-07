import { useEffect, useRef } from 'react'

/**
 * Cloudflare Turnstile (PLAN.md §G bot protection). Only drawn when the salon page gives a site key, i.e. when the API
 * has a Turnstile secret (MOCKED until a Turnstile site exists: no widget, the API skips the check).
 */
declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, o: { sitekey: string; callback: (token: string) => void; 'expired-callback': () => void }) => string
      reset: (id: string) => void
      remove: (id: string) => void
    }
  }
}

let loading: Promise<void> | null = null
function load(): Promise<void> {
  if (window.turnstile) return Promise.resolve()
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    s.async = true
    s.onload = () => resolve()
    s.onerror = () => {
      loading = null
      reject(new Error('turnstile'))
    }
    document.head.appendChild(s)
  })
  return loading
}

export function Turnstile({ siteKey, onToken, resetKey }: { siteKey: string | null; onToken: (t: string | undefined) => void; resetKey: number }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!siteKey || !box.current) return
    let id: string | null = null
    let gone = false
    load()
      .then(() => {
        if (gone || !box.current || !window.turnstile) return
        id = window.turnstile.render(box.current, { sitekey: siteKey, callback: (t) => onToken(t), 'expired-callback': () => onToken(undefined) })
      })
      .catch(() => onToken(undefined))
    return () => {
      gone = true
      if (id && window.turnstile) window.turnstile.remove(id)
    }
  }, [siteKey, onToken, resetKey])
  return siteKey ? <div ref={box} className="bk-turnstile" /> : null
}
