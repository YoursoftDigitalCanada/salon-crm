/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import * as seed from '../data/seed'
import { PAGE_IDS } from './nav'
import { confetti } from '../lib/confetti'
import { isoDay, uid, usd } from '../lib/format'
import { BOOT_MS, prefersReduced } from '../lib/motion'

const AppContext = createContext(null)
export const useApp = () => useContext(AppContext)

/* "#/deals/D-1042" → { view: 'deals', param: 'D-1042' } */
const readHash = () => {
  const [view, ...rest] = window.location.hash.replace(/^#\/?/, '').split('/')
  const param = decodeURIComponent(rest.join('/'))
  return PAGE_IDS.includes(view) ? { view, param } : { view: 'dashboard', param: '' }
}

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
  /* ---------- routing (hash based, so every page is linkable) ---------- */
  const [route, setRoute] = useState(readHash)
  const go = useCallback((view, param = '') => {
    setRoute({ view, param })
    const hash = `#/${view}${param ? `/${encodeURIComponent(param)}` : ''}`
    if (window.location.hash !== hash) window.history.pushState(null, '', hash)
  }, [])
  useEffect(() => {
    const onPop = () => setRoute(readHash())
    window.addEventListener('popstate', onPop)
    window.addEventListener('hashchange', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('hashchange', onPop)
    }
  }, [])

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
    root.dataset.accent = prefs.accent
    root.dataset.motion = prefs.reduced ? 'reduced' : 'full'
    root.dataset.density = prefs.compact ? 'compact' : 'comfy'
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#07081a' : '#e7e8f3')
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* storage unavailable — preferences just won't persist */
    }
  }, [prefs, theme])

  /* ---------- session ---------- */
  const [user, setUser] = useState(seed.USER)
  const [premium, setPremium] = useState(false)
  const [signedOut, setSignedOut] = useState(false)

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
  const [team, setTeam] = useState(seed.TEAM)
  const [companies, setCompanies] = useState(seed.COMPANIES)
  const [contacts, setContacts] = useState(seed.CONTACTS)
  const [deals, setDeals] = useState(seed.DEALS)
  const [tasks, setTasks] = useState(seed.TASKS)
  const [assignments, setAssignments] = useState(seed.ASSIGNMENTS)
  const [events, setEvents] = useState(seed.EVENTS)
  const [meeting, setMeeting] = useState(seed.MEETING)
  const [notifications, setNotifications] = useState(seed.NOTIFICATIONS)
  const [activity, setActivity] = useState(seed.ACTIVITY)
  const [emails, setEmails] = useState(seed.EMAILS)
  const [chats, setChats] = useState(seed.CHATS)
  const [workflows, setWorkflows] = useState(seed.WORKFLOWS)
  const [integrations, setIntegrations] = useState(seed.INTEGRATIONS)
  const [boards, setBoards] = useState(seed.BOARDS)

  const ownerOf = useCallback((id) => team.find((t) => t.id === id) ?? { id, name: 'Unassigned', hue: 230, role: '' }, [team])
  const companyOf = useCallback((id) => companies.find((c) => c.id === id) ?? { id, name: '—', color: '#9395b3', industry: '' }, [companies])
  const contactOf = useCallback((id) => contacts.find((c) => c.id === id) ?? { id, name: 'Unknown contact', hue: 230 }, [contacts])

  /** Add an entry to the activity feed. */
  const log = useCallback((item) => setActivity((list) => [{ id: uid(), time: Date.now(), who: 'me', ...item }, ...list]), [])
  /** Push a bell notification. */
  const notify = useCallback((n) => setNotifications((list) => [{ id: uid(), time: Date.now(), unread: true, ...n }, ...list]), [])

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
      const label = seed.STAGES.find((s) => s.id === stage)?.label
      updateDeal(id, { stage })
      if (stage === 'won') {
        confetti({ y: 0.35 })
        log({ type: 'deal', icon: 'trophy', tone: 'green', title: 'Deal won', body: `${deal.name} closed at ${usd(deal.value)}` })
        notify({ kind: 'deal', title: 'Deal won', sub: `${deal.name}`, amount: deal.value })
        toast({ title: 'Deal won 🎉', body: `${deal.name} · ${usd(deal.value)}`, icon: 'trophy' })
      } else {
        log({ type: 'deal', icon: stage === 'lost' ? 'close' : 'arrowUpRight', tone: stage === 'lost' ? 'red' : 'amber', title: 'Stage changed', body: `${deal.name} moved to ${label}` })
        toast({ title: `Moved to ${label}`, body: deal.name, icon: 'arrowUpRight', action: { label: 'Undo', run: () => updateDeal(id, { stage: deal.stage }) } })
      }
    },
    [deals, updateDeal, log, notify, toast],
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
      notify({ kind: 'deal', title: `Welcome to ${plan}`, sub: 'Advanced analytics and workflows are unlocked' })
      toast({ title: `You’re on ${plan} now`, body: 'Advanced analytics, forecasting and automations are unlocked.', icon: 'crown' })
    },
    [notify, toast],
  )

  const signOut = useCallback(() => {
    closeModal()
    setSignedOut(true)
  }, [closeModal])
  const signIn = useCallback(() => {
    setSignedOut(false)
    replayIntro()
  }, [replayIntro])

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
      notifications,
      setNotifications,
      notify,
      activity,
      setActivity,
      log,
      emails,
      setEmails,
      chats,
      setChats,
      workflows,
      setWorkflows,
      integrations,
      setIntegrations,
      boards,
      addBoard,
      removeBoard,
    }),
    [
      route, go, booting, bootKey, replayIntro, prefs, updatePrefs, theme, user, premium, upgrade, signedOut, signOut, signIn,
      modal, openModal, closeModal, palette, toasts, toast, dismissToast, team, ownerOf, companies, companyOf, contacts, contactOf,
      addContact, updateContact, removeContacts, deals, addDeal, updateDeal, moveDeal, removeDeals, restoreDeals, addDealNote, tasks,
      addTask, updateTask, removeTasks, restoreTasks, assignments, addAssignment, updateAssignment, removeAssignment, events, addEvent,
      updateEvent, removeEvent, meeting, notifications, notify, activity, log, emails, chats, workflows, integrations, boards, addBoard,
      removeBoard,
    ],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}
