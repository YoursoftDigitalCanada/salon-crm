/* Shared chart maths. */
/** Catmull-Rom → cubic Bézier, for soft curves through every point. */
export const smooth = (pts, t = 0.18) => {
  if (pts.length < 2) return ''
  let d = `M ${pts[0][0]} ${pts[0][1]}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[i + 2] ?? p2
    d += ` C ${p1[0] + (p2[0] - p0[0]) * t} ${p1[1] + (p2[1] - p0[1]) * t} ${p2[0] - (p3[0] - p1[0]) * t} ${p2[1] - (p3[1] - p1[1]) * t} ${p2[0]} ${p2[1]}`
  }
  return d
}

const niceStep = (x) => {
  const p = Math.pow(10, Math.floor(Math.log10(x)))
  const n = x / p
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p
}

/** Axis range with round ticks. zero=false lets the axis start above 0 so a wave shows its shape. */
export const niceScale = (minV, maxV, zero = true, ticks = 4) => {
  let lo = zero ? 0 : Math.max(0, minV - (maxV - minV) * 0.45)
  const step = niceStep(Math.max(1e-9, (maxV * 1.04 - lo) / ticks))
  lo = Math.floor(lo / step) * step
  let hi = lo + step * ticks
  while (hi < maxV * 1.02) hi += step
  const list = []
  for (let v = hi; v >= lo - step / 2; v -= step) list.push(Math.round(v * 1000) / 1000)
  return { lo, hi, ticks: list }
}

export const niceMax = (v) => {
  if (v <= 0) return 1
  const p = Math.pow(10, Math.floor(Math.log10(v)))
  const n = v / p
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10
  return step * p
}

