import { createElement, lazy } from 'react'
import Dashboard from './Dashboard'

/* The dashboard ships in the main bundle; every other page is its own chunk.
   Chunks are preloaded in the background right after start-up, and again on
   hover of a nav item. Once a chunk has loaded, its page renders straight
   away — no Suspense fallback, no loader flash — so switching tabs is instant. */
const loaders = {
  deals: () => import('./Deals'),
  contacts: () => import('./clients'),
  pos: () => import('./pos/index.tsx'),
  inventory: () => import('./inventory/index.tsx'),
  analytics: () => import('./Analytics'),
  activity: () => import('./Activity'),
  calendar: () => import('./calendar/index.tsx'),
  reviews: () => import('./reviews/index.tsx'),
  inbox: () => import('./inbox/InboxPage.tsx'),
  ai: () => import('./ai/index.tsx'),
  tasks: () => import('./Tasks'),
  messages: () => import('./Messages'),
  workflows: () => import('./workflows/index.tsx'),
  integrations: () => import('./Integrations'),
  settings: () => import('./Settings'),
}

const loaded = {}
const pending = {}

/** Start loading a page's chunk (safe to call many times). */
export const preloadPage = (id) => {
  if (!loaders[id] || loaded[id]) return Promise.resolve()
  pending[id] ??= loaders[id]()
    .then((m) => {
      loaded[id] = m.default
    })
    .catch(() => {
      delete pending[id]
    })
  return pending[id]
}

/** Renders the real component once its chunk is in, and only falls back to React.lazy before that. */
const page = (id) => {
  const Lazy = lazy(() => preloadPage(id).then(() => ({ default: loaded[id] })))
  function Page(props) {
    return createElement(loaded[id] ?? Lazy, props)
  }
  Page.displayName = `Page(${id})`
  return Page
}

export const PAGES = {
  dashboard: Dashboard,
  ...Object.fromEntries(Object.keys(loaders).map((id) => [id, page(id)])),
}

export const prefetchPages = () => Object.keys(loaders).forEach((id) => preloadPage(id))
