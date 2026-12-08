import { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppProvider, useApp } from './app/store'
import { LiveProvider } from './app/live'
import Sidebar from './layout/Sidebar'
import TopBar from './layout/TopBar'
import CommandPalette from './layout/CommandPalette'
import ModalHost from './modals/ModalHost'
import { Toasts } from './components/ui'
import Boot from './components/Boot'
import { BOOT_BASE, BOOT_MS, prefersReduced } from './lib/motion'
import { PAGES, prefetchPages, preloadPage } from './pages'
import { cx } from './lib/format'
import NoAccess from './app/NoAccess'
import { AnnouncementBanner, ImpersonationBanner } from './admin/Banners'
import { BillingBanner, BillingLock } from './billing/Banner'
import { useAuth } from './app/auth'
import { billingLocked } from './lib/billing'

const LEAVE_MS = 130
/* after the intro, pages enter with a much tighter stagger so a tab switch feels instant */
const NAV_STAGGER = 0.32

const reducedMotion = prefersReduced

/**
 * One page. Marks itself "settled" once its entrance has played (so anything
 * added later animates in quickly) and holds back cards below the fold until
 * they scroll into view.
 */
function Main({ view, booting, leaving, children }) {
  const ref = useRef(null)
  const [settled, setSettled] = useState(false)
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(true), booting ? BOOT_MS : 1700)
    return () => window.clearTimeout(t)
  }, [booting])

  useLayoutEffect(() => {
    const root = ref.current
    if (!root || reducedMotion() || typeof IntersectionObserver === 'undefined') return undefined
    const born = performance.now()
    const box = root.getBoundingClientRect()
    const below = [...root.querySelectorAll('.card')].filter((c) => c.getBoundingClientRect().top > window.innerHeight - 40)
    below.forEach((c) => {
      c.dataset.wait = '1'
    })
    const io = new IntersectionObserver(
      (entries) =>
        entries.forEach((e) => {
          if (!e.isIntersecting) return
          const c = e.target
          if (performance.now() - born > 900) {
            /* revealed by scrolling: drop the intro delay, stagger left → right */
            const x = (c.getBoundingClientRect().left - box.left) / Math.max(1, box.width)
            c.style.setProperty('--base', '0ms')
            c.style.setProperty('--d', `${Math.round(x * 260)}ms`)
          }
          delete c.dataset.wait
          io.unobserve(c)
        }),
      { rootMargin: '0px 0px -70px 0px' },
    )
    below.forEach((c) => io.observe(c))
    return () => io.disconnect()
  }, [])

  return (
    <main ref={ref} data-view={view} className={cx('main', !booting && 'quick', settled && 'settled', leaving && 'is-leaving')} style={{ '--base': booting ? `${BOOT_BASE}ms` : '0ms', '--stagger': booting ? 1 : NAV_STAGGER }}>
      {children}
    </main>
  )
}

function PageLoader() {
  return (
    <div className="page-loader" aria-label="Loading">
      <span />
      <span />
      <span />
    </div>
  )
}

/**
 * On navigation the current page fades out quickly while the next page's chunk
 * loads in parallel; the swap happens once both are done, so there is never a
 * loader flash. Then the next page plays its (tight) entrance.
 */
function Stage() {
  const { view, param, booting, nav } = useApp()
  const [shown, setShown] = useState(view)
  const leaving = shown !== view

  useEffect(() => {
    if (!leaving) return undefined
    let live = true
    const wait = new Promise((r) => window.setTimeout(r, LEAVE_MS))
    Promise.all([preloadPage(view), wait]).then(() => {
      if (!live) return
      setShown(view)
      window.scrollTo({ top: 0, behavior: 'instant' })
    })
    return () => {
      live = false
    }
  }, [leaving, view])

  /* warm up every other page shortly after start-up (no need to wait for the intro) */
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((fn) => window.setTimeout(fn, 300))
    let id = 0
    const t = window.setTimeout(() => {
      id = idle(() => prefetchPages(), { timeout: 1500 })
    }, 700)
    return () => {
      window.clearTimeout(t)
      ;(window.cancelIdleCallback ?? window.clearTimeout)(id)
    }
  }, [])

  const { session } = useAuth()
  const locked = billingLocked(session?.tenant?.status, shown, param)
  const Page = locked ? BillingLock : nav.some((n) => n.id === shown) ? (PAGES[shown] ?? PAGES.dashboard) : NoAccess
  return (
    <Suspense fallback={<PageLoader />}>
      <Main key={shown} view={shown} booting={booting} leaving={leaving}>
        <Page param={param} />
      </Main>
    </Suspense>
  )
}

/**
 * The rounded frame. It remembers whether it was born under the intro, so the
 * shell's own entrance (logo spin, band slide…) waits for the boot overlay
 * instead of playing hidden behind it — and never restarts afterwards.
 */
function Frame({ booting }) {
  const { user } = useApp()
  const [viaBoot] = useState(() => booting && !reducedMotion())
  return (
    <div className={cx('shell', viaBoot && 'via-boot')} style={{ '--intro': viaBoot ? '1000ms' : '0ms' }}>
      <Sidebar />
      <div className="content">
        <TopBar />
        <ImpersonationBanner />
        <AnnouncementBanner />
        <BillingBanner />
        <Stage />
        <footer className="foot">
          <span>
            © {new Date().getFullYear()} <b>{user.company}</b>
          </span>
          <span className="foot-status">
            <i /> All systems normal · synced just now
          </span>
        </footer>
      </div>
    </div>
  )
}

function Shell() {
  const { bootKey, booting } = useApp()
  return (
    <>
      {booting && !reducedMotion() ? <Boot key={bootKey} /> : null}
      <div className={cx('app', booting && 'booting')}>
        <Frame key={bootKey} booting={booting} />
        <ModalHost />
        <CommandPalette />
        <Toasts />
      </div>
    </>
  )
}

export default function App() {
  return (
    <AppProvider>
      <LiveProvider>
        <Shell />
      </LiveProvider>
    </AppProvider>
  )
}
