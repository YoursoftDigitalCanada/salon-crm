/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router'
import { BOARDS, STAGES } from '../data/config'
import { useAuth } from './auth'
import { NAV, PAGE_IDS, allowed } from './nav'
import { confetti } from '../lib/confetti'
import { hueOf, isoDay, uid, usd } from '../lib/format'
import { BOOT_MS, prefersReduced } from '../lib/motion'
import { forgetPushOnSignOut } from '../lib/sw'

const AppContext = createContext(null)
export const useApp = () => useContext(AppContext)

const PREFS_KEY = 'planora:prefs'
const DEFAULT_PREFS = { theme: 'light', accent: 'violet', reduced: false, live: true, compact: false }
const loadPrefs = () => {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') }
  } catch {
    return DEFAULT_PREFS
  }
}

const patchById = (list, id, p) => list.map((x) => (x.id === id ? { ...x, ...(typeof p === 'function' ? p(x) : p) } : x))

export function AppProvider({ children }) {
  /* ---------- routing: /:page/:param (React Router), so every page is linkable ---------- */
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const route = useMemo(() => {
    const [page = '', ...rest] = pathname.replace(/^\/+/, '').split('/')
    if (!PAGE_IDS.includes(page)) return { view: 'dashboard', param: '' }
    let param = rest.join('/')
    try {
      param = decodeURIComponent(param)
    } catch {
      /* malformed escape: use it as typed */
    }
    return { view: page, param }
  }, [pathname])
  const go = useCallback((view, param = '') => navigate(`/${view}${param ? `/${encodeURIComponent(param)}` : ''}`), [navigate])

  /* ---------- who is signed in, and what they may open ---------- */
  const auth = useAuth()
  const tenant = auth.session?.tenant
  const { t } = useTranslation()
  const nav = useMemo(
    () => NAV.filter((n) => allowed(n, auth.can, auth.hasModule)).map((n) => ({ ...n, label: t(`nav.${n.id}`, { defaultValue: n.label }) })),
    [auth, t],
  )

  /* ---------- intro: first load plays a longer, staggered entrance ---------- */
  const [bootKey, setBootKey] = useState(0)
  const [booting, setBooting] = useState(() => !prefersReduced())
  useEffect(() => {
    if (!booting) return undefined
    const t = window.setTimeout(() => setBooting(false), BOOT_MS)
    return () => window.clearTimeout(t)
  }, [booting, bootKey])
  const replayIntro = useCallback(() => {
    if (prefersReduced()) return
    window.scrollTo({ top: 0 })
    setBooting(true)
    setBootKey((k) => k + 1)
    go('dashboard')
  }, [go])

  /* ---------- preferences ---------- */
  const [prefs, setPrefs] = useState(loadPrefs)
  const updatePrefs = useCallback((p) => setPrefs((cur) => ({ ...cur, ...p })), [])
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const on = () => setSystemDark(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  const theme = prefs.theme === 'system' ? (systemDark ? 'dark' : 'light') : prefs.theme
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    /* the salon's brand colour wins over the default accent; a colour the member picked themselves wins over both */
    const brand = tenant?.brandColor
    if (brand) root.style.setProperty('--brand', brand)
    else root.style.removeProperty('--brand')
    root.dataset.accent = brand && prefs.accent === DEFAULT_PREFS.accent ? 'brand' : prefs.accent
    root.dataset.motion = prefs.reduced ? 'reduced' : 'full'
    root.dataset.density = prefs.compact ? 'compact' : 'comfy'
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#07081a' : '#e7e8f3')
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* storage unavailable — preferences just won't persist */
    }
  }, [prefs, theme, tenant?.brandColor])

  /* ---------- session: the signed-in person (local edits from the profile panel layer on top until it saves to the API) ---------- */
  const sessionUser = auth.session?.user
  const [userEdits, setUserEdits] = useState({})
  const user = useMemo(() => {
    const name = sessionUser?.name ?? ''
    return {
      id: 'me',
      name,
      first: name.split(/\s+/)[0] ?? '',
      email: sessionUser?.email ?? '',
      phone: sessionUser?.phone ?? '',
      role: tenant ? t(`roles.${tenant.role}`, { defaultValue: tenant.role }) : '',
      company: tenant?.name ?? '',
      location: '',
      hue: hueOf(sessionUser?.email ?? name),
      ...userEdits,
    }
  }, [sessionUser, tenant, t, userEdits])
  const setUser = useCallback((next) => setUserEdits((cur) => ({ ...cur, ...(typeof next === 'function' ? next(user) : next) })), [user])
  const [premium, setPremium] = useState(false)
  const signedOut = false

  /* ---------- overlays ---------- */
  const [modal, setModal] = useState({ id: 0, type: null, open: false, props: {} })
  const openModal = useCallback((type, props = {}) => setModal((m) => ({ id: m.id + 1, type, open: true, props })), [])
  const closeModal = useCallback(() => {
    setModal((m) => ({ ...m, open: false }))
    /* unmount once the exit animation has played (unless another modal opened meanwhile) */
    window.setTimeout(() => setModal((m) => (m.open ? m : { ...m, type: null, props: {} })), 280)
  }, [])
  const [palette, setPalette] = useState(false)

  const [toasts, setToasts] = useState([])
  const dismissToast = useCallback((id) => {
    setToasts((list) => list.map((t) => (t.id === id ? { ...t, leaving: true } : t)))
    window.setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 320)
  }, [])
  /** toast({ title, body, icon, tone, action: { label, run } }) */
  const toast = useCallback(
    (t) => {
      const id = uid()
      setToasts((list) => [...list.slice(-3), { icon: 'check', ...t, id }])
      window.setTimeout(() => dismissToast(id), t.ms ?? (t.action ? 5200 : 3600))
    },
    [dismissToast],
  )

  /* ---------- data ---------- */
  // Other members load from /members with the team phase; you are always on the list.
  const [others, setTeam] = useState([])
  const team = useMemo(
    () => [{ id: 'me', name: user.name, role: user.role, hue: user.hue, online: true, email: user.email, won: 0, quota: 0, calls: 0, meetings: 0 }, ...others.filter((t) => t.id !== 'me')],
    [user.name, user.role, user.hue, user.email, others],
  )
  const [companies, setCompanies] = useState([])
  const [contacts, setContacts] = useState([])
  const [deals, setDeals] = useState([])
  const [tasks, setTasks] = useState([])
  const [assignments, setAssignments] = useState([])
  const [events, setEvents] = useState([])
  const [meeting, setMeeting] = useState({ event: null, status: 'pending' })
  const [activity, setActivity] = useState([])
  const [emails, setEmails] = useState([])
  const [workflows, setWorkflows] = useState([])
  const [integrations, setIntegrations] = useState([])
  const [boards, setBoards] = useState(BOARDS)

  const ownerOf = useCallback((id) => team.find((t) => t.id === id) ?? { id, name: 'Unassigned', hue: 230, role: '' }, [team])
  const companyOf = useCallback((id) => companies.find((c) => c.id === id) ?? { id, name: '—', color: '#9395b3', industry: '' }, [companies])
  const contactOf = useCallback((id) => contacts.find((c) => c.id === id) ?? { id, name: 'Unknown contact', hue: 230 }, [contacts])

  /** Add an entry to the activity feed. */
  const log = useCallback((item) => setActivity((list) => [{ id: uid(), time: Date.now(), who: 'me', ...item }, ...list]), [])
  // The bell is the server's (app/notifications.ts) and team chat is the API's (pages/messages): Phase 14 removed the
  // theme's in-memory `notifications` / `notify` and `chats` from here.

  /* ----- contacts ----- */
  const addContact = useCallback(
    (c) => {
      const row = { id: `ct${uid()}`, status: 'lead', tags: [], owner: 'me', value: 0, score: 50, last: Date.now(), created: Date.now(), hue: 200, ...c }
      setContacts((list) => [row, ...list])
      log({ type: 'contact', icon: 'user', tone: 'accent', title: 'New contact', body: `${row.name} was added` })
      return row
    },
    [log],
  )
  const updateContact = useCallback((id, p) => setContacts((list) => patchById(list, id, p)), [])
  const removeContacts = useCallback((ids) => setContacts((list) => list.filter((c) => !ids.includes(c.id))), [])

  /* ----- deals ----- */
  const addDeal = useCallback(
    (d) => {
      const row = { id: `D-${1100 + Math.floor(Math.random() * 8900)}`, stage: 'lead', owner: 'me', source: 'Manual', created: Date.now(), at: Date.now(), notes: [], ...d }
      setDeals((list) => [row, ...list])
      log({ type: 'deal', icon: 'plus', tone: 'accent', title: 'Deal created', body: `${row.name} · ${usd(row.value)}` })
      return row
    },
    [log],
  )
  const updateDeal = useCallback((id, p) => setDeals((list) => patchById(list, id, { ...p, at: Date.now() })), [])
  const removeDeals = useCallback((ids) => setDeals((list) => list.filter((d) => !ids.includes(d.id))), [])
  const restoreDeals = useCallback((rows) => setDeals((list) => [...rows, ...list.filter((d) => !rows.some((r) => r.id === d.id))]), [])
  const moveDeal = useCallback(
    (id, stage) => {
      const deal = deals.find((d) => d.id === id)
      if (!deal || deal.stage === stage) return
      const label = STAGES.find((s) => s.id === stage)?.label
      updateDeal(id, { stage })
      if (stage === 'won') {
        confetti({ y: 0.35 })
        log({ type: 'deal', icon: 'trophy', tone: 'green', title: 'Deal won', body: `${deal.name} closed at ${usd(deal.value)}` })
        toast({ title: 'Deal won 🎉', body: `${deal.name} · ${usd(deal.value)}`, icon: 'trophy' })
      } else {
        log({ type: 'deal', icon: stage === 'lost' ? 'close' : 'arrowUpRight', tone: stage === 'lost' ? 'red' : 'amber', title: 'Stage changed', body: `${deal.name} moved to ${label}` })
        toast({ title: `Moved to ${label}`, body: deal.name, icon: 'arrowUpRight', action: { label: 'Undo', run: () => updateDeal(id, { stage: deal.stage }) } })
      }
    },
    [deals, updateDeal, log, toast],
  )
  const addDealNote = useCallback(
    (id, text) => setDeals((list) => patchById(list, id, (d) => ({ notes: [{ id: uid(), text, time: Date.now(), who: 'me' }, ...d.notes], at: Date.now() }))),
    [],
  )

  /* ----- tasks ----- */
  const addTask = useCallback(
    (t) => {
      const row = { id: `t${uid()}`, created: Date.now(), mins: 60, progress: 0, comments: 0, files: 0, status: 'todo', priority: 'medium', tag: 'General', assignees: ['me'], due: Date.now() + 86400000, ...t }
      setTasks((list) => [row, ...list])
      log({ type: 'task', icon: 'edit', tone: 'accent', title: 'Task created', body: row.title })
      return row
    },
    [log],
  )
  const updateTask = useCallback((id, p) => setTasks((list) => patchById(list, id, p)), [])
  const removeTasks = useCallback((ids) => setTasks((list) => list.filter((t) => !ids.includes(t.id))), [])
  const restoreTasks = useCallback((rows) => setTasks((list) => [...rows, ...list.filter((t) => !rows.some((r) => r.id === t.id))]), [])

  /* ----- assignments ----- */
  const addAssignment = useCallback((a) => setAssignments((list) => [{ id: `a${uid()}`, done: false, tags: [], tone: 'green', ...a }, ...list]), [])
  const updateAssignment = useCallback((id, p) => setAssignments((list) => patchById(list, id, p)), [])
  const removeAssignment = useCallback((id) => setAssignments((list) => list.filter((a) => a.id !== id)), [])

  /* ----- calendar ----- */
  const addEvent = useCallback(
    (e) => {
      const row = { type: 'internal', tag: '', location: '', attendees: ['me'], date: isoDay(new Date()), start: '10:00', end: '10:30', ...e, id: e.id || `e${uid()}` }
      setEvents((list) => [...list, row])
      log({ type: 'task', icon: 'calendar', tone: 'amber', title: 'Meeting booked', body: row.title })
      return row
    },
    [log],
  )
  const updateEvent = useCallback((id, p) => setEvents((list) => patchById(list, id, p)), [])
  const removeEvent = useCallback((id) => setEvents((list) => list.filter((e) => e.id !== id)), [])

  /* ----- boards ----- */
  const addBoard = useCallback((b) => setBoards((list) => [...list, { id: `b${uid()}`, ...b, fresh: true }]), [])
  const removeBoard = useCallback((id) => setBoards((list) => list.filter((b) => b.id !== id)), [])

  /* ----- premium ----- */
  const upgrade = useCallback(
    (plan = 'Pro') => {
      setPremium(true)
      confetti({ y: 0.4, count: 180 })
      toast({ title: `You’re on ${plan} now`, body: 'Advanced analytics, forecasting and automations are unlocked.', icon: 'crown' })
    },
    [toast],
  )

  /* the router sends a signed-out browser to /login */
  const { logout } = auth
  const signOut = useCallback(() => {
    closeModal()
    // This device stops getting the person's pushes first, while the session still works (Phase 14).
    void forgetPushOnSignOut().finally(() => void logout())
  }, [closeModal, logout])

  /* a push notification for another of my salons opens with ?salon=<id>: switch to it, then drop the parameter */
  const { switchTenant } = auth
  const sessionTenants = auth.session?.tenants
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const salon = params.get('salon')
    if (!salon || !tenant) return
    const clean = () => {
      params.delete('salon')
      const q = params.toString()
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${q ? `?${q}` : ''}${window.location.hash}`)
    }
    if (salon === tenant.id || !sessionTenants?.some((x) => x.id === salon)) return clean()
    void switchTenant(salon).catch(() => undefined).finally(clean)
  }, [pathname, tenant, sessionTenants, switchTenant])
  const signIn = replayIntro

  /* ----- keyboard: ⌘K palette, ? shortcuts ----- */
  useEffect(() => {
    const key = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette((o) => !o)
        return
      }
      const typing = /input|textarea|select/i.test(e.target.tagName) || e.target.isContentEditable
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === '/') {
        e.preventDefault()
        setPalette(true)
      } else if (e.key === '?') {
        openModal('shortcuts')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [openModal])

  const value = useMemo(
    () => ({
      view: route.view,
      param: route.param,
      go,
      nav,
      booting,
      bootKey,
      replayIntro,
      prefs,
      updatePrefs,
      theme,
      user,
      setUser,
      premium,
      setPremium,
      upgrade,
      signedOut,
      signOut,
      signIn,
      modal,
      openModal,
      closeModal,
      palette,
      setPalette,
      toasts,
      toast,
      dismissToast,
      team,
      setTeam,
      ownerOf,
      companies,
      setCompanies,
      companyOf,
      contacts,
      contactOf,
      addContact,
      updateContact,
      removeContacts,
      setContacts,
      deals,
      addDeal,
      updateDeal,
      moveDeal,
      removeDeals,
      restoreDeals,
      addDealNote,
      tasks,
      addTask,
      updateTask,
      removeTasks,
      restoreTasks,
      assignments,
      addAssignment,
      updateAssignment,
      removeAssignment,
      events,
      addEvent,
      updateEvent,
      removeEvent,
      meeting,
      setMeeting,
      activity,
      setActivity,
      log,
      emails,
      setEmails,
      workflows,
      setWorkflows,
      integrations,
      setIntegrations,
      boards,
      addBoard,
      removeBoard,
    }),
    [
      route, go, nav, booting, bootKey, replayIntro, prefs, updatePrefs, theme, user, setUser, premium, upgrade, signedOut, signOut, signIn,
      modal, openModal, closeModal, palette, toasts, toast, dismissToast, team, ownerOf, companies, companyOf, contacts, contactOf,
      addContact, updateContact, removeContacts, deals, addDeal, updateDeal, moveDeal, removeDeals, restoreDeals, addDealNote, tasks,
      addTask, updateTask, removeTasks, restoreTasks, assignments, addAssignment, updateAssignment, removeAssignment, events, addEvent,
      updateEvent, removeEvent, meeting, activity, log, emails, workflows, integrations, boards, addBoard,
      removeBoard,
    ],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}
