/* A tiny canvas confetti burst — no library. Respects reduced motion. */

const COLORS = ['#6c63f0', '#9089f8', '#45b88f', '#f0a92e', '#ec6fae', '#4a8af4', '#ffffff']

export function confetti({ x = 0.5, y = 0.45, count = 140, spread = 1 } = {}) {
  const reduced =
    document.documentElement.dataset.motion === 'reduced' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduced) return

  const canvas = document.createElement('canvas')
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const W = window.innerWidth
  const H = window.innerHeight
  canvas.width = W * dpr
  canvas.height = H * dpr
  Object.assign(canvas.style, { position: 'fixed', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: 9999 })
  document.body.appendChild(canvas)
  const ctx = canvas.getContext('2d')
  ctx.scale(dpr, dpr)

  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
  const palette = accent ? [accent, ...COLORS] : COLORS
  const parts = Array.from({ length: count }, () => {
    const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.9 * spread
    const v = 9 + Math.random() * 11
    return {
      x: x * W,
      y: y * H,
      vx: Math.cos(a) * v,
      vy: Math.sin(a) * v,
      w: 6 + Math.random() * 6,
      h: 8 + Math.random() * 10,
      r: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.35,
      c: palette[Math.floor(Math.random() * palette.length)],
      round: Math.random() < 0.3,
    }
  })

  let frame = 0
  const tick = () => {
    frame++
    ctx.clearRect(0, 0, W, H)
    parts.forEach((p) => {
      p.vy += 0.32
      p.vx *= 0.985
      p.vy *= 0.985
      p.x += p.vx
      p.y += p.vy
      p.r += p.vr
      ctx.save()
      ctx.globalAlpha = Math.max(0, 1 - frame / 150)
      ctx.translate(p.x, p.y)
      ctx.rotate(p.r)
      ctx.fillStyle = p.c
      if (p.round) {
        ctx.beginPath()
        ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2)
        ctx.fill()
      } else {
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2)) + 2)
      }
      ctx.restore()
    })
    if (frame < 150) requestAnimationFrame(tick)
    else canvas.remove()
  }
  requestAnimationFrame(tick)
}
