/* Intro timing (ms). BOOT_BASE: when the first card starts landing. BOOT_MS: when the board has settled. */
export const BOOT_BASE = 1150
export const BOOT_MS = 3800

export const prefersReduced = () =>
  document.documentElement.dataset.motion === 'reduced' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
