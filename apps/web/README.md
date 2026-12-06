# Dashboard 26 — Planora CRM Admin Dashboard

A CRM admin dashboard built with React and Vite. White cards float on a soft lavender canvas, a curved violet side band holds the navigation, and every screen has its own entrance animation. The home page mixes your day (notifications, assignments, calendar, tasks) with live charts.

Plain React and CSS. No UI library, no chart library, and no runtime dependencies besides React.

## Features

- **12 pages:** Dashboard, Deals, Contacts (people + companies), Analytics, Activity, Calendar, Inbox, Tasks, Messages, Workflows, Integrations, Settings
- **Dashboard:** greeting with live visitors, pinned board cards, KPI tiles with sparklines, swipeable notifications with inline reply, an assignment deck, a week calendar, today's tasks (list, cards or board view), premium card, goal rings, a meeting invite you can accept or reschedule, and charts: revenue wave, lead-source donut, won vs lost bars, team target rings and a satisfaction gauge
- **CRM features:** drag-and-drop pipeline and task boards, sortable and filterable tables with bulk actions, deal and contact drawers with notes, compose email, team chat with replies, workflow builder, integrations, CSV and JSON export
- **Search and commands:** press `⌘K` / `Ctrl K` (or `/`) to jump to any page, find deals, contacts and companies, or run an action. Press `?` for all shortcuts
- **Live data:** revenue and leads tick, visitors move, and new activity arrives on its own (can be turned off in Settings)
- **Undo everywhere:** deleting a deal, contact, task, event or notification shows a toast with an Undo button
- **Intro:** the logo draws itself on deep navy, flies into its place in the side band, and the dashboard opens out of it in an expanding circle before the cards land. Replay it from the account menu
- **Dock:** the side band magnifies like the macOS Dock — the icon under the cursor swells and its neighbours grow a little and step aside. The band and logo stay fixed while the page scrolls
- **Motion:** word-by-word titles, count-up numbers, charts that draw themselves, sliding indicators, a typing search bar, page transitions and scroll reveals
- **Themes:** light and dark mode, five accent colours (violet, blue, teal, rose, orange) and compact density
- **Responsive:** on phones the side band becomes a floating bottom dock
- **Accessible motion:** "Reduce motion" in Settings turns animation off, and the system setting is respected too

## Quick start

Requires **Node.js 20.19+ or 22.12+**.

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # production build into dist/
npm run preview  # serve the build locally
```

## Deploying

`npm run build` outputs a static site in `dist/`. Asset paths are relative and pages use hash routes (`#/deals`), so it runs from any folder on any static host (Netlify, Vercel, GitHub Pages, S3) without server configuration.

The dashboard ships in the main bundle. Every other page is its own small chunk that loads on first visit and is prefetched in the background once the intro has played.

## Customising

| What | Where |
| --- | --- |
| Your name, email and role | `USER` in `src/data/seed.js` |
| All demo data (team, companies, contacts, deals, tasks, events, emails, chats, workflows, integrations, chart series) | `src/data/seed.js`. Each list is a named export, so it is easy to swap for API calls |
| Colours, radii, shadows, fonts | The tokens at the top of `src/styles/tokens.css` |
| Overall size / density | `--z` in `src/styles/tokens.css` (0.82 on desktop, 0.9 from 1920px). Lower shows more on screen. Media queries are written in real viewport pixels |
| Space around the frame | `.app` padding and `.content` `--pad-r` in `src/styles/shell.css` |
| Accent colours | `[data-accent=…]` blocks in `src/styles/tokens.css` |
| Dark theme | `[data-theme='dark']` in `src/styles/tokens.css` |
| Side band and top tabs | `NAV` in `src/app/nav.js` (`rail: true` for the band, `top: true` for the tabs) |
| Search bar prompts | `SEARCH_PROMPTS` in `src/data/seed.js` |
| Board card illustrations | `src/components/Illustrations.jsx` |
| Intro timing | `BOOT_BASE` / `BOOT_MS` in `src/lib/motion.js`, the animation itself in `src/components/Boot.jsx` |
| Dock magnification strength | `MAX_SCALE`, `REACH` and `PUSH` at the top of `src/lib/dock.js` |
| Dashboard layout | `src/pages/Dashboard.jsx` and `src/styles/pages/dashboard.css` |
| Icons | `src/components/Icon.jsx`. Add a path by name |

## Project structure

```
src/
  app/          store (state + actions), live data, navigation
  components/   Icon, ui primitives, charts, illustrations
  layout/       side band, top bar, command palette
  modals/       forms, drawers, upgrade, reschedule, shortcuts
  pages/        one file per page (dashboard/ holds the home widgets)
  lib/          formatting, hooks, export helpers, confetti
  data/seed.js  all demo data
  styles/       tokens, atoms, charts, shell, modals and one file per page
```

## Browser support

Current Chrome, Edge, Safari (16.4+) and Firefox.
