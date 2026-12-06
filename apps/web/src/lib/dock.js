import { useEffect } from 'react'
import { uiZoom } from './hooks'

/* macOS-style dock magnification for the vertical side band.
   Each icon's size comes from its distance to the cursor along the band, on a
   smooth cosine curve, so the swell travels with the pointer instead of jumping
   from icon to icon. Neighbours step aside a little. Only `scale` and
   `translate` are written, so the layout never changes. */
const MAX_SCALE = 1.42
const REACH = 2.4 // how far the swell spreads, in icon pitches
const PUSH = 0.16 // how far neighbours step aside, in icon heights
const FOLLOW = 22 // how tightly icons track the cursor
const RELEASE = 12 // how gently they settle when it leaves

const reduced = () =>
  document.documentElement.dataset.motion === 'reduced' || window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function useDockMagnify(ref) {
  useEffect(() => {
    const body = ref.current
    if (!body) return undefined
    const disc = body.querySelector('.band-ind')
    const canMagnify = window.matchMedia('(min-width: 861px) and (hover: hover) and (pointer: fine)')

    let items = []
    let size = 52
    let reach = 140
    let pointerY = 0
    let inside = false
    let raf = 0
    let last = 0
    const discNow = { s: 1, dy: 0 }

    /* resting centres come from layout (offsetTop), so an icon's own transform never skews the maths */
    const measure = () => {
      const nodes = [...body.querySelectorAll('.band-item, .band-user')]
      const known = new Map(items.map((it) => [it.el, it]))
      size = nodes[0]?.offsetHeight ?? 52
      const pitch = nodes.length > 1 ? nodes[1].offsetTop - nodes[0].offsetTop : size
      reach = pitch * REACH
      items = nodes.map((el) => ({ el, y: el.offsetTop + el.offsetHeight / 2, s: known.get(el)?.s ?? 1, dy: known.get(el)?.dy ?? 0 }))
    }

    const clear = () => {
      for (const { el } of items) {
        el.style.removeProperty('scale')
        el.style.removeProperty('translate')
        el.style.removeProperty('--dock-s')
      }
      if (disc) {
        disc.style.removeProperty('scale')
        disc.style.removeProperty('transform')
      }
      body.classList.remove('magnifying')
    }

    const tick = (now) => {
      raf = 0
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const k = 1 - Math.exp(-dt * (inside ? FOLLOW : RELEASE))
      const pushBy = size * PUSH
      let moving = false

      for (const it of items) {
        let aimS = 1
        let aimY = 0
        if (inside) {
          const gap = pointerY - it.y
          const away = Math.abs(gap)
          if (away < reach) aimS = 1 + (MAX_SCALE - 1) * ((Math.cos((Math.PI * away) / reach) + 1) / 2)
          /* zero under the cursor, strongest beside it, zero again far away */
          aimY = -Math.sign(gap) * pushBy * Math.sin(Math.PI * Math.min(away / (reach * 1.35), 1))
        }
        it.s += (aimS - it.s) * k
        it.dy += (aimY - it.dy) * k
        if (Math.abs(aimS - it.s) > 0.001 || Math.abs(aimY - it.dy) > 0.05) moving = true
        it.el.style.scale = it.s.toFixed(3)
        it.el.style.translate = `0px ${it.dy.toFixed(2)}px`
        it.el.style.setProperty('--dock-s', it.s.toFixed(3))
      }

      /* the white tile rides along with the active icon. Its slide lives in `translate`,
         so the dock offset goes in `transform`, which sits inside `scale` and is divided back out */
      if (disc) {
        const active = items.find((it) => it.el.classList.contains('on'))
        const aimS = active?.s ?? 1
        const aimDy = active?.dy ?? 0
        discNow.s += (aimS - discNow.s) * k
        discNow.dy += (aimDy - discNow.dy) * k
        if (Math.abs(aimS - discNow.s) > 0.001) moving = true
        disc.style.scale = discNow.s.toFixed(3)
        disc.style.transform = `translateY(${(discNow.dy / discNow.s).toFixed(2)}px)`
      }

      if (moving || inside) raf = requestAnimationFrame(tick)
      else clear()
    }

    const wake = () => {
      if (raf) return
      last = performance.now()
      raf = requestAnimationFrame(tick)
    }

    const onMove = (e) => {
      if (e.pointerType !== 'mouse' || !canMagnify.matches || reduced()) return
      if (!inside) {
        inside = true
        measure()
        body.classList.add('magnifying')
      }
      /* pointer is in screen pixels; offsets are in the band's own (zoomed) pixels */
      pointerY = (e.clientY - body.getBoundingClientRect().top) / uiZoom()
      wake()
    }
    const onLeave = () => {
      if (!inside) return
      inside = false
      wake()
    }

    body.addEventListener('pointermove', onMove, { passive: true })
    body.addEventListener('pointerleave', onLeave)
    return () => {
      body.removeEventListener('pointermove', onMove)
      body.removeEventListener('pointerleave', onLeave)
      cancelAnimationFrame(raf)
      clear()
    }
  }, [ref])
}
