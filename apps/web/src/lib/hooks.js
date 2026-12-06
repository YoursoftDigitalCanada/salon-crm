import { useEffect, useLayoutEffect, useRef, useState } from 'react'

/** setInterval that always calls the latest callback; pass delay = null to pause. */
export function useInterval(fn, delay) {
  const saved = useRef(fn)
  useLayoutEffect(() => {
    saved.current = fn
  })
  useEffect(() => {
    if (delay == null) return undefined
    const t = window.setInterval(() => saved.current(), delay)
    return () => window.clearInterval(t)
  }, [delay])
}

/** Current time, refreshed every `every` ms. */
export function useNow(every = 60000) {
  const [now, setNow] = useState(() => Date.now())
  useInterval(() => setNow(Date.now()), every)
  return now
}

/** Close something when the user clicks outside `ref` or presses Escape. */
export function useDismiss(ref, open, onClose) {
  useEffect(() => {
    if (!open) return undefined
    const down = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose()
    }
    const key = (e) => e.key === 'Escape' && onClose()
    document.addEventListener('pointerdown', down)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', down)
      document.removeEventListener('keydown', key)
    }
  }, [ref, open, onClose])
}

/** True once the element has scrolled into view (used to start chart animations late in the page). */
export function useInView(ref, margin = '0px 0px -8% 0px') {
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || seen) return undefined
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setSeen(true)
          io.disconnect()
        }
      },
      { rootMargin: margin },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [ref, margin, seen])
  return seen
}

/** Matches a media query and follows changes. */
export function useMedia(query) {
  const [match, setMatch] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const on = () => setMatch(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [query])
  return match
}

/** The UI scale set by --z in tokens.css (CSS zoom). Positions written to zoomed elements are divided by it. */
export const uiZoom = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1
