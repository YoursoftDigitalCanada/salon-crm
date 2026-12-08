# Salon CRM SaaS — End-to-End Build Plan

Multi-tenant SaaS CRM for salons, barbershops, spas and clinics. Every salon signs up and runs on the
same servers and the same database, kept apart by `tenant_id`. The dashboard UI is your purchased
**Dashboard 26 (Planora)** theme. Its feature set is Pronto's full feature set **plus** every page in
the theme, **plus** your **AI calling agent** (`YoursoftDigitalCanada/ai-agent-platform`, ported in as `apps/voice`)
and a full **WhatsApp automation + booking bot**. **Nothing is cut.**

When the last phase is done, every item in the [Feature checklist](#2-feature-checklist-nothing-skipped)
works end to end and passes the [acceptance scenarios](#13-final-acceptance-scenarios).

---

## 0. Defaults I picked (change any of them before Phase 0)

| Decision | Default | Why |
|---|---|---|
| Market | **Canada first, India second** (owner's decision, 2026-12-07; review log #25) | Canadian salons launch first; India support stays built in and launches second. Currency, timezone and locale are set per tenant |
| New-salon defaults | CAD, a Canadian time zone (America/Toronto unless the owner picks another), the `en-CA` locale | India tenants pick INR, Asia/Kolkata, `en-IN` at sign-up |
| SaaS billing | **Stripe Billing** (Razorpay Subscriptions as the second adapter behind the same interface) | Canadian cards first; Razorpay keeps UPI autopay for India |
| Plan prices | Set and changed by the platform owner in the super-admin panel (Phase 16); not needed up front | Seeded as editable placeholders: Solo CA$39/mo (1 stylist); Team CA$79/mo incl. 3 staff + CA$15 per extra staff; Pro/AI CA$199/mo per location (unlimited staff, AI receptionist with a monthly minute allowance); 14-day trial; usage add-ons for AI minutes, SMS and phone numbers; yearly billing = 2 months free |
| Booking deposits / online pay | **Stripe** Checkout / Payment Links on each salon's own account (Razorpay as the second adapter, same interface) | The money goes straight to the salon |
| Sales tax | **Canada:** GST/HST/PST/QST by province (rates per tenant/branch, the right tax lines on receipts and invoices). **India:** GST (CGST/SGST/IGST, GSTIN, SAC/HSN) for India tenants | Before or during Phase 8 (POS) |
| Messaging | Email (Resend + SMTP), **SMS through Twilio (the main client channel in Canada)**, WhatsApp Cloud API, Telegram, Viber; MSG91 for India SMS | All Pronto channels, plus SMS. Marketing messages follow **CASL**: express or implied consent recorded, an unsubscribe in every message |
| Dashboard URL | `app.yourcrm.com` (tenant comes from the login token, with a switcher for multi-salon users) | One cookie domain and simpler auth |
| Booking URL | `yourcrm.com/b/{slug}` + optional `{slug}.yourcrm.com` + custom domain | All three are supported (Phase 7) |
| Languages | English, **French (fr-CA)**, Hindi, Spanish, Portuguese, Italian | Quebec requires French; Pronto's 4 languages plus Hindi stay |
| Voice telephony | **Twilio numbers first** (Canada); **Exotel** for Indian numbers later | Both providers are already built into your agent |
| Voice AI | OpenAI Realtime (`gpt-realtime-2`), with transcription and summaries | Already wired in your agent |
| WhatsApp | **Meta WhatsApp Cloud API direct** (no BSP markup), per-salon numbers through Embedded Signup | Cheapest option; Flows, interactive messages and documents are all supported |

---

## 1. Tech stack

| Layer | Choice |
|---|---|
| Dashboard | Your theme: React 19 + Vite, plain CSS, **plain JSX (not TypeScript)**: keep `allowJs`, write new files in TS, convert theme files as they get touched. Add **React Router 7**, **TanStack Query**, **react-hook-form + zod**, **date-fns-tz**, **i18next**, **@dnd-kit**, **Serwist/Workbox** (PWA) |
| Public booking app | Separate small Vite + React app that reuses the theme's `tokens.css` |
| Super-admin panel | A route group inside the dashboard, gated by `users.is_platform_admin` |
| API | Node 22 + TypeScript + **NestJS** + zod pipes + `@nestjs/swagger` (OpenAPI docs). *Your agent already runs NestJS on the **Fastify adapter** with a raw `ws` upgrade listener for media streams, so we use exactly that setup* |
| Voice service | `apps/voice`: NestJS app holding your agent's realtime/media-stream/telephony/tool/prompt/RAG/recording modules. Its own process (long-lived WebSockets, latency-sensitive), but the **same DB and tenant model** |
| ORM / DB | **Prisma** + **PostgreSQL 16** (RLS, `btree_gist`, `citext`, `pg_trgm`, **`pgvector`** for the agent's knowledge base) |
| Jobs | **Redis 7 + BullMQ** worker process (reminders, automations, imports, exports, webhooks) |
| Realtime | **Socket.IO** with the Redis adapter (calendar updates, inbox, team chat, notifications) |
| Files | S3-compatible storage (Cloudflare R2), presigned uploads |
| PDFs | `@react-pdf/renderer` for receipts and invoices |
| Auth | Built in-house: argon2id, 15-minute JWT access token, rotating refresh token in an httpOnly cookie, TOTP 2FA, Google OAuth |
| Proxy / TLS | **Caddy** with on-demand TLS (wildcard subdomains + salons' custom domains) |
| Infra | Docker Compose on a VPS. GitHub Actions → GHCR → SSH deploy |
| Monitoring | Sentry (web + api + worker), pino logs → Loki/Grafana, Uptime Kuma, BullMQ dashboard |
| Tests | Vitest (unit), Supertest (API), Playwright (E2E), plus a dedicated tenant-isolation suite |

---

## 2. Feature checklist (nothing skipped)

### A. SaaS platform
- [ ] Salon signup → create tenant → onboarding wizard (business type preset, hours, services, staff, branding)
- [ ] Plans (seeded placeholders Solo / Team / Pro-AI in CAD, editable by the platform owner; see §0), 14-day trial, Stripe subscription (Razorpay for India), upgrade/downgrade, proration, cancel, invoices + PDF
- [ ] Plan limits enforced (staff, branches, clients, bookings/month, SMS/WhatsApp credits, modules)
- [ ] Dunning: past_due → grace period → read-only → suspended, with email notices
- [ ] Super-admin: tenant list/search, impersonate (audited), suspend/activate, change plan, extend trial, MRR/churn/signup metrics, global announcements, feature flags per tenant
- [ ] Multiple branches (locations) per tenant
- [ ] Module toggles (Bookings, CRM, POS, Inventory, Notifications, Leads, Inbox, Team chat, Workflows); disabled modules disappear from the nav
- [ ] Business-type presets (Salon, Barbershop, Spa, Clinic, Fitness, Tattoo, Shop/Kiosk, Cafe)
- [ ] White-label: logo, brand color (drives the theme accent), custom booking domain

### B. Auth & team
- [ ] Register, login, logout, email verification, forgot/reset password, change email
- [ ] Google OAuth, TOTP 2FA, session list + revoke
- [ ] Invite team members by email; roles **Owner / Manager / Receptionist / Staff** + custom permission overrides
- [ ] One user can belong to several salons (tenant switcher)
- [ ] Audit log of every write

### C. Bookings & calendar
- [ ] Calendar views: day (staff columns / resources), week, month, list, plus a "my calendar" view for staff
- [ ] Drag and drop to move or reassign, resize to change duration, color by staff/service/status
- [ ] Create from an empty slot, multi-service appointments (back-to-back, different staff per service)
- [ ] Status flow: pending → confirmed → checked-in → in-progress → completed / cancelled / no-show
- [ ] Recurring appointments, group/class capacity bookings, waitlist with auto-offer
- [ ] Business hours with breaks, staff shifts with breaks, staff time off, holidays/closures, buffer time
- [ ] Double booking impossible (Postgres exclusion constraint)
- [ ] Walk-in queue
- [ ] Google Calendar two-way sync per staff member, plus an "Add to Google Calendar" link for clients, plus an ICS feed
- [ ] Realtime: a new online booking pops up on every open calendar

### D. Public booking page
- [ ] Book with name + phone only (no account); OTP phone verification is optional
- [ ] Choose service(s) → staff (or "any") → date → slot → details → confirm
- [ ] Deposit / full prepayment via Stripe, or Razorpay for India salons (optional per service)
- [ ] Self-service manage link: reschedule / cancel within the policy window
- [ ] Salon mini-site: services + prices, staff, hours, address/map, reviews
- [ ] Embeddable widget (`<script>` / iframe) and a QR code
- [ ] Post-visit review request + rating collection

### E. CRM / Clients
- [ ] Client list: search, filters, sort, bulk actions (tag, message, export, delete), saved segments
- [ ] Client profile: contact info, birthday, gender, notes, tags, visit history, purchases, spend/LTV, no-shows, upcoming bookings, messages, files/photos (before/after), allergies/formula notes, consent forms
- [ ] Duplicate detection + merge
- [ ] CSV/Excel import with column auto-detect, including Fresha, Vagaro, Booksy, Mindbody and Square formats
- [ ] Export CSV/Excel/JSON
- [ ] Opt-in flags per channel (marketing vs transactional), unsubscribe links
- [ ] Loyalty points, memberships/packages (prepaid N sessions), gift cards, client wallet/credit

### F. Leads pipeline (theme "Deals" page)
- [ ] Enquiries from the booking page, WhatsApp, Instagram, walk-in and phone
- [ ] Kanban + list, stages New → Contacted → Interested → Booked → Won/Lost, value, owner, convert to client

### G. POS & checkout
- [ ] Cart with services + products + packages + gift cards; open sales straight from an appointment
- [ ] Discounts (line/cart, % or fixed, coupon codes), tax (Canada GST/HST/PST/QST by province; India GST; inclusive/exclusive), tips, staff per line
- [ ] Split payments: cash, card, UPI, bank transfer, gift card, wallet, online link
- [ ] Receipts: print (80 mm thermal), PDF, email, WhatsApp; per-tenant receipt numbering
- [ ] Refunds (full/partial), void, sales history with search by client/item/date, day-end cash register close (Z-report)
- [ ] **Offline POS**: PWA + IndexedDB queue that syncs when back online, with idempotency keys
- [ ] Barcode scanner (USB/Bluetooth keyboard wedge) + manual product grid
- [ ] Staff commissions (per service/product %, or fixed) + commission report

### H. Inventory
- [ ] Products: SKU, barcode, category, brand, unit, cost/sell price, tax, photo, retail vs professional use
- [ ] Stock movements ledger (purchase, sale, adjustment, return, internal use, transfer between branches)
- [ ] Suppliers + purchase orders → receive stock
- [ ] Low-stock alerts (email/WhatsApp/Telegram), stock-take
- [ ] CSV/Excel import (auto-detect columns) and export of products + sales

### I. Notifications & automations (theme "Workflows" page)
- [ ] Channels: Email (Resend/SMTP), WhatsApp Cloud API, Telegram bot, Viber bot, SMS
- [ ] Events: booking confirmation, rescheduled, cancelled, 24h reminder, 1h reminder, thank-you + review request, reactivation (no visit in N days), birthday, low stock, owner new-booking alert, payment receipt
- [ ] Editable templates per event × channel × language, with variables (`{{client.name}}`, `{{appointment.time}}`…)
- [ ] Workflow builder: trigger → conditions → actions (send message, wait, add tag, create task, notify staff), on/off, run log
- [ ] Marketing campaigns: pick a segment → template → schedule → delivery/open stats
- [ ] Per-tenant credentials (own WhatsApp number / bot / SMTP) with fallback to platform credentials
- [ ] Notification log with status + retry

### J. Inbox & messages
- [ ] **Inbox** (theme Inbox page): unified two-way client conversations across WhatsApp, Email, Telegram, Viber and SMS, with assign/close/snooze, quick replies, and booking straight from a thread
- [ ] **Messages** (theme Messages page): internal team chat, channels + DMs, replies, realtime

### K. Tasks, activity, dashboard, analytics
- [ ] Tasks: board/list/cards, due dates, assignee, linked client/appointment, auto-created by workflows
- [ ] Activity feed (theme Activity page): everything that happened, filterable
- [ ] Dashboard: today's appointments, revenue today + 7-day sparkline, KPIs, notifications, my tasks, week calendar, goals
- [ ] Analytics: revenue (by day/service/staff/branch/payment method), top services/products, client LTV, retention/rebooking rate, visit frequency, no-show rate, staff utilisation + targets, lead funnel, campaign ROI, CSAT from reviews; exports
- [ ] Command palette (⌘K): search clients/appointments/products, run actions
- [ ] Notifications bell (in-app) + web push

### L. Settings & integrations
- [ ] Profile, appearance (theme light/dark/accent/density from your theme), language
- [ ] Business: details, branches, hours, holidays, booking policy, tax, receipt layout, currency/timezone
- [ ] Services & categories, staff & shifts, roles & permissions, modules, templates, billing
- [ ] Integrations page: WhatsApp, Telegram, Viber, SMTP/Resend, SMS, Razorpay, Google Calendar, Google Business reviews link, Meta/Instagram leads webhook, Zapier-style outgoing webhooks + public API keys
- [ ] Data export (GDPR/DPDP): full tenant export; account deletion

### M. Cross-cutting
- [ ] Multi-language UI (5 locales) + per-client notification language
- [ ] PWA installable on desktop/mobile, responsive (theme's bottom dock on phones)
- [ ] Rate limiting, CAPTCHA (Turnstile) on public booking/signup, CSP, encrypted secrets; OTP SMS capped per phone and IP (SMS pumping protection)
- [ ] Compliance: call-recording + AI disclosure line at the start of every AI call ("This call is answered by our AI assistant and may be recorded"),
      per-tenant recording retention (auto-delete after N days), DPDP consent records, TRAI rules (transactional vs promotional, DND, 9:00–21:00 calling)

### N. WhatsApp automation & booking bot
- [ ] **Connect:** each salon connects its own WhatsApp number through Meta **Embedded Signup** (button in Integrations); platform number as fallback.
      Most salons already use the **WhatsApp Business app** on their number, so support **coexistence onboarding** (the app keeps working, history syncs,
      messages sent from the phone show up in the Inbox). Otherwise salons must give up the app or use a new number, and many won't
- [ ] **Template manager:** create, submit and sync Meta templates (utility / marketing / authentication) with approval status, per language
- [ ] **E-bill:** on every paid sale, the receipt PDF is sent as a WhatsApp document (utility template `receipt_v1`: "Hi {{name}}, thanks for visiting {{salon}}. Your bill of ₹{{total}} is attached"), plus a **Pay balance** button when partly paid, and a re-send action from sales history
- [ ] **Reminders with buttons:** 24h + 2h reminder with `Confirm` / `Reschedule` / `Cancel` quick replies, which update the appointment immediately; no reply after N hours → escalate to an AI voice call (see O)
- [ ] **Booking confirmation, reschedule and cancellation messages**, each with the manage link + Google Calendar link + location pin
- [ ] **Book via WhatsApp, structured:** "Hi" → menu (Book / My bookings / Prices / Location / Talk to us) → **WhatsApp Flow** form (service → staff → date picker → live slots from the availability engine → confirm), so no free-text parsing is needed
- [ ] **Book via WhatsApp, AI conversational:** free text in English, Hindi or Hinglish ("kal shaam 5 baje haircut with Rahul") handled by the **same agent tool registry** as the voice agent (check_availability, book, reschedule, cancel, prices, FAQ from the knowledge base) using a text LLM; voice notes are transcribed and answered too
- [ ] **Human handoff:** "talk to human", low confidence or an angry tone → conversation assigned in the Inbox, bot paused for that thread, auto-resumes after 24h idle
- [ ] **Deposits/payments in chat:** Razorpay payment link (or WhatsApp Pay in India) with a "booking confirmed after payment" webhook
- [ ] **Feedback:** after `completed` + 2h, a rating message (1–5 buttons or Flow) → `reviews`; ≥4 → send the Google review link; ≤2 → task for the manager + owner alert
- [ ] **Rebooking nudges** ("It's been 4 weeks since your haircut — book again?"), birthday offers, package expiry, membership renewal, waitlist slot offers (first to tap gets it), reactivation campaigns
- [ ] **Owner/staff bot:** owner gets daily summary + new-booking alerts; staff get "your schedule tomorrow" and can reply `done` / `late 10`
- [ ] **Marketing broadcasts** to segments with opt-in checks, 24h session-window rules, per-tenant messaging tier/quality tracking, and cost tracking per message (Meta's per-message pricing)
- [ ] **Catalog:** sync products/services into the WhatsApp catalog; customers order retail products in chat → POS sale
- [ ] Opt-in capture (booking page checkbox, keyword `START`), `STOP` keyword opt-out, delivery/read receipts into `messages`

### O. AI voice agent (your ai-agent-platform, ported in)
**Inbound — AI receptionist on the salon's number (Exotel/Twilio, purchased, forwarded or ported):**
- [ ] Answers 24/7, or only after hours / when busy / on no answer (call-forwarding rules per salon)
- [ ] Books, reschedules and cancels using the **real salon availability engine** (service, staff, multi-service)
- [ ] Answers prices, services, hours, location, offers and policies from the knowledge base (RAG over services, FAQs and the salon website)
- [ ] Recognises returning clients by caller ID (customer memory): "Hi Priya, same as last time with Rahul?"
- [ ] Transfers to the front desk / owner (warm transfer), takes a message → task, or sends a WhatsApp/SMS link
- [ ] After the call: WhatsApp confirmation, recording, transcript, AI summary, sentiment and outcome on the client timeline
- [ ] Languages: English, Hindi, Hinglish (plus the other UI locales), chosen per salon or auto-detected

**Outbound — calls the agent places (each one is a workflow action and a campaign type):**
- [ ] **Reminder + confirmation call** for high-value or new-client appointments, or when the WhatsApp reminder is unanswered → confirm / reschedule / cancel live
- [ ] **Feedback / NPS call** after the visit → rating + comment saved to `reviews`, complaint → manager task + callback
- [ ] **No-show follow-up** → "we missed you, want to rebook?" → books on the call
- [ ] **Rebooking-due call** (service-specific interval, e.g. colour touch-up at 6 weeks)
- [ ] **Waitlist offer call** when a slot frees up (calls in order until someone accepts)
- [ ] **Reactivation call** for clients not seen in N days, with an offer
- [ ] **Lead follow-up** for enquiries from Instagram, web or missed calls
- [ ] **Missed-call callback:** a call the salon missed gets an AI callback within minutes, plus a WhatsApp message
- [ ] **Staff absence reschedule:** a stylist calls in sick → the agent calls every affected client and moves them to another staff member or time
- [ ] **Deposit/payment due, package expiring, membership renewal, birthday offer** calls
- [ ] **Campaign calling** to a segment (new service launch), with per-tenant concurrency, calling hours 9:00–21:00 local, DND/opt-out checks and voicemail detection (leaves a message + sends WhatsApp)

**Agent management (in the CRM, not a separate app):**
- [ ] AI Agent page: voice, persona, greeting, language, business hours behaviour, transfer number, which tools are enabled
- [ ] Prompt layers + templates per call reason (from your prompt-engine), with a preview/test call from the browser (WebRTC)
- [ ] Knowledge base: auto-filled from services/prices/hours/policies, plus uploaded PDFs, website scraping and FAQs
- [ ] Phone numbers: buy (Twilio/Exotel marketplace), forward an existing number, port in (your port-request module)
- [ ] Calls page: list, filters, search, recording player, transcript, summary, outcome, export
- [ ] Usage metering of call minutes + AI cost per tenant → plan limits and billing add-ons
- [ ] Web chat widget on the booking page, backed by the same agent

---

## 2B. Your ai-agent-platform: audit and reuse map

I read the repo (last commit July 2026; NestJS + Next.js + Prisma; ~45 API modules, ~60 migrations, ~150 spec files).
**It is further along than "incomplete":** the voice core is built, hardened and unit-tested. What it lacks is real production
call evidence, salon-specific booking logic and WhatsApp. Its own launch report says `CONDITIONAL_GO`, with 0 real inbound/outbound calls,
reminders and campaigns executed in production.

| Module(s) | State | Plan |
|---|---|---|
| `realtime`, `media-stream`, `openai` (OpenAI Realtime ↔ Twilio/Exotel bidirectional audio, VAD, barge-in, latency metrics) | ✅ Built + audited | **Port as is** into `apps/voice` |
| `telephony` (Twilio + Exotel providers), `twilio`, `voice` (inbound routing, TwiML, webhooks, signature guards, number marketplace) | ✅ Built | **Port**; add Exotel inbound streaming test with an Indian number |
| `external-number`, `port-request` (forwarding, porting) | ✅ Built | **Port** |
| `outbound-call`, `campaign` (serial dialer, voicemail detection, scheduling) | ✅ Built, serial only | **Port**; add per-tenant concurrency (2–5 lines), calling-hours window, DND check, salon call reasons |
| `tool` (registry, validation, audit, executor) | ✅ Framework solid | **Port the framework, rewrite the tools** (see below) |
| `prompt-engine` (layered prompts, templates, versioning, preview) | ✅ Built | **Port**; add salon prompt templates per call reason, in English and Hindi |
| `knowledge-base`, `rag`, `embedding`, `faq`, `website-scraper` (pgvector) | ✅ Built, never run on live data | **Port**; auto-sync services/prices/hours into the KB |
| `customer-memory`, `call-summary`, `recording`, `transcription` | ✅ Built | **Port**; write summaries to the CRM client timeline |
| `usage` (metering) | ✅ Built | **Port**; feed CRM billing |
| `widget` (web chat) | ✅ Built | **Port**; embed on the booking page |
| `appointment` + `availability` | ⚠️ Generic: per organisation/agent, fixed duration, **no staff, services, multi-service, breaks or time off** | **Replace** with the CRM availability engine (§8) |
| `lead`, `customer`, `customer-timeline`, `contact` models | ⚠️ Duplicates the CRM | **Replace** with CRM clients/leads/timeline |
| `automation`, `workflow-builder` (triggers: new lead, missed/completed/upcoming appointment; actions: CALL/SMS/EMAIL) | ⚠️ Narrow | **Merge** into the CRM workflow engine; `CALL` becomes one action type next to WhatsApp |
| `communication` (SMS via Twilio/Exotel, threads, retry) | ⚠️ `WHATSAPP` exists only as an enum value, **no provider** | **Replace** with CRM channel adapters + the new WhatsApp module |
| `auth`, `user`, `organization`, `tenant`, `billing`, `payments`, `admin` | Duplicates the CRM | **Drop**; the CRM owns them. `organizationId` maps to `tenant_id` |
| Next.js dashboard (`apps/web`) | Separate UI | **Drop**; its screens are rebuilt in your theme (Calls, AI Agent, Numbers, Knowledge) |

**Gaps to close (Phases 12–13, 17):**
1. Agent tools today are only `book_appointment`, `create_lead`, `search_knowledge`, `send_email`, `send_sms`. **Add:** `find_client`, `list_services`, `get_prices`,
   `check_availability`, `book_appointment` (service+staff aware), `reschedule_appointment`, `cancel_appointment`, `confirm_appointment`,
   `get_my_appointments`, `add_to_waitlist`, `record_feedback`, `send_whatsapp`, `take_message`, `transfer_call`, `end_call`.
2. `transfer_call` is referenced in the prompt orchestrator but **no tool implements it** → build warm transfer (Twilio `<Dial>` / Exotel connect).
3. `APPOINTMENT_REMINDER` is mapped to `MANUAL_CALL` (a workaround) → add proper reasons: `REMINDER`, `FEEDBACK`, `NO_SHOW`, `REBOOK_DUE`, `WAITLIST_OFFER`,
   `MISSED_CALL_CALLBACK`, `STAFF_ABSENCE_RESCHEDULE`, `PAYMENT_DUE`, `PACKAGE_EXPIRY`, `BIRTHDAY`, `CAMPAIGN`.
4. VAD/turn-taking was tuned for a US/Canada corpus (its own QA doc says so) → test and tune with Indian English, Hindi and Hinglish in noisy salon settings.
5. No live provider soak test yet → run the 50-call soak from its QA doc before launch.
6. Metrics are stored locally on the VPS → send them to Grafana/Prometheus.
7. It has no Docker (native services only) → add it to our compose stack.

---

## 3. System architecture

```
                         Cloudflare DNS (*.yourcrm.com, custom domains → CNAME)
                                           │
                                     ┌─────▼─────┐
                                     │   Caddy   │  TLS (on-demand), routing, gzip
                                     └─┬───┬───┬─┘
          app.yourcrm.com ─────────────┘   │   └──────────── yourcrm.com/b/{slug}, {slug}.yourcrm.com, custom domain
          (static dashboard SPA)           │                  (static booking SPA)
                                     api.yourcrm.com
                                           │
                     ┌─────────────────────▼───────────────────┐
                     │  API (NestJS, N replicas, stateless)    │──── Socket.IO (Redis adapter)
                     │  auth → tenant ctx → RBAC → zod → svc    │
                     └───┬─────────▲─────┬──────────────┬──────┘
                         │         │     │              │ enqueue
                         │   tool calls  │              │
                         │  (in-process  │              │
                         │   domain svc) │              │
                 ┌───────▼──────┐  ┌──┴──────────┐  ┌──────▼──────┐
                 │ PostgreSQL 16 │  │ voice svc   │  │  Worker(s)  │── WhatsApp Cloud API / Telegram /
                 │ RLS + pgvector│◄─┤ (apps/voice)│  │  BullMQ     │   Viber / Email / SMS / Razorpay /
                 └───────┬──────┘  │ WS media    │  └─────────────┘   Google Calendar / LLM (WA bot)
                         │         └──┬───────┬──┘
                  nightly backup      │       │ WebSocket (bidirectional audio)
                     → R2       Twilio / Exotel ◄──► OpenAI Realtime
                                (PSTN calls)
           Redis: cache, queues, rate limits, sessions        R2: logos, photos, receipts, recordings, exports
```

**Voice call flow:** the caller dials the salon number → Exotel/Twilio webhook `voice.yourcrm.com/…/incoming` → the voice service resolves the tenant from the
dialled number → opens a media-stream WebSocket ↔ OpenAI Realtime with the salon prompt + client memory → the model calls tools →
tools run **the same `packages/domain` services as the API** (availability, appointments, clients) inside `db.tenant()` → the result goes back to the model →
when the call ends: recording → transcription → summary → client timeline + WhatsApp confirmation.

**WhatsApp flow:** Meta webhook → `api/webhooks/whatsapp` (signature check, tenant from `phone_number_id`) → `messages` row → router:
button reply / Flow submit → deterministic handler; free text → **bot engine** (text LLM + the same tool registry), or a human if the thread is assigned →
reply through the Cloud API → delivery/read webhooks update the status.

**Request lifecycle (tenant-scoped):**
1. `Authorization: Bearer <jwt>` → payload `{ sub: userId, tid: tenantId, role, perms }`.
2. A middleware loads the membership (cached 60 s in Redis), checks tenant status (suspended → 402) and the module toggle.
3. The RBAC guard checks the permission for the route (e.g. `appointments.write`).
4. The handler calls `db.tenant(tid, tx => service(tx, input))`, which opens a transaction and runs
   `SELECT set_config('app.tenant_id', tid, true)` so **RLS filters every query**.
5. The write is recorded in `audit_logs`; domain events (e.g. `appointment.created`) → BullMQ + Socket.IO room `tenant:{tid}`.

---

## 4. Multi-tenancy design

- **Model:** shared database, shared schema, `tenant_id uuid NOT NULL` on every tenant-owned table.
- **Layer 1, application:** every repository function takes `tx` from `db.tenant()` only, and a lint rule bans the raw `prisma` client outside `packages/db`.
- **Layer 2, Postgres RLS:** `ALTER TABLE x ENABLE ROW LEVEL SECURITY; ALTER TABLE x FORCE ROW LEVEL SECURITY;`
  policy `tenant_id = current_setting('app.tenant_id', true)::uuid`. The API connects as role `app_user`
  (not owner, `NOBYPASSRLS`). Migrations run as `app_owner`. Platform tables (users, plans) have no tenant RLS.
- **Layer 3, composite foreign keys:** every child references `(tenant_id, parent_id)` →
  `parent(tenant_id, id)`, so a row can never point at another salon's client/staff/service, even by a forged id.
- **Public endpoints and webhooks have no tenant yet**, and RLS would hide the very row needed to find it. Use small
  `SECURITY DEFINER` lookup functions that return only the `tenant_id`: `tenant_by_slug(slug)`, `tenant_by_host(host)`,
  `tenant_by_phone_number(e164)` (voice), `tenant_by_wa_phone_id(id)` (WhatsApp), `tenant_by_manage_token(hash)`. Cache them,
  then continue through the normal `db.tenant()` path.
- **Prisma + RLS:** `db.tenant()` is a Prisma client extension that wraps each operation in a transaction that first runs `set_config`. Postgres is reached
  through PgBouncer in *transaction* mode, so the setting can never leak between requests.
- **Ported agent code:** it has ~3,200 `organizationId` references in 250 files. **Don't rename them.** Voice tables keep the Prisma field name
  `organizationId` with `@map("tenant_id")`, and its `PrismaService` provider is swapped for the tenant-scoped client, so the code mostly works unchanged.
- **Worker:** each job payload carries `tenantId` and runs inside `db.tenant()`.
- **Super-admin:** uses a separate `platform` connection role with `BYPASSRLS`, only on `/v1/admin/*`; every action is audited.
- **Tests:** CI seeds two tenants and asserts that every endpoint returns 404 for the other tenant's ids.
- **Per-tenant numbering:** `tenant_counters(tenant_id, key)` + `UPDATE … RETURNING` for receipt and booking reference numbers.
- **Noisy neighbours:** per-tenant rate limits (Redis) and per-tenant job concurrency in BullMQ.
- **Custom domains:** Caddy on-demand TLS calls an `ask` endpoint (`/internal/tls-allowed?domain=`) that only approves verified `tenants.custom_domain` values. Without it, anyone could make you request certificates for any domain.

---

## 5. Database schema

`id uuid pk default gen_random_uuid()`, `created_at`/`updated_at timestamptz`, and `deleted_at` (soft delete)
apply to all tables unless noted. Money is stored as `numeric(12,2)`. Times are stored as `timestamptz` (UTC); the tenant/branch timezone is used for display and for slot maths.

### 5.1 Platform (no tenant RLS)
```
plans(id, code uq, name, price_monthly, price_yearly, currency, limits jsonb, features jsonb, provider_plan_ids jsonb, is_public, sort)
tenants(id, name, slug citext uq, business_type, status[trial|active|past_due|read_only|suspended|cancelled],
        plan_id, trial_ends_at, country, currency, timezone, locale, logo_url, brand_color,
        custom_domain uq null, domain_verified_at, enabled_modules text[], feature_flags jsonb, onboarding_step)
subscriptions(id, tenant_id, provider, provider_customer_id, provider_subscription_id, status, interval,
              current_period_start, current_period_end, cancel_at_period_end, quantity)
platform_invoices(id, tenant_id, number, amount, tax, currency, status, provider_invoice_id, pdf_url, issued_at, paid_at)
usage_counters(tenant_id, period yyyymm, metric[bookings|sms|whatsapp|emails], value, pk(tenant_id,period,metric))
users(id, email citext uq, password_hash null, name, phone, avatar_url, locale, email_verified_at,
      totp_secret_enc null, is_platform_admin bool, last_login_at)
oauth_accounts(id, user_id, provider, provider_user_id, uq(provider, provider_user_id))
memberships(id, tenant_id, user_id, role[owner|manager|receptionist|staff], permissions jsonb, staff_id null,
            status[active|disabled], uq(tenant_id,user_id))
invitations(id, tenant_id, email, role, token_hash, invited_by, expires_at, accepted_at)
refresh_tokens(id, user_id, family_id, token_hash uq, expires_at, revoked_at, ip, user_agent)
auth_tokens(id, user_id, type[verify_email|reset_password|change_email|magic], token_hash, expires_at, used_at)
api_keys(id, tenant_id, name, prefix, key_hash, scopes text[], last_used_at, revoked_at)
announcements(id, title, body, audience jsonb, starts_at, ends_at)
audit_logs(id, tenant_id null, user_id null, impersonator_id null, action, entity, entity_id, diff jsonb, ip, at)
```

### 5.2 Tenant setup
```
branches(id, tenant_id, name, address, city, lat, lng, phone, timezone, is_default, is_active)
business_hours(id, tenant_id, branch_id, weekday 0-6, open_time, close_time, break_start, break_end, is_closed)
closures(id, tenant_id, branch_id null, starts_on, ends_on, reason)
booking_settings(tenant_id pk, slot_interval_min, min_notice_min, max_advance_days, allow_any_staff,
                 auto_confirm, cancel_window_h, reschedule_window_h, deposit_mode[none|percent|fixed|full],
                 deposit_value, require_otp, waitlist_enabled, terms_text)
tax_rates(id, tenant_id, name, rate, is_inclusive, is_default)
tenant_settings(tenant_id pk, receipt_header, receipt_footer, gstin, legal_name, state_code /* place of supply */, invoice_prefix,
                loyalty jsonb, recording_retention_days, misc jsonb)
pos_devices(id, tenant_id, branch_id, name, device_code /* D1, D2 */, last_seen_at)
invoice_series(tenant_id, branch_id, device_id, fy /* 2026-27 */, prefix, next_no, pk(tenant_id, device_id, fy))
   -- GST needs gap-free sequential numbers per series; each POS device gets its own series so offline sales
   -- get a final invoice number on the device (e.g. B1-D2/26-27/000123), not a provisional one
tenant_counters(tenant_id, key, value, pk(tenant_id,key))
```

### 5.3 Staff & services
```
staff(id, tenant_id, branch_id, user_id null, name, title, phone, email, color, avatar_url, bio,
      commission_service_pct, commission_product_pct, is_bookable, is_active, sort, gcal_refresh_token_enc, gcal_calendar_id)
staff_shifts(id, tenant_id, staff_id, weekday, start_time, end_time, break_start, break_end, valid_from, valid_to)
staff_time_off(id, tenant_id, staff_id, starts_at, ends_at, reason, approved_by)
service_categories(id, tenant_id, name, sort)
services(id, tenant_id, category_id, name, description, duration_min, buffer_before_min, buffer_after_min,
         price, price_type[fixed|from|free], tax_rate_id, color, capacity int default 1,
         online_bookable, deposit_override jsonb, image_url, is_active, sort, sac_code /* GST, e.g. 999721 */,
         rebook_interval_days null /* drives rebook-due nudges and calls */)
staff_services(tenant_id, staff_id, service_id, price_override, duration_override, pk(staff_id, service_id))
resources(id, tenant_id, branch_id, name, type)            -- chairs, rooms, beds
service_resources(tenant_id, service_id, resource_id)
```

### 5.4 Clients / CRM
```
clients(id, tenant_id, first_name, last_name, phone_e164, email citext, gender, birthday, address,
        source, referred_by_client_id, notes, preferred_staff_id, locale,
        opt_in_marketing, opt_in_whatsapp, opt_in_sms, opt_in_email, telegram_chat_id, viber_user_id,
        visits_count, total_spent, last_visit_at, no_show_count, loyalty_points, wallet_balance,
        household_id null, is_primary_contact bool)
        -- phone is NOT unique: families share one number (mother books for kids). Index (tenant_id, phone_e164);
        -- WhatsApp/voice match by phone, then ask "booking for Priya or Aarav?" when several clients share it.
        -- duplicate detection = same phone + similar name (pg_trgm). + pg_trgm index on name/phone/email
tags(id, tenant_id, name, color, uq(tenant_id,name))
client_tags(tenant_id, client_id, tag_id, pk(client_id, tag_id))
client_notes(id, tenant_id, client_id, author_id, body, is_pinned, kind[note|formula|allergy|medical])
client_files(id, tenant_id, client_id, url, kind[photo_before|photo_after|consent|doc], appointment_id null)
consent_forms(id, tenant_id, name, body_html, is_active)
consent_signatures(id, tenant_id, form_id, client_id, signature_url, signed_at, ip)
segments(id, tenant_id, name, filter jsonb)
reviews(id, tenant_id, client_id, appointment_id, staff_id, rating 1-5, comment, is_public, replied_text)
```

### 5.5 Leads
```
lead_stages(id, tenant_id, name, sort, kind[open|won|lost])
leads(id, tenant_id, name, phone, email, source, stage_id, value, owner_user_id, client_id null,
      service_interest, notes, lost_reason, last_contacted_at)
```

### 5.6 Appointments
```
appointments(id, tenant_id, branch_id, client_id, ref_code, status[pending|confirmed|checked_in|in_progress|completed|cancelled|no_show],
             source[online|walk_in|phone|staff|widget|whatsapp], starts_at, ends_at, notes, internal_notes,
             cancel_reason, cancelled_by, recurrence_id null, sale_id null, deposit_amount, deposit_status,
             manage_token_hash, created_by)
appointment_items(id, tenant_id, appointment_id, service_id, staff_id, resource_id null, starts_at, ends_at,
                  blocked_range tstzrange /* starts_at - buffer_before … ends_at + buffer_after, set by trigger */,
                  price, duration_min, status, blocks_staff bool default true /* false for class attendees */,
                  EXCLUDE USING gist (tenant_id WITH =, staff_id WITH =, blocked_range WITH &&)
                    WHERE (blocks_staff AND deleted_at IS NULL AND status NOT IN ('cancelled','no_show')),
                  EXCLUDE USING gist (tenant_id WITH =, resource_id WITH =, blocked_range WITH &&)
                    WHERE (resource_id IS NOT NULL AND deleted_at IS NULL AND status NOT IN ('cancelled','no_show')))
class_sessions(id, tenant_id, service_id, staff_id, starts_at, ends_at, capacity)       -- group bookings
class_attendees(id, tenant_id, session_id, client_id, appointment_id, status)
recurrences(id, tenant_id, rule text /*RRULE*/, until)
waitlist(id, tenant_id, client_id, service_id, staff_id null, date_from, date_to, time_pref, status, offered_at)
walk_in_queue(id, tenant_id, branch_id, client_id null, name, service_id, staff_id null, status, position, joined_at)
```
Indexes: `(tenant_id, staff_id, starts_at)`, `(tenant_id, branch_id, starts_at)`, `(tenant_id, client_id, starts_at desc)`.

### 5.7 POS, payments, loyalty
```
sales(id, tenant_id, branch_id, number, client_id null, appointment_id null, status[open|paid|partially_paid|refunded|void],
      subtotal, discount_total, tax_total, tip_total, total, paid_total, coupon_id null, register_session_id,
      offline_client_id uq null /* idempotency for offline POS */, device_id, invoice_no uq, place_of_supply,
      client_gstin null /* B2B */, created_by, closed_at)
sale_items(id, tenant_id, sale_id, item_type[service|product|package|gift_card|membership], ref_id, name,
           qty, unit_price, discount, tax_rate, tax, cgst, sgst, igst, sac_or_hsn, total, staff_id null, commission_amount)
payments(id, tenant_id, sale_id, method[cash|card|upi|bank|gift_card|wallet|online|loyalty], amount,
         reference, provider, provider_payment_id, status[pending|succeeded|failed|refunded], received_by)
refunds(id, tenant_id, payment_id, sale_item_id null, amount, reason, restock bool, created_by)
coupons(id, tenant_id, code, type[percent|fixed], value, min_spend, max_uses, used_count, valid_from, valid_to, applies_to jsonb)
register_sessions(id, tenant_id, branch_id, opened_by, opening_cash, closed_by, closing_cash, expected_cash, opened_at, closed_at)
cash_movements(id, tenant_id, register_session_id, type[in|out], amount, reason)
packages(id, tenant_id, name, price, validity_days, items jsonb /* [{service_id, qty}] */)
client_packages(id, tenant_id, client_id, package_id, sale_id, remaining jsonb, expires_at)
memberships_plans(id, tenant_id, name, price, interval, benefits jsonb)
client_memberships(id, tenant_id, client_id, plan_id, status, current_period_end)
gift_cards(id, tenant_id, code uq, initial_amount, balance, client_id null, expires_at, sale_id)
loyalty_ledger(id, tenant_id, client_id, points, reason, ref_type, ref_id)
wallet_ledger(id, tenant_id, client_id, amount, reason, ref_type, ref_id)
commissions(id, tenant_id, staff_id, sale_item_id, amount, period, paid_at)
```

### 5.8 Inventory
```
product_categories(id, tenant_id, name)
suppliers(id, tenant_id, name, phone, email, gstin, address)
products(id, tenant_id, category_id, supplier_id, name, brand, sku, barcode, unit, cost_price, sell_price,
         tax_rate_id, hsn_code, low_stock_threshold, is_retail, is_professional, photo_url, is_active,
         uq(tenant_id,sku), uq(tenant_id,barcode))
stock_levels(tenant_id, product_id, branch_id, qty, pk(product_id, branch_id))
stock_movements(id, tenant_id, product_id, branch_id, qty_change, reason[purchase|sale|adjustment|return|internal_use|transfer_in|transfer_out|stocktake],
                ref_type, ref_id, unit_cost, note, created_by)
purchase_orders(id, tenant_id, branch_id, supplier_id, number, status[draft|ordered|partial|received|cancelled], total, expected_at)
purchase_order_items(id, tenant_id, po_id, product_id, qty_ordered, qty_received, unit_cost)
stocktakes(id, tenant_id, branch_id, status, started_by, completed_at)
stocktake_items(id, tenant_id, stocktake_id, product_id, expected_qty, counted_qty)
```

### 5.9 Messaging, automations, tasks
```
channel_accounts(id, tenant_id, channel[whatsapp|telegram|viber|email|sms], config_enc jsonb, status, webhook_secret, is_default)
message_templates(id, tenant_id, event, channel, locale, subject, body, wa_template_name, is_active)
conversations(id, tenant_id, client_id null, channel, external_id, assignee_user_id, status[open|snoozed|closed], last_message_at, unread_count)
messages(id, tenant_id, conversation_id, direction[in|out], body, attachments jsonb, status[queued|sent|delivered|read|failed],
         provider_message_id, error, sent_by)
notification_log(id, tenant_id, client_id, appointment_id null, event, channel, recipient, status, error, provider_id, attempts,
                 dedupe_key /* e.g. reminder_24h:{appt_id}:whatsapp, birthday:{client_id}:2026 */, uq(tenant_id, dedupe_key))
workflows(id, tenant_id, name, trigger_type, trigger_config jsonb, conditions jsonb, steps jsonb, is_active, preset_key)
workflow_runs(id, tenant_id, workflow_id, subject_type, subject_id, status, current_step, next_run_at, log jsonb)
campaigns(id, tenant_id, name, segment_id, channel, template_id, scheduled_at, status, stats jsonb)
campaign_recipients(id, tenant_id, campaign_id, client_id, status, sent_at, opened_at, clicked_at)
tasks(id, tenant_id, title, description, status[todo|doing|done], priority, due_at, assignee_user_id,
      client_id null, appointment_id null, lead_id null, created_by, completed_at)
chat_channels(id, tenant_id, name, is_private, kind[channel|dm])
chat_members(tenant_id, channel_id, user_id, last_read_at)
chat_messages(id, tenant_id, channel_id, user_id, body, parent_id null, attachments jsonb, edited_at)
in_app_notifications(id, tenant_id, user_id, type, title, body, link, read_at)
push_subscriptions(id, user_id, endpoint, keys jsonb)
webhooks_out(id, tenant_id, url, events text[], secret, is_active)
webhook_deliveries(id, tenant_id, webhook_id, event, payload jsonb, status, response_code, attempts)
integrations(id, tenant_id, provider[razorpay|google_calendar|google_business|meta_leads], config_enc jsonb, status)
import_jobs(id, tenant_id, type[clients|products|appointments], source[fresha|vagaro|booksy|mindbody|square|generic],
            file_url, mapping jsonb, status, totals jsonb, errors_url)
export_jobs(id, tenant_id, type, status, file_url)
```

### 5.10 WhatsApp
```
wa_accounts(id, tenant_id, waba_id, phone_number_id uq, display_number, access_token_enc, quality_rating, messaging_tier,
            status, connected_via[embedded_signup|manual|platform], coexistence bool /* number also used in WA Business app */)
wa_templates(id, tenant_id, wa_account_id, name, language, category[utility|marketing|authentication], components jsonb,
             meta_template_id, status[draft|pending|approved|rejected|paused], rejected_reason, event_key null)
wa_flows(id, tenant_id, wa_account_id, kind[booking|feedback|lead|signup], meta_flow_id, json jsonb, status)
wa_sessions(tenant_id, client_id, conversation_id, window_expires_at, bot_state jsonb, bot_paused_until, pk(tenant_id, conversation_id))
wa_message_costs(id, tenant_id, message_id, category[utility|marketing|authentication|service], billable bool, cost, currency, at)
   -- Meta bills per template message (since July 2025); utility templates inside an open 24h service window are free
```
Plus the existing `messages` (type `text|template|interactive|document|image|audio|flow_response|location`) and `opt_in_whatsapp` on clients.

### 5.11 Voice agent (ported from ai-agent-platform, `organizationId` → `tenant_id`)
```
agents(id, tenant_id, name, kind[receptionist|outbound], voice, language, persona, greeting, prompt_template_id,
       enabled_tools text[], transfer_number, after_hours_mode, vad_config jsonb, status)
prompt_templates / prompt_template_versions / prompt_blocks          -- from prompt-engine, tenant-scoped + platform defaults
phone_numbers(id, tenant_id, provider[twilio|exotel], e164 uq, provider_sid, agent_id, mode[ai_always|after_hours|overflow|forward_only],
              forward_to, status, monthly_cost)
external_phone_numbers, port_requests, port_documents, port_request_history   -- from the agent, unchanged
calls(id, tenant_id, agent_id, phone_number_id, direction[inbound|outbound], from_e164, to_e164, client_id null, appointment_id null,
      provider, provider_call_sid uq, status, end_reason, answered_by, started_at, answered_at, ended_at, duration_s, cost)
outbound_calls(id, tenant_id, call_id null, client_id, reason[REMINDER|FEEDBACK|NO_SHOW|REBOOK_DUE|WAITLIST_OFFER|REACTIVATION|LEAD_FOLLOW_UP|
               MISSED_CALL_CALLBACK|STAFF_ABSENCE_RESCHEDULE|PAYMENT_DUE|PACKAGE_EXPIRY|BIRTHDAY|CAMPAIGN|MANUAL],
               ref_type, ref_id, scheduled_at, attempts, max_attempts, status, outcome, workflow_run_id, campaign_id)
call_sessions, realtime_sessions                                       -- runtime state, latency metrics
call_recordings(id, tenant_id, call_id, url, duration_s, status)
call_transcripts / call_transcript_segments(tenant_id, call_id, speaker, text, start_ms, end_ms)
call_summaries(id, tenant_id, call_id, summary, sentiment, outcome[booked|rescheduled|cancelled|feedback|info|transfer|voicemail|no_outcome],
               action_items jsonb, rating null)
tool_executions(id, tenant_id, call_id null, conversation_id null, tool, input jsonb, output jsonb, status, latency_ms)
knowledge_bases, documents, website_sources, website_content, knowledge_chunks,
knowledge_embeddings(vector(1536)), faq_entries, rag_search_events       -- from the agent
customer_profiles / memory_facts(tenant_id, client_id, fact, type, source_call_id)   -- caller memory, linked to CRM clients
dnd_registry_cache(e164 pk, is_dnd, checked_at)                           -- India TRAI DND lookups
voice_usage(tenant_id, period, minutes_in, minutes_out, ai_cost, telephony_cost)
```

### 5.12 Database-level rules
- `btree_gist` exclusion constraint on `appointment_items` → no double booking, even with two concurrent requests.
- Trigger on `sales` paid → updates `clients.visits_count/total_spent/last_visit_at` and writes loyalty + commission rows.
- Trigger on `stock_movements` insert → upserts `stock_levels`. When stock crosses below the threshold → `pg_notify` → low-stock job.
- `set_updated_at` trigger on every table.
- Secrets (`*_enc`) are encrypted with AES-256-GCM in the app; the key lives in an env var / KMS.

---

## 6. API route map (`api.yourcrm.com/v1`)

Conventions: JSON, zod-validated. Cursor pagination `?cursor=&limit=`, `?q=` search, `?sort=`.
`Idempotency-Key` header on POST. Errors use `{ error: { code, message, fields } }`. An OpenAPI spec is served at `/docs`.

| Area | Routes |
|---|---|
| Auth | `POST /auth/register` `POST /auth/login` `POST /auth/refresh` `POST /auth/logout` `POST /auth/verify-email` `POST /auth/forgot` `POST /auth/reset` `GET /auth/google` `GET /auth/google/callback` `POST /auth/2fa/setup` `POST /auth/2fa/verify` `GET/DELETE /auth/sessions` |
| Me | `GET /me` `PATCH /me` `GET /me/tenants` `POST /me/switch-tenant` |
| Tenant | `POST /tenants` (create + seed preset) `GET/PATCH /tenant` `PATCH /tenant/modules` `POST /tenant/logo` `POST /tenant/domain` `POST /tenant/domain/verify` `GET /tenant/export` `DELETE /tenant` |
| Onboarding | `GET/PATCH /onboarding` |
| Team | `GET /members` `PATCH/DELETE /members/:id` `POST /invitations` `POST /invitations/:token/accept` `GET /roles/permissions` |
| Branches & hours | CRUD `/branches`, `PUT /branches/:id/hours`, CRUD `/closures`, `GET/PUT /booking-settings`, CRUD `/tax-rates` |
| Staff | CRUD `/staff`, `PUT /staff/:id/shifts`, CRUD `/staff/:id/time-off`, `PUT /staff/:id/services`, `POST /staff/:id/gcal/connect` |
| Services | CRUD `/service-categories`, CRUD `/services`, `PATCH /services/reorder`, CRUD `/resources` |
| Clients | CRUD `/clients`, `GET /clients/:id/timeline`, `POST /clients/merge`, `POST /clients/bulk`, notes/files/tags sub-routes, CRUD `/tags`, CRUD `/segments`, `POST /clients/import` → job, `GET /clients/export` |
| Leads | CRUD `/leads`, `PATCH /leads/:id/stage`, `POST /leads/:id/convert`, CRUD `/lead-stages` |
| Calendar | `GET /calendar?from&to&branch&staff[]` `GET /availability?service_ids&staff_id&date` |
| Appointments | CRUD `/appointments`, `POST /appointments/:id/{confirm,check-in,start,complete,cancel,no-show}`, `PATCH /appointments/:id/move`, `POST /appointments/:id/checkout` → sale, CRUD `/waitlist`, CRUD `/walk-ins`, CRUD `/classes` |
| POS | `POST /sales` `PATCH /sales/:id` `POST /sales/:id/items` `POST /sales/:id/payments` `POST /sales/:id/refund` `POST /sales/:id/void` `GET /sales` `GET /sales/:id/receipt.pdf` `POST /sales/:id/send` `POST /sales/sync` (offline batch) · `/register-sessions` open/close/cash · CRUD `/coupons` `/packages` `/gift-cards` `/membership-plans` |
| Inventory | CRUD `/products`, `GET /products/lookup?barcode=`, `POST /stock-movements`, `GET /products/:id/movements`, CRUD `/suppliers` `/purchase-orders` (+ `/receive`), `/stocktakes`, import/export |
| Messaging | CRUD `/channels` (+ `/:id/test`, `/:id/connect-webhook`), CRUD `/templates`, `GET /conversations` `GET/POST /conversations/:id/messages` `PATCH /conversations/:id`, `GET /notification-log` (+ `/:id/retry`) |
| Automations | CRUD `/workflows` (+ `/:id/toggle`, `/:id/runs`), CRUD `/campaigns` (+ `/:id/send`, `/:id/stats`) |
| Tasks / chat | CRUD `/tasks`, `/chat/channels`, `/chat/channels/:id/messages`, `/notifications` (+ read-all), `/push/subscribe` |
| Reports | `GET /reports/{dashboard,revenue,services,products,staff,clients,retention,no-shows,leads,campaigns,commissions,z-report}` (+ `?format=csv|xlsx`) |
| Activity | `GET /activity` |
| Billing | `GET /billing/plans` `GET /billing/subscription` `POST /billing/checkout` `POST /billing/change-plan` `POST /billing/cancel` `GET /billing/invoices` |
| Integrations | `GET /integrations`, `PUT /integrations/:provider`, CRUD `/webhooks-out`, CRUD `/api-keys` |
| **Public** (no auth, tenant by slug/host) | `GET /public/:slug` (profile, services, staff, hours) `GET /public/:slug/availability` `POST /public/:slug/otp` `POST /public/:slug/bookings` `GET/PATCH /public/bookings/:ref?token=` (manage) `POST /public/:slug/waitlist` `POST /public/:slug/reviews` `GET /public/:slug/ics/:ref` `GET /unsubscribe/:token` |
| **Webhooks in** | `/webhooks/razorpay` (platform), `/webhooks/razorpay/:tenantId` (salon payments), `/webhooks/whatsapp`, `/webhooks/telegram/:channelId`, `/webhooks/viber/:channelId`, `/webhooks/sms/:provider`, `/webhooks/email/inbound`, `/webhooks/meta-leads`, `/webhooks/gcal` |
| **Admin** | `/admin/tenants` (list, get, patch status/plan/trial/flags), `/admin/tenants/:id/impersonate`, `/admin/metrics`, CRUD `/admin/plans`, CRUD `/admin/announcements`, `/admin/audit` |
| WhatsApp | `POST /whatsapp/embedded-signup` `GET /whatsapp/account` CRUD `/whatsapp/templates` (+ `/:id/submit`, `/sync`) CRUD `/whatsapp/flows` (+ `/:id/publish`) `GET/PUT /whatsapp/bot-settings` `POST /sales/:id/send-whatsapp` `GET /whatsapp/costs` |
| AI agent | CRUD `/agents` (+ `/:id/test-call`, `/:id/preview-prompt`) · CRUD `/prompt-templates` · CRUD `/knowledge-bases` `/documents` `/website-sources` `/faqs` (+ `/kb/sync-from-crm`) |
| Calls | `GET /calls` `GET /calls/:id` (recording, transcript, summary, tools used) `GET /calls/export` · `POST /outbound-calls` (manual "AI, call this client for X") `PATCH /outbound-calls/:id/cancel` · `GET /voice/usage` |
| Numbers | `GET /phone-numbers/search` `POST /phone-numbers/purchase` `PATCH /phone-numbers/:id` (mode/agent/forwarding) `DELETE` · CRUD `/external-numbers` (+ verify) · CRUD `/port-requests` |
| Ops | `GET /health` `GET /ready` |
| **Voice service** (`voice.yourcrm.com`, provider-signed only) | `POST /twilio/incoming` `POST /twilio/status` `POST /twilio/recording` `POST /exotel/incoming` `POST /exotel/status` · WS `/ws/twilio-media` `/ws/exotel-media` · WS `/ws/browser-test` (test calls from the dashboard) |

**Realtime (Socket.IO):** rooms `tenant:{id}`, `user:{id}`, `chat:{channelId}`. Events: `appointment.*`, `sale.paid`,
`message.new`, `conversation.updated`, `chat.message`, `notification.new`, `stock.low`.

---

## 7. Permissions matrix (defaults; owners can override per member)

| Permission | Owner | Manager | Receptionist | Staff |
|---|:-:|:-:|:-:|:-:|
| Billing, delete tenant, domains | ✅ | – | – | – |
| Team & roles, modules, integrations | ✅ | ✅ | – | – |
| Services, staff, hours, settings | ✅ | ✅ | – | – |
| All appointments | ✅ | ✅ | ✅ | own only |
| Clients (view / edit / export) | ✅ | ✅ | ✅ / ✅ / – | view own clients |
| POS sell / refund / void | ✅ | ✅ | sell | – |
| Inventory | ✅ | ✅ | view | – |
| Reports (all / own commission) | ✅ | ✅ | – | own |
| Inbox, campaigns, workflows | ✅ | ✅ | inbox | – |
| AI agent config, phone numbers, WhatsApp setup | ✅ | ✅ | – | – |
| Calls: listen to recordings / trigger AI call | ✅ | ✅ | ✅ / ✅ | own clients / – |
| Tasks, team chat | ✅ | ✅ | ✅ | ✅ |

---

## 8. Availability engine (the hard part)

`GET /availability?service_ids=a,b&staff_id=any&date=2026-12-10&branch=x`
1. Load the branch timezone and booking settings (slot interval, min notice, max advance).
2. Build the **open window**: business hours − break − closures for that local date.
3. For each candidate staff member who offers *all* the requested services (respecting per-staff duration overrides): shift ∩ open window − staff break − time off − existing `appointment_items` (with buffers) − Google Calendar busy blocks (cached).
4. Total duration = Σ service durations + buffers. Walk the free intervals in `slot_interval` steps and keep each start where the whole chain fits, checking resources too (e.g. a room) when the service needs one.
5. For `staff=any`, union the slots and remember which staff can take each slot (assigned at booking time by least-busy).
6. Return slots in local time plus a UTC ISO string. Cache per `(tenant, branch, date)` in Redis for 30 s, cleared on any appointment change.
7. **Booking** re-checks inside a transaction; the exclusion constraint is the final guarantee → `409 SLOT_TAKEN`, and the UI refreshes slots.

DST and timezone handling is tested with fixtures. Group classes use `class_sessions.capacity` instead of the exclusion constraint.

---

## 9. Background jobs (worker)

| Job | Schedule / trigger |
|---|---|
| `reminders.scan` | Every 5 min: find appointments needing 24h/1h reminders, enqueue `notify` (idempotent via `notification_log` unique key) |
| `notify.send` | Per message: render template → channel adapter → log status; retries with exponential backoff, fall back to another channel |
| `workflow.tick` | Every minute: advance `workflow_runs` whose `next_run_at` ≤ now; event triggers enqueue directly |
| `birthday.daily` / `reactivation.daily` | 09:00 in each tenant's timezone |
| `campaign.send` | Scheduled; batches of 50, respecting channel rate limits and opt-outs |
| `stock.low` | On threshold crossing + a daily digest |
| `gcal.sync` | Push to Google on appointment change; Google watch channel webhook → pull busy blocks |
| `import.run` / `export.run` | On request; progress over Socket.IO; error report uploaded to R2 |
| `billing.dunning` | Daily: trial ending emails, past_due → read_only → suspended |
| `usage.rollup` | Hourly into `usage_counters` |
| `waitlist.offer` | When an appointment is cancelled |
| `no_show.auto` | Every 15 min: mark appointments still `confirmed` 2h past their end as `no_show` (optional per tenant) |
| `stats.rebuild` | Nightly: recompute client stats and refresh materialised report views |
| `cleanup` | Nightly: expired tokens, old logs, orphaned uploads |
| `backup` | Nightly `pg_dump` → R2 (30-day retention) + weekly restore test |
| `wa.ebill` | On `sale.paid`: render the receipt PDF → upload media to Meta → send the `receipt` template (retried; falls back to email) |
| `wa.reminder.escalate` | When a WhatsApp reminder gets no button reply within X hours → enqueue a `REMINDER` outbound call (if the tenant enabled it) |
| `wa.feedback` | `completed` + 2h → rating message; on reply → review + routing (Google link / manager task) |
| `wa.templates.sync` | Hourly: template approval status + quality rating/tier from Meta |
| `wa.bot.resume` | Every 15 min: un-pause bot threads idle for 24h |
| `voice.dial` | Picks due `outbound_calls`, respecting per-tenant concurrency, 9:00–21:00 local, DND/opt-out, retries (busy/no answer → +2h, max 3) |
| `voice.post_call` | Recording download → transcription → summary/sentiment/outcome → client timeline, review/task/appointment updates → WhatsApp follow-up |
| `voice.missed_call` | Missed call on the salon number → WhatsApp "sorry we missed you" + an AI callback after 5 min |
| `voice.staff_absence` | When time off is added over existing bookings → one `STAFF_ABSENCE_RESCHEDULE` call per affected client |
| `kb.sync` | On a service/price/hours change → re-embed the salon's KB documents |
| `voice.usage.rollup` | Hourly minutes + AI cost → `voice_usage` + plan limits |

---

## 10. Frontend: mapping your theme to the product

The theme is a Vite SPA with hash routing, one big `store.jsx` and `data/seed.js`. The conversion:
1. Replace hash routing with **React Router** (`/login`, `/register`, `/onboarding`, `/:page/:id?`) and keep `nav.js` as the source of truth (add `module` and `perm` keys so nav items hide automatically).
2. Swap `seed.js` exports for **TanStack Query hooks** (`useClients()`, `useAppointments(range)`…), one per seed export. Keep `store.jsx` only for UI prefs, toasts, modals and the command palette.
3. Delete `live.jsx` fake ticking and drive the same "live" UI from Socket.IO events.
4. Keep `tokens.css`, `ui.jsx`, `Charts.jsx`, the modals/drawers, the Boot intro, the dock and themes **as they are**. The tenant brand color maps to a new `data-accent`.

| Theme page | Becomes | Main changes |
|---|---|---|
| Dashboard | Salon home | Today's appointments, revenue + sparkline, KPIs, notifications, my tasks, week calendar, goals → real APIs |
| Calendar | **Appointment calendar** | Add **Day / staff-resource view**, a time grid, drag/resize (dnd-kit), slot-click create, status colors; keep week/month |
| Contacts (People) | **Clients** | Columns, filters, segments, bulk actions, import/export, profile drawer → full profile page |
| Contacts (Companies tab) | **Staff** directory | Staff cards, shifts editor, time off, services offered |
| Deals | **Leads pipeline** | Stages from `lead_stages`, convert to client/booking |
| Tasks | Tasks | Bind to API, link to client/appointment |
| Activity | Activity feed | `/activity` |
| Inbox | **Unified client inbox** | Channel badges, two-way send, assign, book-from-thread |
| Messages | Team chat | Socket.IO |
| Analytics | Reports | All reports in §2K + export |
| Workflows | **Automations + Campaigns** | Trigger/condition/action builder bound to `workflows` |
| Integrations | Integrations | Connect WhatsApp/Telegram/Viber/SMTP/SMS/Razorpay/Google |
| Settings | Settings | Panels: Profile, Appearance, Business, Branches, Hours, Booking policy, Services, Staff, Roles, Modules, Templates, Tax/Receipts, Billing, Data export |

**New pages to build in the theme's style:** Login · Register · Forgot/Reset · Verify email · Accept invite · Onboarding wizard ·
**POS terminal** · Sales history · Register/Z-report · **Inventory** (products, stock, suppliers, POs, stocktake) ·
Services catalogue · Packages / Gift cards / Memberships / Coupons · Walk-in queue · Waitlist · Reviews ·
Super-admin (Tenants, Tenant detail, Plans, Metrics, Announcements, Audit) · Billing/upgrade · 402 read-only state ·
**AI Agent** (persona, voice, language, tools, transfer, hours behaviour, browser test call) · **Calls** (list + detail with recording player,
transcript, summary, tools used) · **Phone numbers** (buy / forward / port) · **Knowledge base** (auto-synced, PDFs, website, FAQs) ·
**WhatsApp** (connect via Embedded Signup, templates + approval status, Flows, bot settings, costs).
A new rail item **"AI & Calls"** groups Agent, Calls and Numbers, and WhatsApp sits under Integrations + Inbox.
The client profile gets a **Calls tab** (recordings, summaries) and a **"Call with AI"** button (pick a reason → queue an outbound call).

**Public booking app:** Salon page → Services → Staff → Date/Slot → Details (+OTP) → Pay deposit → Confirmed (Add to calendar / manage link) · Manage booking · Review · Unsubscribe · Embeddable widget build (`widget.js`).

**Offline POS:** a Serwist service worker caches the app shell + catalogue; the cart and finished sales go into IndexedDB (`idb`) with
a client UUID; a background sync sends them to `POST /sales/sync`, and the server dedupes on `offline_client_id`.

---

## 11. Repository layout

```
salon-crm/
  apps/
    web/          ← your Dashboard 26 theme, converted (React Router, TanStack Query, PWA)
    booking/      ← public booking SPA + embeddable widget
    api/          ← NestJS (src/modules/<area>/{controller,service,dto}.ts, guards/{auth,tenant,rbac}, throttler)
    voice/        ← NestJS, ported from ai-agent-platform: realtime, media-stream, telephony, twilio, voice, openai,
                    outbound-call, campaign, prompt-engine, recording, transcription, call-summary, customer-memory,
                    knowledge-base, rag, embedding, faq, website-scraper, widget, usage, external-number, port-request
    worker/       ← BullMQ processors + schedulers
  packages/
    db/           ← Prisma schema, SQL migrations (RLS, exclusion constraints, triggers, pgvector), seed, db.tenant()
    domain/       ← business services shared by api, voice and worker (availability slot engine + tests, appointments, clients, sales, reviews)
    ai-tools/     ← tool registry + salon tools (used by the voice agent AND the WhatsApp bot)
    whatsapp/     ← Cloud API client, webhook parser, template/Flow builders, bot router
    shared/       ← zod schemas, types, permission constants, money/time utils (used by web + api)
    channels/     ← one `send/parseWebhook` interface; adapters for email, telegram, viber, sms. WhatsApp's adapter lives in `packages/whatsapp`
    payments/     ← razorpay (+ stripe) adapter
    templates/    ← message + email + receipt templates, i18n
  infra/
    docker-compose.yml  docker-compose.prod.yml  Caddyfile  backup.sh
  .github/workflows/ci.yml  deploy.yml
  e2e/            ← Playwright
```

### Environment variables
```
NODE_ENV, APP_URL, API_URL, BOOKING_URL, ROOT_DOMAIN
DATABASE_URL (app_user), DATABASE_OWNER_URL (migrations), DATABASE_ADMIN_URL (bypassrls)
REDIS_URL
JWT_ACCESS_SECRET, REFRESH_TOKEN_PEPPER, ENCRYPTION_KEY (32 bytes, base64)
GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY, S3_PUBLIC_URL
RESEND_API_KEY | SMTP_HOST/PORT/USER/PASS, MAIL_FROM
META_WA_PHONE_ID, META_WA_TOKEN, META_WA_VERIFY_TOKEN, META_APP_SECRET   (platform fallback)
TELEGRAM_WEBHOOK_SECRET, VIBER_DEFAULT_TOKEN, MSG91_KEY | TWILIO_SID/TOKEN
RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET
TURNSTILE_SECRET, SENTRY_DSN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY
META_APP_ID, META_CONFIG_ID (Embedded Signup), META_SYSTEM_USER_TOKEN, WA_FLOWS_PRIVATE_KEY (Flow encryption)
VOICE_PUBLIC_URL, OPENAI_API_KEY, OPENAI_REALTIME_MODEL, OPENAI_TRANSCRIPTION_MODEL, OPENAI_MODEL (summaries + WA bot), OPENAI_EMBEDDING_MODEL
TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_API_KEY, TWILIO_API_SECRET
EXOTEL_SID, EXOTEL_API_KEY, EXOTEL_API_TOKEN, EXOTEL_SUBDOMAIN
```

---

## 12. Build phases

Each phase ends with something working and tested. The estimates assume one experienced developer
working with AI help, at full speed. **Total ≈ 28–32 focused working days, so 2–3 calendar months in practice**
(provider approvals, Meta template reviews, real-device testing and bug fixing always add time).

**Dependencies:** messages that Phases 6–9 trigger (booking confirmations, receipts on WhatsApp) are emitted as **domain events** from day one.
Phases 10–11 add the channels that deliver them, so nothing earlier needs rework. The WhatsApp work in Phase 11 and the voice work in Phase 12 can start
as soon as Phase 6 (availability engine) is done, if two people are working.

**First paying salon (launch gate, Canada):** Phases 0–8 + 10 (incl. Twilio SMS) + 11 (WhatsApp, built for Canada first: review log #57) + 16 + 17. **India launch** adds Exotel numbers, MSG91 and the India-only pieces. Everything else ships after that as updates. Nothing is dropped; this only changes the order of shipping.

| # | Phase | Delivers (definition of done) | Est. |
|---|---|---|---|
| 0 | **Foundation** | pnpm + Turborepo monorepo; theme copied into `apps/web` and running; NestJS `apps/api` + `apps/voice` hello; Docker Compose (Postgres+pgvector, Redis, api, voice, worker, web, booking, Caddy); ESLint/Prettier/TS strict; CI (lint, typecheck, test) | 0.5 d |
| 1 | **Database** | Full Prisma schema (§5, incl. WhatsApp + voice tables) + raw SQL migrations for RLS, roles, exclusion constraints, triggers, pgvector; `db.tenant()`; seed with 2 demo tenants; tenant-isolation test harness | 2 d |
| 2 | **Auth & tenancy** | Register → create tenant (preset seeds services/hours/modules) → owner; login/refresh/logout; verify email; reset; Google OAuth; 2FA; sessions; invites; RBAC guard; tenant switch; audit log | 1.5 d |
| 3 | **Web foundation** | React Router, API client with refresh, TanStack Query, auth pages in theme style, protected routes, module/permission-aware nav, i18n scaffold, onboarding wizard, seed data removed, Socket.IO client | 1 d |
| 4 | **Setup modules** | Branches, hours + breaks, closures, booking settings, tax rates, services + categories, resources, staff + shifts + time off + staff_services, logo upload (R2), brand color → accent, Settings panels | 1.5 d |
| 5 | **Clients CRM** | Clients list/filters/segments/bulk, profile page (timeline, notes, files, photos, consent, tags), merge duplicates, import (Fresha/Vagaro/Booksy/Mindbody/Square/generic, xlsx/csv) via job, export | 1.5 d |
| 6 | **Appointments & calendar** | Availability engine + tests; calendar day/staff/week/month/list; drag/resize/reassign; multi-service; status flow; recurring; classes; waitlist; walk-in queue; realtime updates; Google Calendar 2-way + ICS | 2.5 d |
| 7 | **Public booking** | Booking SPA (full flow + OTP + Turnstile), French (fr-CA) on the booking site and dashboard, Canadian defaults for new salons (CAD, Canadian time zone, en-CA), deposits via Stripe (Razorpay adapter behind the same interface), manage/reschedule/cancel link, mini-site, reviews, embeddable widget + QR, `{slug}` subdomain + custom domain via Caddy on-demand TLS | 1.5 d |
| 8 | **POS & payments** | POS terminal (services/products/packages/gift cards), barcode scanner, discounts/coupons, sales tax (Canada GST/HST/PST/QST per province and branch; India GST), tips, split payments, receipts (thermal print/PDF/email/WhatsApp), refunds/void, sales history, register open/close + Z-report, commissions, loyalty, wallet, packages, memberships, gift cards, **offline PWA sync** | 2.5 d |
| 9 | **Inventory** | Products, stock levels per branch, movements ledger, suppliers, purchase orders + receive, transfers, stocktake, low-stock alerts, import/export | 1 d |
| 10 | **Messaging & automations** | Channel adapters (Email, **SMS via Twilio first**, Telegram, Viber; MSG91 for India) + webhooks; CASL consent (express/implied, recorded) and an unsubscribe in every marketing message; templates per event/channel/locale; all 12 notification events; reminders scanner; workflow builder + runner (actions: message, wait, tag, task, **AI call**, **WhatsApp**); campaigns; unified Inbox (two-way); notification log + retry; unsubscribe | 2 d |
| 11 | **WhatsApp automation & bot** | `packages/whatsapp`; Embedded Signup; template manager + Meta sync; e-bill PDF on every sale; reminders with Confirm/Reschedule/Cancel buttons; confirmation/reschedule/cancel messages; **booking Flow** (live slots); **AI chat booking** via `packages/ai-tools` (text + voice notes, Hindi/Hinglish); human handoff in Inbox; payment links; feedback → reviews/Google link; rebooking/birthday/package/waitlist nudges; owner + staff bot; broadcasts with opt-in + 24h-window rules; catalog orders; cost tracking | 2.5 d |
| 12 | **Voice agent port** | Copy agent modules into `apps/voice`; `organizationId` → `tenant_id` + RLS; drop its duplicate auth/billing/CRM; Docker it; move salon logic into `packages/domain`; rewrite tools in `packages/ai-tools` (find_client, list_services, check_availability, book/reschedule/cancel/confirm, waitlist, record_feedback, send_whatsapp, take_message, **transfer_call**, end_call); salon prompt templates (EN/HI); KB auto-sync from services/prices/hours; browser test call works end to end | 2.5 d |
| 13 | **Voice use cases + UI** | Inbound modes (always / after-hours / overflow / no-answer) on Twilio numbers first (Exotel for India later); returning-client memory; post-call pipeline → timeline + WhatsApp; all outbound reasons wired as workflow actions (reminder escalation, feedback/NPS, no-show, rebook-due, waitlist offer, reactivation, lead follow-up, missed-call callback, staff-absence reschedule, payment/package/birthday); campaign dialer with per-tenant concurrency, 9–21 window, DND/opt-out, voicemail → WhatsApp; theme pages: AI Agent, Calls, Phone numbers, Knowledge base, client Calls tab + "Call with AI" | 2 d |
| 14 | **Leads, tasks, chat, activity** | Leads pipeline + Meta leads webhook; tasks; team chat; activity feed; in-app notifications + web push; ⌘K command palette on real search | 1 d |
| 15 | **Dashboard & analytics** | Home widgets on real data; all reports (§2K) **plus call analytics (volume, answer rate, AI-booked revenue, outcomes, sentiment) and WhatsApp analytics (delivery/read, bot bookings, cost)** via SQL views/materialised views; CSV/XLSX export | 1 d |
| 16 | **SaaS billing & super-admin** | Plans (seeded CAD placeholders from §0, prices and limits edited by the platform owner), trial, Stripe subscription checkout + webhooks (Razorpay adapter for India), yearly = 2 months free, change/cancel, invoices PDF, limits + usage counters (**incl. AI call minutes, SMS, WhatsApp conversations, phone number rental as add-ons**), dunning/read-only/suspend, super-admin panel (tenants, impersonate, plans, metrics, voice/WA usage, announcements, flags) | 1.5 d |
| 17 | **Hardening & launch** | Security pass (rate limits, CSP, secret encryption, webhook signatures, OWASP checks), full tenant-isolation suite (API **and** voice tools **and** WA bot), Playwright E2E of §13, load test availability + booking, **50-call live voice soak + VAD tuning for Canadian English/French (Indian English/Hindi for the India launch)**, backups + restore drill, Sentry/Grafana/Uptime, production deploy on VPS, data export/delete | 2 d |

**Tonight, realistically:** all of Phase 0 (monorepo + Docker + theme running + NestJS api/voice skeletons + CI) and the core of Phase 1
(platform + tenant + staff/services/clients/appointments tables with RLS and the tenant-isolation test). Phases 0–3 add up to ~5 days in the table above,
so the earlier "Phase 0–3 in one night" was wrong.

---

## 13. Final acceptance scenarios

The system is complete when all of these pass in production:

1. Salon A signs up, finishes onboarding with the "Salon" preset, invites a receptionist and a stylist (who accept by email).
2. Salon B signs up. **No API call made as Salon B can read or change any row of Salon A** (automated suite, every endpoint).
3. A client books on `yourcrm.com/b/salon-a` with name + phone, pays a 20 % deposit, and gets WhatsApp + email confirmation; the appointment appears live on the receptionist's open calendar.
4. Two clients try to book the same slot at the same moment → one succeeds, the other gets "slot taken" and new slots.
5. The 24h and 1h reminders go out exactly once; the client reschedules through the manage link; staff Google Calendar updates.
6. The receptionist checks in, the stylist completes, then checkout in POS: 2 services + 1 product scanned by barcode, 10 % coupon, sales tax (HST for an Ontario salon; GST for an India salon), tip, split cash + card (UPI in India) → receipt printed and sent by SMS/email (and by WhatsApp when the client opted in); stock decremented, client stats + loyalty + commission updated.
7. The internet goes down at the POS → 3 sales are made offline → they sync with no duplicates when it comes back.
8. A product falls below its threshold → the owner gets a Telegram alert; a PO is created and received; stock is correct.
9. The birthday workflow and 60-day reactivation workflow fire; a campaign goes to a segment, skipping opted-out clients; a client replies on WhatsApp and it lands in the Inbox; staff reply from the Inbox.
10. Import 5,000 clients from a Fresha CSV → duplicates are flagged → merge works; export to Excel.
11. Reports match the raw sales totals; the Z-report balances the cash drawer.
12. The trial ends → the owner pays through Stripe (Razorpay for an India salon) → plan limits update; a failed renewal → past_due → read-only after the grace period → restored after payment.
13. Super-admin finds Salon A, impersonates (audit logged), extends its trial and toggles a feature flag.
14. Works in 5 languages, light/dark themes, installable PWA, on mobile (bottom dock).
15. Nightly backup is restored to a scratch DB successfully.
16. **WhatsApp booking:** a new client messages "Hi" → books haircut + beard with a staff member through the Flow → gets the confirmation; another client types
    "kal 5 baje Rahul ke saath haircut" → the AI bot offers real free slots and books; "talk to human" → the thread appears assigned in the Inbox and the bot stops.
17. **E-bill:** every paid sale sends the PDF bill on WhatsApp within 30 s; when WhatsApp fails, it falls back to email.
18. **Reminder chain:** a WhatsApp reminder with buttons → client taps *Reschedule* → picks a new slot; an unanswered reminder → the AI calls 2h later and confirms live.
19. **AI receptionist:** an after-hours call to the salon's Twilio number (Exotel in India) → the agent recognises a returning client, quotes prices from the KB, books into a real
    staff slot (the calendar updates live), sends a WhatsApp confirmation; the recording + transcript + summary appear on the client profile. "I want to talk to the owner" → warm transfer.
20. **Feedback call:** the day after a visit the agent calls, takes a 2/5 rating with a complaint → review saved, manager task created, owner alerted on WhatsApp.
21. **Staff absence:** a stylist's sick day is added → the agent calls all 6 affected clients and moves each to another staff member or time; results are logged.
22. Voice tools and the WhatsApp bot for Salon B can never read or book into Salon A (isolation suite covers `packages/ai-tools`).
23. AI minutes and WhatsApp conversation costs show up in the salon's usage and in the super-admin view, and plan limits stop calls when exceeded.
24. A mother and her son share one phone number → two client profiles; the WhatsApp bot and the voice agent ask which person the booking is for.
25. A GST-registered salon's WhatsApp e-bill is a valid tax invoice (GSTIN, SAC/HSN, CGST/SGST split, gap-free number per device series), including sales made offline.
26. Every AI call starts with the AI/recording disclosure; recordings older than the salon's retention setting are deleted automatically.

---

## 14. What I need from you to start Phase 0

1. Confirm or change the defaults in §0 (market, payment provider, domains, languages).
2. Your product name + domain (placeholder `yourcrm.com` for now).
3. Confirm the code goes in `/Users/abhishek/Downloads/Saloon` and that I may copy the theme into `apps/web`.
   **Check your theme's license allows a paid SaaS.** Many marketplace licenses (e.g. Envato "Regular") forbid end products that users are charged for; you may need an "Extended" or SaaS license.
4. **Local dev needs only Docker.** You'll need these accounts later, at the phase where each is used (put the keys in `.env` yourself, never in chat):
   Resend (P2), Google OAuth (P2), Cloudflare R2 (P4), Google Calendar API (P6), Stripe test keys (P7, P8, P16; Razorpay test keys for the India adapter),
   Telegram BotFather, Viber partner account, Twilio (P10, SMS; MSG91 for India), Meta WhatsApp Cloud API (P11; start business verification **now**, it takes days),
   OpenAI API key (P11–13), Twilio numbers (P12–13, first), Exotel account with **KYC done + an Indian virtual number** (India launch),
   a VPS + domain on Cloudflare (P17), Sentry (P17).
5. **Start these today, because they take days to weeks:**
   - **Meta Business Verification** of your company, then apply as a **WhatsApp Tech Provider** (needed for Embedded Signup, so each salon can connect its own number). Until it's approved, use one platform WhatsApp number for testing.
   - Pre-write the utility templates (`receipt_v1`, `booking_confirmed_v1`, `reminder_24h_v1`, `reminder_2h_v1`, `rescheduled_v1`, `cancelled_v1`, `feedback_v1`), because each needs Meta approval.
   - **Exotel KYC** (business documents) and, for promotional calls/SMS in India, **DLT/TRAI registration**. Reminder and feedback calls to existing clients count as transactional.
6. `ai-agent-platform` is public on GitHub. We **copy** its modules into this repo, and the original stays untouched (it can keep living as its own product). If anything newer exists only on your machine or a branch, push it first.

---

## 15. Reusing existing code (and licensing)

### From your ai-agent-platform
Reuse is allowed and planned: the voice modules are copied into `apps/voice` as described in §2B, with their tests.
The repo sits under the **YoursoftDigitalCanada** GitHub organisation and has **no LICENSE file**. If that organisation is your own company, nothing more is needed.
If it belongs to a company you worked for, confirm that you own the rights to the code before copying it into a product you sell.

### From Pronto (MIT license)
**Copying is legal.** MIT allows copying, changing and selling. The single condition: the MIT copyright + permission notice must stay
with the copied code. Removing it is what would make the copy a license violation. In practice the notice is invisible to salons:
- One file, `THIRD_PARTY_NOTICES.md`, in the repo root holding Pronto's MIT notice ("Copyright (c) 2026 Pronto Contributors" + license text).
- **No mention** in the UI, marketing site, booking page, emails or product name. Our product is a different name and a different design (your theme), and MIT doesn't require crediting it there.
- Don't use the name "Pronto" or its logo anywhere in the product.

Pronto's stack is Next.js + Supabase while ours is NestJS + React SPA, so **its pages and components don't fit**. What is worth copying (into the matching module):

| Pronto file(s) | Copy into | Why |
|---|---|---|
| `components/clients/import-csv-modal.tsx`, `app/api/clients/import/route.ts` (Fresha/Vagaro/Booksy/Mindbody/Square column maps) | `packages/domain/import` | Saves reverse-engineering each export format |
| `components/inventory/import-inventory-modal.tsx`, `app/api/inventory/import`, `export*` | `packages/domain/inventory-io` | Column auto-detect for xlsx/csv |
| `supabase/migrations/017, 019, 031, 032, 034` (overlap checks, atomic slot allocation) | Reference for §8 + `packages/db` SQL | Edge cases they already hit |
| `lib/booking-availability.ts` | Reference for `packages/domain/availability` | Their break-time and "no staff available" handling |
| `lib/telegram.ts`, `lib/viber.ts`, `app/api/telegram|viber/*` | `packages/channels` | Bot linking (`/link {phone}`), webhook secret handling |
| `lib/gcal.ts` | `packages/domain/calendar-links` | "Add to Google Calendar" URL builder |
| `hooks/useBarcodeScanner.ts`, `lib/offline-db.ts`, `app/sw.ts` | `apps/web` POS | Keyboard-wedge scanner + offline queue |
| `messages/{en,es,pt,it}.json` | `apps/web` i18n | Starting translations (keys renamed to ours) |
| `supabase/email-templates/*` | `packages/templates` | Auth email layouts |
| `lib/rate-limit.ts`, `lib/owner-chat-link.ts` | `apps/api` | Small, proven utilities |

Every copied file keeps a one-line header comment `// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md`. Only developers ever see it.

---

## 16. Review log (changes made after reviewing this plan)

| # | Problem found | Fix |
|---|---|---|
| 1 | "Phases 0–3 in one night" contradicted the table (~5 days) | Realistic tonight goal + 2–3 month calendar estimate + launch gate (§12) |
| 2 | Exclusion constraint referenced a non-existent `capacity_mode` column, ignored buffers, soft deletes and rooms | `blocked_range` incl. buffers, `blocks_staff`, `deleted_at` predicate, second constraint for resources (§5.6) |
| 3 | Unique phone per client breaks families sharing one number (very common) | Phone not unique; households; bot/voice ask who the booking is for (§5.4) |
| 4 | Webhooks and public pages can't find their tenant under RLS | `SECURITY DEFINER` tenant lookup functions (§4) |
| 5 | Porting the agent meant rewriting ~3,200 `organizationId` references | `@map("tenant_id")` + swapped Prisma provider; no rename (§4) |
| 6 | Offline POS can't hand out gap-free GST invoice numbers | Per-device invoice series per financial year (§5.2, §5.7) |
| 7 | No GST invoice fields | GSTIN, state/place of supply, SAC/HSN, CGST/SGST/IGST (§5) |
| 8 | Reminder dedupe key used `appointment_id`, which is null for birthday/reactivation | `dedupe_key` (§5.9) |
| 9 | WhatsApp costs modelled per conversation; Meta now bills per message | `wa_message_costs` (§5.10) |
| 10 | Salons already use the WhatsApp Business app on their number | Coexistence onboarding (§2N) |
| 11 | Caddy on-demand TLS without an `ask` check can be abused | `ask` endpoint for verified domains only (§4) |
| 12 | Missing AI/recording disclosure, retention, SMS-pumping protection | Added to §2M + acceptance #26 |
| 13 | §14 account list had old phase numbers | Corrected |
| 14 | `packages/availability` duplicated `packages/domain`; WhatsApp adapter in two places | Merged (§11) |
| 15 | Theme is plain JSX but the plan said "TS strict" everywhere | `allowJs`, convert gradually (§1) |
| 16 | Purchased theme license may forbid a paid SaaS | Check before launch (§14) |
| 17 | Earlier docs said the agent might need a different Nest adapter | Verified: it already uses NestJS + Fastify adapter + raw `ws`, same as ours (§1) |
| 18 | Build decision (Phase 0) | jest, not vitest, for the NestJS packages so the agent's ~150 spec files port unchanged |
| 19 | pgvector not installable for local Postgres 16 (Homebrew ships it for 18/19 only) | `knowledge_embeddings` moves to Phase 12; CI image has pgvector. **Resolved 2026-12-07:** pgvector 0.8.7 built from the official source into the local Postgres 16 (at the owner's request). `knowledge_embeddings` stays in Phase 12, where the agent's knowledge base is ported and is its only user, with tests on real Postgres |
| 20 | Phase 1: Prisma `Restrict` FKs fire mid-cascade, so deleting a salon could fail | All FKs are `NO ACTION` (still blocks deletes, checked at statement end); meta-test forbids RESTRICT |
| 21 | Phase 1: the pg driver adapter sends timestamps without an offset; non-UTC servers shift every time | `createPrisma()` pins `TimeZone=UTC`; DST test guards it. Ported agent code must use `createPrisma()` |
| 22 | Phase 1: platform tables (memberships, audit_logs, invitations, api_keys, subscriptions…) were readable across salons | All tenant_id tables get RLS; memberships also visible to their own user, audit rows with no salon visible to their own user |
| 23 | Phase 1: group services (capacity > 1) were blocked by the staff exclusion constraint | Trigger counts group bookings against capacity under a per-staff lock (same rule as the reference app) |
| 24 | Phase 1: client stats incremented on payment never went down on refund | Recomputed from paid sales on every status/client/total change (reference app's approach) |
| 25 | Owner's decision (2026-12-07, during Phase 7): "First in canada then india" | Canada first, India second; nothing finished is thrown away. Stripe is the primary payments provider (deposits P7, POS P8, billing P16) with Razorpay as the second adapter; Canadian GST/HST/PST/QST alongside Indian GST (P8); French (fr-CA) added (P7); Twilio SMS is the main client channel, CASL consent + unsubscribe (P10); Twilio numbers first, Exotel later (P13); new salons default to CAD, a Canadian time zone, en-CA; plan prices are set by the platform owner in super-admin, seeded as editable CAD placeholders (§0). Canada launch gate no longer needs Phase 11 (WhatsApp), which moves to the India launch gate |
| 26 | Owner's instruction (2026-12-07): "Make everything at last we will add all secrets on env file and full test again" | No phase waits for an account or key. Every provider (Resend, Google, R2, Turnstile, Stripe, Razorpay, Twilio, MSG91, Meta WhatsApp, Telegram, Viber, OpenAI, Exotel, Sentry, …) is built against a local fake or capture mode and switches to the real service by `.env` alone, no code change. `.env.example` lists every variable, what it is for and where to get it. `GO_LIVE.md` lists each account, key, redirect/webhook URL and DNS record. A separate live suite (`pnpm test:live`) stays skipped until the real keys are present; the last step is: secrets in `.env`, then the full unit, integration, E2E suites plus `test:live` |
| 27 | Owner's instruction (2026-12-07): "first alreat finish phase 17-18" (the plan has phases 0–17) | Every phase through 17 is finished before the secrets go in. Phase 17 parts that need real infrastructure (VPS deploy, 50-call live voice soak + VAD tuning, backup/restore drill on the real server, Sentry/Grafana/uptime) are built and tested locally (deploy scripts, compose files, Caddy config, backup/restore scripts against local Postgres, a soak harness against fake telephony); the live runs are the last steps of `GO_LIVE.md`. Phase 17 is approved when everything except those live runs is done and green |
| 28 | Owner's instruction (2026-12-07): "You handle everything … at last I will add every secret at last then I add everything at server" | Remaining decisions are made by us, not waited on: the sensible choice is recorded in this log and work goes on. The Canada launch comes after every phase (0–17) is done and the secrets are in; the early launch gate (0–8 + 10 + 16 + 17) is only a shipping-order reference, not a reason to skip anything. Everything runs locally until the end; then the owner adds every secret to `.env`, the full suites plus `test:live` run, and the owner puts it on the server, following `GO_LIVE.md` step by step (Phase 17 completes its server section) |
| 29 | Phase 8: client wallet design (neither reference repo has one) | A top-up is an untaxed "Wallet top-up" sale line (so the drawer, Z-report, receipts and refunds stay right); discounts, coupons, loyalty and commissions never apply to it and client stats leave it out; `wallet` pays like any method; refunding a top-up whose credit is spent is refused; a database check keeps every balance at 0 or above |
| 30 | Phase 8: packages of sessions (neither reference repo has them) | A package is sold on a sale line taxed like a service (no stylist, discount or coupon; a cart discount does apply); once the sale is paid each one bought becomes the client's, with a snapshot of its services and counts, so later edits to the package don't change packages already sold. A session used is a service line with `clientPackageId` that costs 0 (a percent commission earns nothing on it; a fixed one still pays); sessions left are counted from lines on sales that aren't void, so voiding a session sale gives it back. Refunding or voiding a package sale is refused once any of its sessions were used. Expiry: the validity days run from the day it's paid; no days, no end |
| 31 | Phase 8: memberships (neither reference repo has client memberships; theirs are team memberships) | A plan is a price a month or a year and a percent off services and/or off products (kept in `benefits`). The till sells one period, taxed as a service, to a chosen client; once the sale is paid the client is a member from then, or, holding the same plan already, from the end of what they have (a month on is the same day next month, the 31st falling back to the month's last day). While a period runs, the till takes the plan's percent off each service or product line that has no discount of its own (a line's own discount replaces it; a cart discount or coupon still applies on top); two plans don't add up, the best percent counts. A membership bought in a sale doesn't discount that same sale. Refunding or voiding the membership line ends its period. Renewal is selling the plan again: nothing is charged automatically (saved cards and Stripe subscriptions aren't part of Phase 8; renewal reminders come with the messaging and voice phases) |
| 32 | Phase 8: gift cards (neither reference repo has them) | Sold only at the till, as a line with its face value (1 to 2000), with or without a client: no tax at sale (tax is charged on what the card later pays for, as with Canadian and Indian gift vouchers), no discount or coupon, no loyalty points or client spend until it's spent. Once the sale is paid the card gets a 12-character code from letters and digits that can't be misread (no 0/O, 1/I), shown on the line, the receipt and "Sale complete". It pays by its code like any other way of paying (`gift_card`, the code in the payment's reference); its balance is recounted from its payments and what was given back on them, so a refund or void puts the money back. The card itself is refunded only while unused. **Cards don't expire**: Ontario and most provinces forbid expiry dates on gift cards, so the simplest rule that is legal everywhere we launch is no expiry. No hand-made cards or balance adjustments (each card is paid for and in the drawer) |
| 33 | Phase 8: offline till (§2G "Offline POS", §9 `POST /sales/sync`; Pronto's `lib/offline-db.ts` adapted) | While online the till saves a **price book** (`GET /sales/price-book`: the default branch, active services with stylists' own prices, retail products, stylists, and each item's tax parts, India as intra-state CGST + SGST) in IndexedDB on the device. Offline it sells **walk-in services and products only**, with line and cart discounts and a tip, paid **in full** by cash, card, UPI (India) or bank: no client, coupon, package, membership, gift card, points or wallet, since those need the server to check them. The money is worked out on the device by `@salon/domain`'s `saleTotals`, the code the server uses. Each sale is queued with the till's own UUID and the time it was rung up; `POST /sales/sync` (pos.sell, at most 50 a call) makes each once (`sales.offline_client_id` is unique; a resend or a race returns the first as `duplicate`), dates it when it was rung up (a clock ahead is clamped to now; older than 30 days is refused), charges the price the till showed (a menu price changed meanwhile is recorded as a price change in the audit log) and gives it the **next salon invoice number when it syncs**: one gap-free series, no per-device series yet (India's per-device series under #25 comes with the India launch). A sale the server refuses (an item deleted meanwhile, a payment it rejects) stays on the till with the reason, to try again or discard. Syncing runs on its own when the connection comes back and when the till opens. The **service worker** is hand-written (`public/sw.js`, no Serwist: Vite, not Next.js, and no new dependency): the page is network-first with the saved shell as fallback, hashed `/assets/*` cache-first, the API never cached. The session stays only in memory (not written to the device), so the till must be open before the connection drops; reloading while offline shows sign-in, and the queue waits on the device until the till next opens online |
| 34 | Phase 9: inventory rules (Pronto's `inventory_items` / `inventory_movements` and its detail view, adapted to §5.8's ledger) | Management routes live under `/inventory/*` (`/inventory/products`, `/inventory/categories`, `/inventory/movements`, `/inventory/products/:id/movements`), because `GET /products` is the till's lookup (`pos.sell`) since Phase 8; the front desk sees stock (`inventory.view`), owners and managers change it (`inventory.manage`). Units are Pronto's list (pcs, g, kg, ml, l, bottle, box, pack) or any typed one; quantities have up to 4 decimals (ml, g). Low stock is **at or below** the threshold (Pronto), 0 meaning never; none left (0 or below) is "out". By hand: **receive** (with its cost, ledger reason `purchase`), **use** in the salon (`internal_use`), **adjust** (the count becomes the stock, as Pronto's adjustment) and **transfer** to another branch (a `transfer_out` and `transfer_in` pair with one reference); taking out by hand never takes more than the branch holds (Pronto floors at 0; we refuse instead so the ledger stays true). **Sales never wait for stock**: once paid their products leave the sale's branch, so the shelf can go below 0 when the count was off, until a count puts it right; a refund marked "back on the shelf" returns those, a void returns all (acceptance #6). Stock is counted only while the salon's Inventory module is on. A product's opening stock is an adjustment noted "Opening stock". Deleting a product hides it (lists, the till) and frees its SKU and barcode; its ledger and past sales keep it |
| 35 | Phase 9: suppliers and purchase orders (Pronto has neither) | Under `/inventory` like the rest: `/inventory/suppliers` (CRUD) and `/inventory/purchase-orders` (CRUD, `POST :id/order`, `POST :id/receive`, `POST :id/cancel`). A supplier's name is the salon's own once (any case); its tax number is free text (Canada GST/HST number or India GSTIN, kept in `suppliers.gstin`); deleting one leaves its products without it and its orders keep its name, but not while an order to it is still coming in. An order goes to one supplier for one branch (the default one when none is named), numbered `PO-000001` on (gap-free per salon, its own counter). **Draft**: changed freely (new lines replace the old) or deleted. **Ordered** once sent: then only received or cancelled, so the salon's copy stays what the supplier got. **Receive** line by line, any part of what is still to come (never more: "Only 4 pcs left to receive"); each receipt is a `purchase` movement at the line's cost referring to the order (the ledger shows its number); "partial" until every line is in, then "received". **Cancel** keeps what came in. A product's cost price is not changed by a delivery (the line's cost is in the ledger). Ordering and receiving need `inventory.manage`; the front desk reads |
| 36 | Phase 9: stocktake (Pronto has none) | `/inventory/stocktakes` (list, get, `POST` start, `PATCH` counts, `POST :id/complete`, `POST :id/cancel`). Starting a count at a branch (the default one when none is named) writes down what the books say for every **active** product, or one category's; products added later aren't on it. Counts are entered as the shelf is gone through, over as long as it takes, changed or taken back (null) while it's open. **Completing** moves each counted product by the count minus what the books said **at the start** (a `stocktake` movement, noted "Counted 8, the books said 10"), so stock sold or used while counting still comes off; products not counted are left alone (never zeroed). Nothing counted: nothing to complete. Cancelling changes nothing. One open count per branch at a time (a database rule). The difference is also shown at cost. Starting, counting, completing and cancelling need `inventory.manage`; the front desk reads |
| 37 | Phase 9: low-stock alerts | As §5.8 says: the stock ledger trigger writes a `low_stock_alerts` row when a movement takes an **active** product at a branch from **above** its low-stock level to **at or below** it (Pronto's "at or below"; a level of 0 means never), and `pg_notify('low_stock', tenant)` on commit. Whatever moved the stock (by hand, a count, a delivery, a sale) alerts the same way. Falling further doesn't alert again until it has been above. Raising a level by hand doesn't alert (no movement). The API listens and queues a job per salon (BullMQ, `inventory-low-stock`), which under a per-salon lock sends every alert not yet sent: a **bell** notification (`in_app_notifications`, new `GET /notifications` and `POST /notifications/read`, each person their own) and **one email per batch** to each active owner and manager, with an "Order more" link. **Telegram and WhatsApp are MOCKED** until their channels come (Phase 10 Telegram, Phase 11 WhatsApp; acceptance #8 asks for Telegram). Bell and email text is English until per-locale templates come in Phase 10. Alerts written while the API was down go out with that salon's next alert |
| 38 | Phase 9: inventory import/export | From Pronto's import modal and routes (`packages/domain/src/inventory-io.ts`, MIT header): columns found by Pronto's header keywords (an exact header first, then one containing the word), decimal comma read as Pronto does, unit defaults to pcs, low-stock level to 5, rows without a name dropped, products already there or twice in the file skipped by barcode, SKU, or name when a row has neither. Ours: the file is read on the server (the client import's reader, .xlsx or CSV, up to 5,000 products and 10 MB) with a preview that saves nothing; each column is used for one field, and the more specific field is looked for first ("Barcode (EAN)" isn't a SKU, "Low stock alert" isn't the stock); a product matching on either its barcode or its SKU is skipped, as both are unique here (Pronto looked at the SKU only when a row had no barcode); a row with a bad value is reported by row number instead of imported as 0; brand and low-stock columns; categories found by name (case ignored) or made; what's in Stock is opening stock (an adjustment) at the branch picked; a product with no sell price is taken as used in the salon, not sold; all new products of a file are added in one transaction or none. Export: Pronto's columns plus Brand, .xlsx (or CSV, with formula-looking cells quoted), stock at one branch, readable back by the import. Both need `inventory.manage` and are audited |
| 39 | Phase 10: channel adapters (`packages/channels`) | One small module per provider, called with an injected `fetch` so tests never reach the network. **Twilio SMS** is ported from the AI agent platform (its `sendSms`, error reading and `X-Twilio-Signature` check, and its status mapping: accepted / queued / sending / sent count as sent, delivered, read, and failed / undelivered / canceled as failed); a Messaging Service SID (`MG…`) is sent as `MessagingServiceSid`. **Telegram** and **Viber** come from Pronto (`lib/telegram.ts`, `lib/viber.ts`, MIT): HTML messages without link previews, a per-salon webhook secret by HMAC of a server key (Telegram), the raw-body HMAC signature (Viber), and the salon's name as the Viber sender (at most 28 characters) where Pronto sent its own. Ours: a failed send throws a `ChannelError` that says whether trying again can help: no answer, a 5xx or 429, Telegram's 429 and Viber's status 12 ("Too many requests", Viber's docs) can; a wrong number, a blocked bot or bad credentials can't, so the notification log retries only the first. **MSG91** (India) waits until its API is read from its own documentation: neither Pronto nor the agent repo has it |
| 40 | Phase 10: a salon's own channel accounts (Settings → Channels) | `GET /channels`, `PUT /channels/:channel` (telegram, viber, sms), `DELETE /channels/:channel`, `POST /channels/sms/test`; `settings.manage` (owners and managers). Connecting checks the token with the provider (Telegram `getMe`, Viber `get_account_info`; Twilio has no check call in the agent repo, so the **test text** is the check), keeps the keys encrypted with `ENCRYPTION_KEY` (never returned, never in the audit log, which names the bot or number), and points the bot's webhook at `/api/v1/hooks/telegram|viber/:tenantId`. Viber calls the webhook while it is being set, so the account is saved first and taken back if the webhook can't be set. One account per channel per salon (a database rule); replacing or disconnecting soft-deletes the old one. The Telegram webhook secret is Pronto's: an HMAC of the salon id with a server key (ours is derived from `ENCRYPTION_KEY` for this purpose only, so there is no new secret to set); Viber's calls are checked by the body signature with the bot's token; any other call is refused (401). What arrives is acknowledged and dropped until the Inbox stores it. `CHANNELS_MODE=fake` (default outside production, refused in production) answers as the three providers do with no network and keeps every call (`GET /dev/channels`); in it a bot token whose secret starts with `rejected`, or a Twilio auth token of all zeros, is refused. Email stays the platform's sender; WhatsApp is set up in Phase 11 |
| 41 | Phase 10: the notification log and retries | Every message to a client or the team is written to `notification_log` first, once per salon and dedupe key (e.g. `reminder_24h:{appointment}:sms`; a second one is dropped, so nothing is sent twice), then sent from a queue: email by the platform's sender; texts by the salon's Twilio account, or the platform's SMS sender when it has none; Telegram and Viber by the salon's bots (not connected: fails at once); WhatsApp fails as not set up until Phase 11. A send under a row lock (`FOR UPDATE SKIP LOCKED`) so two workers never send one twice. A failure that can get better (no answer, 5xx, 429) is tried again after 30 s, 2 min and 10 min (4 tries), then fails; any other (bad keys, blocked bot, wrong number) fails at once with the provider's reason. Messages still waiting are queued again on start-up (`app_notifications_waiting`, SECURITY DEFINER, like the other cross-salon scanners). Automations → **Message log** (`GET /messaging/log`, `POST /messaging/log/:id/retry`; `workflows.manage`, module `notifications`): newest first, 50 a page, by status, channel and recipient or text, with counts; a failed one can be sent again by hand (audited; one try now, then the automatic ones). The Settings → Channels test text goes through the log too (sent once, no automatic retries), so a refused one can be sent again from there once the keys are fixed. Migration `20261207003200_notification_log`: subject, body, link, sent_at, next_attempt_at; attempts ≥ 0; a sent message has its time |
| 42 | Phase 10: message templates per event, channel and language | The twelve events of §2I: booking confirmed, moved, cancelled, the 24 h and 1 h reminders, thank-you, review request (split from thank-you so each can be switched on its own), we-miss-you, birthday, receipt, and two to the team (new booking, low stock). Each has a default subject and text in all six app languages, plain text so one text serves email, texts and the bots; the English of the confirmation, reminders, thank-you, re-activation and birthday is Pronto's (`lib/email.ts`, `lib/telegram.ts`, MIT), the rest and the translations are ours. Words are `{{first_name}}`, `{{salon}}`, `{{service}}`, `{{staff}}`, `{{date}}`, `{{time}}`… and each event has its own list; saving a text with a word not on it, or broken braces, is refused under the field, and an email needs a subject. A word with no value is left out with the space before it, so nothing reads "with ."; the text's own spacing (French "chez Studio :") stays. A salon writes its own for one event, channel (email, text, Telegram, Viber; WhatsApp uses Meta-approved templates in Phase 11) and language: one at a time (a database rule), audited with before and after, and **Use the default** soft-deletes it. The language a message goes in: the client's, else the salon's, else English. Automations → **Templates** (`GET/PUT/DELETE /messaging/templates[/:event]`, `POST /messaging/templates/:event/preview`; `workflows.manage`, module `notifications`): grouped To clients / To your team, a word list to click in, and a live preview with this salon's name, tomorrow at 10:00 in its time zone and an amount in its currency. Migration `20261207003300_message_templates` |
| 43 | Phase 10: booking messages and the reminders scanner | A booking made at the desk, moved to a new time, or cancelled tells the client, and so do reminders 23–25 h and 45–75 min before (Pronto's windows, confirmed bookings only), through the notification log in the salon's template or the default, in the client's language (else the salon's). Channels: email when the client has an address, plus one chat channel: their Telegram or Viber when linked and the salon's bot is connected, else a text when they have a mobile number (Pronto sends on every channel it can; one chat channel keeps texts, which cost money, to clients without a bot). These are service messages, so they don't wait for marketing consent. Once per channel (dedupe keys `booking_confirmed:{id}`, `booking_rescheduled:{id}:{new start}`, `booking_cancelled:{id}`, `reminder_24h:{id}`, `reminder_1h:{id}`): another stylist at the same time isn't news, a second move to a new time is. Online bookings: the booking page already emails its own confirmation (manage link, deposit), so the confirmation skips email, and so does a confirmation by the system (a deposit paid, auto-confirm); the salon's owners get `new_booking` by email for every online booking, pending ones included; a booking that was only ever pending and is cancelled by the system (an unpaid hold run out) isn't announced. A message never undoes a booking: it's queued after the change commits and a failure is only logged. The scan runs every 5 minutes as a BullMQ job scheduler (one schedule whatever the number of API processes) over `app_reminders_due` (SECURITY DEFINER, ids only, salons with messages on and not suspended or read-only). Receipts and review requests keep their own emails from Phases 7–8; thank-you, we-miss-you and birthday come with CASL consent and the automations |
| 44 | Phase 10: CASL marketing consent and unsubscribe links | From the Act (S.C. 2010, c. 23, read on laws-lois.justice.gc.ca; the CRTC pages refused our reader): marketing (we-miss-you, birthday, campaigns) goes to a client with **express** consent (the salon's opt-in for offers and news, or the opt-in for that channel), which does not run out, or **implied** consent from a purchase "within the two-year period immediately before the day on which the message was sent" (s.10(10)(a)): a paid visit (`last_visit_at`) from the start of the same day two years back. Inquiries (six months, s.10(10)(e)) are not tracked, so they never count. An unsubscribe ends both, on every channel, until the client opts in again. Every change to a client's four opt-ins is written by a database trigger to `marketing_consents` (channel, granted, source: staff, booking page, import, unsubscribe link or system; the words agreed to; who) so it covers every path, imports and the booking page included. Every marketing message ends with the salon's name, address, phone and booking page (s.6(2)) and the client's own **unsubscribe link** (s.11(1)(b)): `{booking site}/unsubscribe/{tenant}{client}.{HMAC}` signed with a key derived from `ENCRYPTION_KEY`, no sign-in, no expiry, one press, effective at once (s.11(3) allows 10 business days). Consent is checked again when a queued marketing message is sent; one that no longer has it fails at once with the reason and is not retried. Service messages (confirmations, reminders, receipts) need no consent (s.6(6)). `GET/POST /public/unsubscribe/:token`; `GET /clients/:id/marketing-consents` (`clients.view`); client profile → **Marketing** tab. `unsubscribe` is now a reserved slug. Migration `20261208000200_marketing_consent` |
| 45 | Phase 10: the workflow engine, with thank-you, birthday and we-miss-you | A workflow is a trigger, up to 5 conditions and up to 8 steps, on or off. Triggers: a visit finished (at once), the client's birthday, the client not seen for N days (7 to 730; 730 because implied consent to marketing lasts two years). The calendar ones start from 09:00 in the salon's time zone (PLAN.md §9), from a scan every 15 minutes; a 29 February birthday is kept on the 28th in other years; a lapse is caught on any day of the week after day N (so a day the server was down misses nobody), and not for a client with a booking ahead. Each run has a key, so it never starts twice for a workflow: one per visit, per client per birthday year, per lapse (the date of the last visit). Conditions (has a tag, lacks a tag, at least N visits) are checked once, at the start. Steps: send a message (thank-you, we-miss-you, birthday), wait 1 to 720 hours, add a tag, create a task. A wait parks the run; a scan every minute picks up the due ones (`app_workflow_runs_due`, SECURITY DEFINER, ids only). A step that fails ends the run with the reason; every step is in the run's log. Switching a workflow off pauses its waiting runs; deleting it stops them and keeps the log. Messages go to the client's email plus one chat channel, the same rule as booking messages; marketing (we-miss-you, birthday) goes only by the channels the client consents to (review log #44), with the salon's details and the unsubscribe link at the end; a thank-you is a service message. Pronto runs these hourly with fixed rules (thank-you within 2 h of the visit, re-activation at exactly 30 days, birthday today) and sends on every channel; we make them workflows the salon controls, as §2I asks. Every salon gets three ready-made ones, **switched off**: "Thank you after a visit", "Birthday wishes", "We miss you (60 days)" (acceptance #9), named in its language; a deleted one doesn't come back. A thank-you can only follow a finished visit; a wait can't be the last step; tags must be the salon's. API: `GET/POST /workflows`, `PUT/DELETE /workflows/:id`, `PATCH /workflows/:id/active`, `GET /workflows/:id/runs` (`workflows.manage`, module `notifications`), audited. Migration `20261208000300_workflow_engine` |
| 46 | Phase 10: the Workflows screen | Automations → **Automations** is now the salon's workflows on the theme's workflow cards (the theme's sample page with made-up lead and deal workflows is no longer shown; its file is untouched). Each card shows the trigger and steps as the theme's flow row, whether it is ready-made or marketing, when it last ran and how many runs; it switches on and off in place, and its menu edits it, opens its run log or deletes it (asked first). The theme's builder dialog builds and changes one: a name; when (a visit finished, a birthday, no visit for N days with the days); up to 5 conditions (has a tag, lacks a tag, at least N visits); up to 8 steps (send a message, wait N hours, add a tag, create a task), each edited in its row; and a live preview. Errors show under the step or condition they are about, from the same rules as the API; a thank-you is offered only after a finished visit, and switching the trigger swaps it for the matching message. The run log lists the runs newest first with the client, the status and each step in words (sent by which channels, not sent for want of consent or contact, waiting until when). Dropped from the theme page: its "Run now / Test run" animation, success-rate ring, "time saved", categories and plan limits, which have nothing real behind them. Realtime: `workflows.changed` and `workflows.run` refresh the list and the open run log. All six languages |
| 47 | Phase 10: campaigns, sending and stats | A campaign is one message the salon writes, to a saved segment or (said in so many words, `to_everyone`) to every client, by one channel: email, text, Telegram or Viber. It keeps its own subject and text (a message template is one per event, channel and language, 1600 characters at most); the editor can start from one of the salon's client templates whose words a campaign can fill. Words: `{{first_name}}`, `{{client_name}}`, `{{salon}}`; anything else, or a stray brace, is refused. Limits: subject 150, email 5000, text 640 (4 SMS parts before the footer). States: draft → scheduled (or sent now) → sending → sent; a scheduled one can go back to draft or be changed until its time (up to a year ahead); one that has gone out can't be changed, only deleted (its messages stay in the message log). The audience is read when it goes out, through the clients list's own filter. A segment deleted before then never turns into everyone: the campaign goes back to draft with the reason; so does one whose Telegram or Viber was disconnected, and Telegram or Viber must be connected to send. It is marketing (CASL, review log #44): each client is checked for consent for that channel when it goes out and again when the message leaves the queue; clients without the address or the consent are counted, not sent to (acceptance #9). Every message ends with the salon's details and the client's unsubscribe link. Sending (§9 `campaign.send`): a scan every minute (and a job at once for "send now") claims the campaign under a row lock, writes the messages 50 at a time, each batch its own transaction, and queues them 2 s a batch apart (about 25 a second, under Telegram's 30 a second per bot; Twilio queues texts beyond its own rate). One left half-sent by a stop is picked up again after 10 minutes without a batch, and nothing goes twice: one recipient row and one message (dedupe key `campaign:{campaign}:{client}`) per campaign and client. Stats: audience, skipped (no address, no consent), queued, sent, failed (from each recipient, kept in step with its message), opened (an email's 1×1 pixel; mail apps that load images ahead count too, and the screen says so) and clicked (the booking-page link, which counts on the way and opens the salon's booking page). Both links name one recipient by opaque ids signed with a key derived from `ENCRYPTION_KEY`; a forged one counts nothing and still answers. API: `GET/POST /campaigns`, `GET /campaigns/audience`, `GET/PUT/DELETE /campaigns/:id`, `POST /campaigns/:id/send` (`at` or now), `POST /campaigns/:id/unschedule`, `GET /campaigns/:id/recipients` (`campaigns.manage`, module `notifications`), audited; public `GET /public/campaigns/:token/open.gif` and `/click`. Pronto has no message campaigns (the agent repo's campaigns are phone calls, Phase 13), so this follows our own messaging. Migration `20261208000400_campaigns` (`to_everyone`, `subject`, `body`, checks, `app_campaigns_due`, SECURITY DEFINER, ids only) |
| 48 | Phase 10: the Campaigns screen | Automations → **Campaigns**, a tab beside Automations, Templates and Message log (the theme has no campaigns page, so it is built from the theme's workflow cards, KPI cards and dialogs). KPIs: messages sent, email open rate, link clicks. Each campaign card shows its state (draft, scheduled for when, sending, sent when), channel and audience; a sent one shows sent, failed, skipped (why, on hover), opened and clicked with rates; its menu edits, sends, takes it back to draft, shows results or deletes it (asked first). The editor: name, who gets it (a segment or every client), channel, start from a template, subject (email), message with its words and a count against the channel's limit, and a live line "goes to N of M clients" with how many have no address or no consent; Telegram or Viber not connected says so. Errors come from the same rules as the API. Sending asks now or at a time (in the browser's time zone), and shows how many it goes to. Results list each recipient with the address, the status, opened and clicked, 50 a page, and the skipped counts. Realtime: `campaigns.changed` (sent, every message's outcome, an open or a click) refreshes the list. All six languages |
| 49 | Phase 10: the two-way Inbox, incoming messages and STOP | What clients send to the salon's Twilio number, Telegram bot or Viber bot becomes a conversation: one per salon, channel and address (a unique index on `(tenant, channel, external_id)`, so two deliveries at once still make one), matched to the client whose mobile number, Telegram chat or Viber user it is, otherwise kept with the name the provider gives. Every message is stored once (unique per conversation, direction and the provider's id: Telegram's update id, Viber's message token, Twilio's MessageSid), so a provider's retry adds nothing. Webhooks: Telegram checks its secret token and Viber its signature (both from Phase 10's channel adapters); the new `POST /hooks/sms/:tenantId` checks Twilio's `X-Twilio-Signature` with the salon's auth token against the URL Settings → Channels now shows for the number (the salon pastes it into Twilio as the number's "A message comes in" URL; Twilio's delivery-status callbacks are not used) and answers with empty TwiML. STOP (§2K, CASL s.11): a whole message that is STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT or ARRÊT (case, spaces, punctuation and accents aside) from a known client turns off all their marketing opt-ins and sets `marketing_unsubscribed_at`; START or UNSTOP opts them in again for that channel (texts) or for marketing (Telegram, Viber), recorded with source `keyword` and the word they sent; "YES" is not a keyword (clients use it to confirm a booking). Each change is audited (`client.unsubscribe`, `client.opt_in`). On Telegram and Viber the bot answers in the salon's language; on texts Twilio answers these words itself, so the salon sends nothing (no second reply). Replies go out through the notification log (event `inbox_reply`, its retries and the Message log), are transactional, not marketing, and the reply's message keeps its status, error and provider id in step with its log row. Conversation: open, snoozed until a time (in the future, at most 30 days; a scan every minute and any new message open it again) or closed; given to someone active who has `inbox.use`; linked to a client (a Telegram chat or Viber user becomes the client's, so their booking messages go there; refused with 409 if it is another client's; a text conversation is only linked). Started from a client by text (their mobile), Telegram or Viber (only once they have written to the bot, and the bot must be connected). Quick replies are the team's (title 60, text 1000). Email is not in the Inbox: replies to emails reach the salon's own mailbox; WhatsApp joins in Phase 11. API (`inbox.use`, module `notifications`): `GET/POST /inbox`, `GET /inbox/team`, `GET/PATCH /inbox/:id`, `GET/POST /inbox/:id/messages`, `GET/POST/PUT/DELETE /inbox/quick-replies`; realtime `inbox.message`, `inbox.changed`, `inbox.read`, `inbox.quick`. Pronto has no inbox, so this follows our own messaging. Migration `20261208000500_inbox` (`contact_name`, `snoozed_until`, the unique indexes, checks, `quick_replies`, consent source `keyword`, `app_conversations_wake`, SECURITY DEFINER, ids only) |
| 50 | Phase 10: the Inbox screen | The theme's Inbox page (folders, list, reading pane, compose with quick replies) on the real conversations: Open (with the unread count), Snoozed, Closed and All; filters by channel and by who has it (everyone, mine, unassigned); search by name, number or words in a message; newest first, 30 at a time. The reading pane shows who it is with, the channel, the client's profile link, who has it and until when it is snoozed; each reply shows who sent it and whether it was sent or failed (with the reason); older messages load on request. Actions: assign (to anyone with the Inbox, or nobody), snooze (3 hours, tomorrow at 9, a week, or a time picked in the browser's time zone), close and reopen, link to a client (searched by name, phone or email), unlink (asked first). Compose: quick replies drop their text into the box, a count against 1600 characters, ⌘/Ctrl + Enter sends. New conversation: pick a client and a channel. Quick replies are added, edited and deleted (asked first) in their own dialog. Everything updates live for the whole team. The nav entry now also needs the notifications module, as the API does. All six languages |
| 51 | Phase 10: MSG91 for texts in India | Read from MSG91's own API reference on 2026-12-08 (review log #39 said it waits for that; neither Pronto nor the agent repo has it): "Send SMS" is `POST https://control.msg91.com/api/v5/flow` with the headers `authkey`, `accept: application/json` and `content-type: application/json`, the body `{template_id, short_url, recipients: [{mobiles: "919XXXXXXXXX", VAR1: …}]}`, and success `{"type": "success", "message": "<request id>"}` (docs.msg91.com/sms/send-sms). The reference shows no error body, so anything but that success is a failure, with MSG91's `message` when it sends one; a 5xx, 429 or no answer is tried again, anything else is not. Numbers go as country code and number without the plus (our E.164 minus "+"); link shortening is off (`short_url: "0"`). In India a text must match a DLT-approved template, and our messages come from the salon's own templates in six languages, so the salon registers **one template whose whole text is a single variable** (`##var##`) and every message goes in `VAR1`. Whether DLT operators approve such a template is the salon's registration to settle (some do not); per-event DLT templates can be added later without changing how the rest sends. Settings → Channels → Text messages now asks who sends them, Twilio or MSG91 (India), and only that provider's fields: MSG91's authkey and DLT template id. One text provider per salon: choosing MSG91 replaces Twilio and the other way round. The test text checks the keys, as with Twilio. MSG91 texts are one-way here: its reference lists no incoming-text callback, so there is no inbound URL, the Twilio hook lets nothing in for an MSG91 salon, and texted STOP replies (review log #49) need Twilio. Delivery reports are not used (as with Twilio's callbacks). The local stand-in (`CHANNELS_MODE=fake`) answers as the reference shows and keeps each call (`GET /dev/channels?provider=msg91`); an authkey of zeros is refused there, with the words of MSG91's error 207. Live checks (`pnpm test:live`) now send a real text by Twilio and by MSG91, and a real Telegram and Viber message, each when its `LIVE_TEST_*` keys (listed in `.env.example`) are set. MOCKED: MSG91 (needs an MSG91 account with a DLT-registered sender and template) |
| 52 | Phase 10: workflow actions "WhatsApp" and "AI call" | The tracker's workflow actions list "AI call" and "WhatsApp"; both channels arrive in later phases (WhatsApp in 11, the voice agent in 13), so the steps are built now against stand-ins and the later phases plug in without changing workflows. **WhatsApp step** (`send_whatsapp`, one of the workflow messages): checks as a text step does (no phone: skipped "no contact"; a marketing message without the client's WhatsApp consent: skipped "no consent"), then is recorded in the run log as "WhatsApp sending arrives with the WhatsApp channel" (outcome `mocked`); nothing is sent. **AI call step** (`ai_call`, reason reactivation, feedback or rebook_due, the call reasons the `outbound_calls` table already has): no phone is skipped "no contact"; otherwise a row is queued in `outbound_calls` (reason, client, `workflow_run` reference, due now) for the Phase 13 voice agent to place, and the run log says "queued for the AI assistant" (outcome `call_queued`). A feedback call, like a thank-you message, may only follow a finished visit (trigger `appointment.completed`): the builder hides it otherwise and the server refuses it on `steps.N.reason`. Calls are not consent-checked here: Phase 13 applies the calling rules (hours, do-not-call) when it places them. MOCKED: WhatsApp step sending (Phase 11), AI calls placed (Phase 13) |
| 53 | Phase 11: `packages/whatsapp` (Cloud API client and webhooks) | Neither Pronto (it only opens wa.me links) nor the agent repo has a WhatsApp Cloud API client, so it is written from Meta's own reference, read on 2026-12-08 at Graph API **v25.0** (the version the reference shows; one constant, `GRAPH_VERSION`). **Send**: `POST https://graph.facebook.com/v25.0/{phone-number-id}/messages`, `Authorization: Bearer <token>`, body `{messaging_product: "whatsapp", recipient_type: "individual", to, type, …}`; `to` is our E.164 without "+". Three kinds for now: free text (only inside the 24 h after the client last wrote), an approved **template** by name and language (`{code: "en_US", policy: "deterministic"}`, our "en-US" with "_") with its header/body/button parameters, and **reply buttons** (1 to 3, titles at most 20 characters and unique, ids at most 256 without outer spaces: checked before calling, since Meta would refuse them). Success is `messages[0].id` ("wamid…"). **Failures** are read by Meta's `error.code`, as its error page advises (not the HTTP status): tried again later only for throttling (4, 80007, 130429, 131056), 131000 ("try again") and 131016 (service unavailable); everything else (bad token 190, not on WhatsApp 131026, outside the 24 h window 131047, opted out of marketing 131050, …) fails at once with Meta's message and details. No answer or a 5xx without a code is retried. **Webhooks**: the GET handshake echoes `hub.challenge` only for `hub.mode=subscribe` with our verify token; every POST must carry `X-Hub-Signature-256: sha256=` HMAC-SHA256 of the raw body with the app secret (compared in constant time). From the `messages` field we read, per `metadata.phone_number_id` (which salon): incoming messages (text, a tapped reply button or list row by its id, a template quick-reply by its payload, other types by type only) with the client's number when Meta gives it and always the business-scoped user id (Meta now omits the number for users with a username), and statuses sent / delivered / read / failed (with the error code and title). Other fields and unknown shapes are skipped. The send functions take `fetch` as an argument, like `packages/channels`, so tests never reach Meta. Not yet wired into the API: Embedded Signup and the per-salon account come next. |
| 54 | Phase 11: Embedded Signup (each salon's own WhatsApp number) | From Meta's Embedded Signup docs, read 2026-12-08 (v4; v2 and v3 were retired on 2026-10-15). We are a **Tech Provider** (salons pay Meta for their own messages; no line of credit). The page loads Meta's JavaScript SDK (`connect.facebook.net/en_US/sdk.js`, `FB.init` with the platform app id) and calls `FB.login` with the configuration id, `response_type: "code"`, `override_default_response_type: true`, `extras: {setup: {}}`, as the docs' code does. Two answers arrive separately: the login callback's `authResponse.code` (valid 5 minutes, once), and a `WA_EMBEDDED_SIGNUP` message from a facebook.com origin with `waba_id` and `phone_number_id` on FINISH (CANCEL or ERROR otherwise); closing the popup gives no code and is reported as "closed before the end". The page posts both to `POST /whatsapp/embedded-signup` (owners and settings managers). Server to server, as the Tech Provider onboarding page lists: exchange the code (`GET /oauth/access_token` with app id and secret) for the salon's business token; `POST /{waba}/subscribed_apps`; read `GET /{waba}/phone_numbers` (display number, quality) and refuse a number id that isn't in that account; `POST /{phone-number-id}/register` with a new random 6-digit two-step PIN (registration must happen within 14 days of signup, so we do it at once). The token and PIN are kept encrypted in `wa_accounts.access_token_enc` (as JSON); the audit log names the account, number id and display number only. One number per salon: connecting another lets the old one go (soft-deleted); the same number again brings its row back. Meta's number id is unique across salons, so a number another salon has is refused (409). Disconnecting drops the keys and leaves the number registered with Meta, so the salon can come back. Meta error 100 on the exchange (used or expired code) is "The WhatsApp sign-up has expired. Connect again."; a retryable error is "try again in a minute"; anything else shows Meta's words. **Webhook**: one URL for every salon, `GET/POST /hooks/whatsapp`: the handshake needs `WHATSAPP_VERIFY_TOKEN`, a post needs the app secret's `X-Hub-Signature-256`; each message or status is routed to the salon by the number id (`app_tenant_by_wa_phone_id`) and dropped for a number no salon has. Until the Inbox and message log take them (next steps), they are acknowledged so Meta doesn't retry. Settings: `META_APP_ID`, `META_APP_SECRET`, `META_ES_CONFIG_ID`, `WHATSAPP_VERIFY_TOKEN`; without all four the card says WhatsApp isn't set up on this server. The local stand-in (`CHANNELS_MODE=fake`) plays the popup (`POST /dev/whatsapp/signup`) and the Graph API. Graph API version: the Message API reference offered v25.0 as its newest, while the Embedded Signup page says the latest is v27.0; we call v25.0 (the version every endpoint was read at, still supported) and the SDK is initialised with the same. MOCKED: Embedded Signup with Meta (needs the platform's Meta app approved as a Tech Provider, a business verification, and the configuration) |
| 55 | Phase 11: WhatsApp templates and Meta sync | From Meta's template pages (overview, components, management, review, the WABA `message_templates` reference and the `message_template_status_update` webhook), read 2026-12-08. **One template per message event and language**, in the salon's own words like every other channel (Automations → Templates → channel WhatsApp). Our `{{word}}` slots become Meta's positional `{{1}}`, `{{2}}`… (`parameter_format: "positional"`) and the word behind each slot is stored, so sending fills them in order; each slot carries an example (this salon's sample words, as the preview uses) because Meta's review asks for one. **Checked before sending**, as Meta's review states them: at most 1024 characters in the body; a slot may not start or end the text ("dangling parameters"), read literally, so trailing punctuation after the last slot is allowed; two slots may not sit side by side; only the event's own words. Two Hindi defaults started with a slot (`new_booking`, `low_stock`) and were reworded so every default, in every language, can be sent as is (a test checks all of them). **Category**: marketing events (reactivation, birthday) are MARKETING, the rest UTILITY. **Reminders** (24 h and 1 h) carry three QUICK_REPLY buttons in the salon's language (Confirm / Reschedule / Cancel and translations); taps arrive as button replies (#53) and are acted on with the reminder step. **Languages**: our en, fr, es, it, hi are Meta's codes as is; Portuguese is `pt_BR` (Meta has `pt_BR` and `pt_PT`; our Portuguese is Brazilian). **Names** are `<event>_v<n>`: n counts every template ever made for that event and language on the account, deleted ones included, because Meta keeps an approved template's name for 30 days after it is deleted. **Life cycle**: a text saved before it is sent is a local draft; *Send to Meta* creates it (`POST /{waba}/message_templates`); while Meta reviews it (pending) it can't be changed (Meta allows edits only when APPROVED, REJECTED or PAUSED); an edit to an approved, rejected or paused one goes to Meta at once (`POST /{template-id}`) and is pending again; *Delete* removes it at Meta (`DELETE ?hsm_id=&name=`) and here. **Statuses** from Meta's events: APPROVED, REINSTATED, UNPAUSE, UNARCHIVED, FLAGGED → approved (a flagged one still sends until Meta pauses it); PENDING, IN_APPEAL, APPEAL_REQUESTED → pending; REJECTED → rejected (Meta's reason and its explanation shown); PAUSED, DISABLED, ARCHIVED → paused (not sendable); DELETED, PENDING_DELETION → removed. Unknown events are ignored. **Following Meta**: its webhook names the WABA (`entry.id`), found through a SECURITY DEFINER lookup (`app_tenant_by_waba_id`, like the number lookup in #54), and the template by id; a template id is a JSON number there, so one past 2^53 (rounded by parsing) is not trusted and the name + language (unique on the account) find it instead. *Check with Meta* (`GET message_templates`, every page) takes Meta's status for ours, removes ours that Meta no longer has, and lists templates made in WhatsApp Manager read-only (stored with no event). Who: `workflows.manage` with the notifications module on. A unique index keeps one live template per event and language per salon. Locally the stand-in plays the Graph API, and `POST /dev/whatsapp/template-review` plays Meta's review by sending its signed webhook through the real path (CHANNELS_MODE=fake outside production only). |
| 56 | Phase 11: booking messages and reminders by WhatsApp, with Confirm / Reschedule / Cancel | From Meta's pages read 2026-12-08: "Get opt-in for WhatsApp" (a business must have the person's opt-in before messaging them on WhatsApp; it can be general but must name the business) and the Cloud API's template-message examples (`type: button`, `sub_type: quick_reply`, `index` "0"…, `parameters: [{type: payload, payload}]`). **Which channel**: email as before, plus one chat channel: Telegram or Viber when linked; else **WhatsApp when the client's `opt_in_whatsapp` is on and the salon's template for this event and language is approved** (review log #55); else a text. No approved template (or not connected): the text goes as before, so nothing is lost while Meta reviews. **What is logged**: the message text as the client reads it, plus `notification_log.payload` (new column) with the template's name, Meta's language, the value for each slot in order and the button payloads. A slot can't be left out the way a word can elsewhere, so an empty value is sent as "-" (my call; Meta's pages we read don't say how an empty parameter is treated). **Sending** from the salon's own number (Embedded Signup token). A message without a template (our answers) goes as free text, which Meta accepts only in the 24 hours after the client last wrote; a tap opens that window. Retries and failure reasons follow Meta's codes (#53). **Statuses**: Meta's `delivered`, `read`, `failed` move the log row found by Meta's message id within the salon; never backwards (Meta may send delivered after read); failed keeps Meta's title and code. **Buttons**: payload `appt:<confirm|reschedule|cancel>:<appointment id>`. A tap counts only from the booking's own client (the number the reminder went to) at the salon whose number received it, and is acted on once per Meta message id. Confirm: noted in the audit log (`appointment.client_confirmed`), no status change (a pending booking still waits for the salon or its deposit). Cancel and Reschedule follow the booking page's own rules (still pending or confirmed, before the salon's cancel / reschedule window; the same deposit release and refund): Cancel cancels; Reschedule answers with a manage link. Too late: the client is asked to call the salon (its branch phone). **The link**: the booking page's own token exists only as a hash, so it can't be sent again, and a new one would break the client's emailed link. A message link carries `wa_<salon id>_<expiry>_<HMAC>` instead (HMAC-SHA256 over salon, appointment and expiry, keyed like the receipt and review links); it is good until the visit's start, and anything wrong is the same 404. **Answers** are in the client's language (6 languages, `WA_REPLIES`), logged as `whatsapp_reply`. |
| 57 | Owner's decision (2026-12-08, during Phase 11): "yes do that i want same features is in canada too and no need to make only for india make it for canada first" | WhatsApp (Phase 11) joins the **Canada** launch gate and is built for Canada first; nothing in it is limited to one country. Canadian defaults apply: English and French (Meta's `en` and `fr`) first, client numbers in E.164, times in the branch's Canadian time zone. CASL still governs marketing (express or implied consent, unsubscribe in every marketing message, PLAN §2I); booking messages and reminders are service messages. Separately, Meta requires each client's opt-in before a business messages them on WhatsApp (`opt_in_whatsapp`, review log #56). Meta's Business Verification and Tech Provider approval now sit on the Canada launch's critical path (PHASE_TRACKER.xlsx → Start Today). |
| 58 | Phase 11: the e-bill PDF on every sale, by WhatsApp | From Meta's pages read 2026-12-08: "Upload media" / Resumable Upload API (`POST /{app-id}/uploads?file_name&file_length&file_type` gives an `upload:` session id; `POST /upload:<id>` with `Authorization: OAuth <token>`, `file_offset: 0` and the bytes gives the handle `h`) and the template components guide (a `HEADER` with `format: DOCUMENT` needs `example.header_handle: [h]`; sending passes `{type: header, parameters: [{type: document, document: {link, filename}}]}`). **The template**: the receipt template (`payment_receipt`) goes to Meta with a document header; its example is a **sample bill** in the salon's name, language and currency, stamped SAMPLE (Haircut + Blow-dry, invoice SAMPLE-0001), so no client's real bill reaches Meta's reviewers. The upload uses the platform's Meta app id with the salon's business token: **verified only against our stand-in**, to be checked with a real account (Meta's page shows a user access token). **Sending**: when a sale becomes paid (at the till, after sync from a device, or when an open sale is paid in full), a client who opted in to WhatsApp and has a mobile number gets the approved template in their language, with the bill's PDF by its signed receipt link (the one texts carry) and the invoice number as the file name. Once per sale (`payment_receipt:<sale>:whatsapp`); a failure never touches the sale. No opt-in, no number or no approved template: nothing is sent automatically, and the till's Email / Text / WhatsApp buttons stay as before. **Production**: Meta downloads the PDF itself, so `API_PUBLIC_URL` must be public HTTPS. **Email fallback (acceptance #17, added 2026-12-08)**: when the WhatsApp e-bill ends failed (every try failed, or Meta later reports it undelivered by its status webhook), the same bill goes by email: the salon's email text for receipts, with the signed PDF link, once per sale (`payment_receipt:<sale>:email`), when the client has an email address. A client without one keeps the failed WhatsApp row, which can be sent again by hand. A salon whose WhatsApp isn't connected sends no e-bill at all, as before (the till's buttons are for that), so nothing new is emailed to salons not using WhatsApp. |
| 59 | Phase 11: WhatsApp in the Inbox | From Meta's pages read 2026-12-08: the messages webhook reference (text, image, video, audio with `voice`, document with `filename`, sticker, location with name / address / coordinates, reaction; captions on media) and "Business-scoped user IDs" (a user with a username may hide their number; incoming messages always carry `from_user_id`; a message to a user known only by that id puts it in `recipient`, not `to`; with both, the number wins). **What lands**: everything a client sends to the salon's WhatsApp number except our own reminder buttons (#56) and reactions. The conversation's address is the client's number, else Meta's user id (then nobody is matched by it; the team links it). A photo, voice note, file, video or sticker shows what it is and its caption, kept with Meta's media id; downloading media comes with the AI chat booking, which needs voice notes. **Replies** go as free text, by number or by user id. Meta takes a free reply only within 24 hours of the client's last message: the conversation shows until when, the reply box closes after that with the reason, and the API refuses it (409 `WHATSAPP_WINDOW_CLOSED`) instead of letting Meta refuse it. The window counts from Meta's own timestamp of the client's message, so a webhook Meta delivers late doesn't stretch it. A WhatsApp conversation can't be started from a client's profile (outside the window only templates go). Replies show Meta's sent / delivered / read / failed, forward only. **Keywords**: STOP by WhatsApp unsubscribes from marketing on every channel, as by text; START opts back in to marketing **and WhatsApp** (the client has just written to the salon on WhatsApp), both answered on WhatsApp and recorded as the client's own words. A tapped "Unsubscribe" quick reply counts as STOP. **Handing a chat to a person** is the Inbox's assign (#49) for now; pausing the bot when a person takes over comes with the AI chat booking, the bot it pauses. |
| 60 | Phase 11: the "Hi" menu and booking in WhatsApp (a Flow with live times) | From Meta's pages read 2026-12-08: "Implement endpoints for Flows", "Flows Encryption", "Flows API", "Flow JSON", "Components", "Sending a Flow", "Receive Flow response" and the list-message reference, plus Meta's own Node.js endpoint example (github.com/WhatsApp/WhatsApp-Flows-Tools, book-appointment), whose encryption we copy. **The menu**: a client who writes a greeting alone ("Hi", "Hello", "Bonjour", "Hola", "Namaste", "menu" and the like, in the six languages) gets a list message: Book, My bookings, Prices, Location, Talk to us (Meta's limits: up to 10 rows, button 20 characters, row title 24, description 72). Prices lists up to 20 online-bookable services with the booking page link; Location gives the main branch's address and a map link (the salon page when no address is set); My bookings lists up to 5 upcoming visits of the client with that number, each with its change-or-cancel link (#56's signed link); Talk to us answers and puts the message in the Inbox for the team. Every answer is free-form, sent only because the client has just written (the 24 hours), in the client's language, logged as `whatsapp_reply`. A greeting and the menu taps don't go to the Inbox; anything longer still does. **Book** sends the salon's booking Flow when it is published, and the booking page link otherwise (and always to a client whose number Meta hides, since the Flow books by phone number). **The Flow**: Flow JSON 7.3 with our endpoint (data_api_version 3.0), three screens: services (tick one to five, multi-service as in acceptance #16), who and when (a staff dropdown with "Anyone available" when the salon allows it, a date picker between the salon's notice and how-far-ahead limits, and the free times, refreshed by the endpoint each time the day or person changes), and confirm (summary, the name for a new client only, an opt-in for WhatsApp updates; Book). Static titles are in the salon's language (fixed when published); everything the endpoint sends is live and in the client's language. **The endpoint** (`POST /hooks/whatsapp/flow/:salon`): Meta's signature with the app secret (else 432); the request is opened with the salon's private key, RSA-OAEP SHA-256 then AES-128-GCM, and the answer sealed with the inverted IV (else 421); the flow token must be one we issued for this salon in the last 24 hours (else 427); `ping` answers active, error notifications are acknowledged. Booking uses the booking page's own rules and code (`PublicService.bookFromWhatsApp`: online rules, auto-confirm, deposits), with source `whatsapp`; no Turnstile or text-message code, because Meta vouches for the number. As on the booking page an existing client's name is never changed; a new one gets the name typed in the Flow (or their WhatsApp name). The opt-in sets `opt_in_whatsapp`, recorded as consent source `whatsapp_flow` with the words shown (a new allowed source). A time taken meanwhile sends the client back to the times with a note. Once booked, the token is spent, the Flow closes (SUCCESS with the reference), and a chat message confirms with the change-or-cancel link, plus the deposit's checkout link when one is due. Meta's completion message stays out of the Inbox. **Set-up** (Settings → Channels → WhatsApp → Booking in WhatsApp, `settings.manage`): a 2048-bit key pair per number (the private key kept encrypted in `wa_accounts.flow_key_enc`), the public key uploaded to Meta, then the Flow created and published in one call (category APPOINTMENT_BOOKING); Meta's validation errors keep it a draft and are shown. Publishing at Meta needs the business verified (#57), so until then Book sends the booking page link. MOCKED with the rest of WhatsApp: the local stand-in keeps the public key and Flows, and `POST /dev/whatsapp/flow` plays the WhatsApp app. |
| 61 | Phase 11: "Pay balance" links for part-paid sales | From Stripe's Checkout Sessions API reference (metadata, client_reference_id, expires_at at most 24 hours, the Idempotency-Key header, expire a session) and Razorpay's Payment Links API (reference_id at most 40 characters, notes, expire_by, cancel), both read for #26. A sale that is open or part paid, with a payment provider connected (#26), gets a link to the salon's own Stripe or Razorpay checkout for exactly the balance (`POST /sales/:id/pay-link`, `pos.sell`). It lives in a new table `payment_links` (one open link per sale, a unique partial index): provider, checkout id, url, amount, currency, status open / paid / expired / cancelled / refunded / refund_failed. A link expires after 23 hours (inside both providers' limits). A new link cancels the open one at the provider (best effort) and replaces it. Optionally the link is sent to the client in their language: by email or text at once, on WhatsApp only while the client wrote in the last 24 hours (Meta's customer service window: a free-form message, no template needed), otherwise refused with `WHATSAPP_WINDOW_CLOSED` and nothing made. No email or phone on file is a field error. The provider's signed webhook carries the sale id; paid, the link is claimed once (a repeated webhook adds nothing), an `online` payment for that provider and payment id is added to the sale with the normal sale code, and the sale goes paid with its invoice number, e-bill and receipt as at the till. A payment that arrives for a link that was replaced, or when the balance was meanwhile paid at the till, is refunded at once through the provider and audited (`sale.pay_link_refunded` / `_refund_failed`). A refund of the sale gives the online part back through the provider (as #26 does for deposits). In Sales history the sale opens with a "Pay balance link" panel: make a link to copy, or send it by email, text or WhatsApp; it watches an open link and shows the sale paid when the client pays. MOCKED with the payment providers (PAYMENTS_MODE=fake). |
| 62 | Phase 11: AI replies on WhatsApp (chat booking with the shared tool registry) and handing a chat to a person | Copied from ai-agent-platform (local clone, commit 00bfc6a): the `tool` module's framework (tool.types.ts, tool-registry, tool-validation, tool-executor: a zod schema checks what the model sends, a JSON schema is shown to it, each call runs with a time limit and always answers { success, message, data }) and the text loop of `openai/openai.provider.ts` (`generateResponse`: OpenAI's Responses API, run the function calls the model asks for, send the outputs back, repeat; same env names `OPENAI_API_KEY`, `OPENAI_MODEL` default `gpt-5.2`, `OPENAI_TIMEOUT_MS`). The shapes were checked against OpenAI's API reference on 2026-12-08 (string `content` for user and assistant messages, `function_call` items with `arguments` as a JSON string, `function_call_output` items, top-level `instructions`); `output_text` wasn't found in the raw response there, so the words are read from the output's message items. Two changes from the agent: up to 5 rounds of tools instead of 3 (booking takes services, times, then book), and every item the model returned is sent back with the tool outputs (the agent sent only the latest round's calls). They live in a new package **`packages/ai-tools`** (§12's layout), which the voice agent will use too (Phase 12). **The salon's tools** are rewritten for the CRM (§2B): `list_services`, `check_availability` (the real availability engine, online rules, a person or "anyone" when the salon allows it), `book_appointment` (the booking page's rules and code, as the Flow does: source whatsapp, auto-confirm, deposits with their checkout link), `my_appointments` (with each booking's signed change-or-cancel link), `cancel_appointment` (the salon's cancellation window), `salon_info` (address, map, phone, hours, booking page, rules) and `talk_to_human`. Each runs through a port the API builds for one salon and one client's number: no tool takes a salon or client id, so salon B's bot can't reach salon A and a client sees and cancels only their own bookings (acceptance #22). Moving a booking is done with its manage link (no reschedule tool yet). **Turning it on**: Settings → Channels → WhatsApp → AI replies (`settings.manage`, `PUT /whatsapp/ai`, `wa_accounts.ai_replies`), off by default. **What it answers**: words a client writes (not "Hi" and the menu, which the menu answers; photos, voice notes and files still go only to the team: voice notes come next, with Meta's media download and transcription). The model sees the chat's last 20 messages, the salon's name, today's date and time in its time zone, and the client's name or that they're new; it answers in the client's language, briefly, and may only state what the tools returned. It runs after Meta's webhook has its 200, one answer at a time per chat (a Redis lock; a message that comes in meanwhile is answered right after). Every turn is in the Inbox, the bot's marked (`messages.bot`); every tool run is kept in `tool_executions`. OpenAI down or slow: no answer, the message waits in the Inbox as without the bot. **Handing over** (§2I "Human handoff"): the model calls `talk_to_human` when the client asks for a person, is upset, or asks what the tools can't answer; "Talk to us" in the menu does the same; and so does any team reply in the Inbox. The bot then stays quiet in that chat (`wa_sessions.bot_paused_until`, 24 hours, pushed on by each new message, so it comes back after 24 quiet hours), and while it is paused even "Hi" goes to the team rather than the menu. The Inbox shows "Bot paused until …" with "Hand back to the bot", or "The bot answers here" with "Pause the bot" (`PATCH /inbox/:id` `{ bot: "pause" | "resume" }`), audited. Also fixed: a client's message is never filed before the last message already in its chat (Meta stamps to the second, so a quick second message sorted before the answer to the first). MOCKED: `AI_MODE=fake` plays OpenAI locally (answers scripted per salon at `POST /dev/ai/script`, requests kept at `GET /dev/ai/calls`); live needs `OPENAI_API_KEY` (GO_LIVE.md row 17). |
| 63 | Phase 11: voice notes for the WhatsApp AI | From Meta's media reference, read 2026-12-08 (developers.facebook.com/docs/whatsapp/cloud-api/reference/media): GET `/{media-id}?phone_number_id=` with the salon's token answers `{ url, mime_type, sha256, file_size, id }`; the URL is fetched with the same `Authorization: Bearer` token (without it the download fails) and expires after 5 minutes (a failed download is a 404); every media type is at most 16 MB. That is `waDownloadMedia` in `packages/whatsapp`, which refuses a file over 16 MB before downloading it. Transcription is copied from ai-agent-platform (`openai.provider.ts`, `transcribeAudio`): POST `/v1/audio/transcriptions` with the file, the model (`OPENAI_TRANSCRIPTION_MODEL`, its default `gpt-4o-transcribe-diarize`), `response_format: diarized_json`, `chunking_strategy: auto`; the words are `text` or the segments joined (`transcribe` in `packages/ai-tools`, the bytes from WhatsApp instead of a file on disk). Only with AI replies on, in a chat the bot is answering: a voice note in OGG, MP3, M4A, WAV or WebM (OpenAI's transcription doesn't take AAC or AMR, which WhatsApp allows; those stay for the team) is downloaded, written down, and the words are kept on the Inbox message (`attachments[0].transcript`, shown as "Heard by the assistant: …"). The model sees it as "[Voice note] …" and answers as it would words, in the client's language (Hindi and Hinglish included). The language isn't forced: the model detects it. A note that can't be downloaded or heard (Meta or OpenAI down, the file gone) gets no answer and waits in the Inbox for the team, as without the bot. With AI replies off nothing is downloaded or sent to OpenAI. MOCKED: the Meta stand-in keeps "sent" files (`POST /dev/whatsapp/media`) and serves them as Meta does; `AI_MODE=fake` answers scripted transcripts (`POST /dev/ai/script` with `transcripts`). |
| 64 | Phase 11: feedback → reviews on WhatsApp | From Meta's template pages read 2026-12-08 (developers.facebook.com/docs/whatsapp/business-management-api/message-templates/components, …/updates-to-pricing/new-template-guidelines): a template may have up to 10 quick-reply buttons of at most 25 characters; past three, WhatsApp shows two and a "See all options" button, and templates with 4 or more buttons can't be viewed on WhatsApp desktop; "Feedback Surveys" tied to a specific order or visit, with nothing promotional, are utility, a generic request for feedback is marketing. So the review request's WhatsApp template (utility, as `review_request` already was; its text names the service and stylist) carries **five rating buttons, best first** (`WA_RATING_BUTTONS`, six languages: "⭐⭐⭐⭐⭐ Loved it" … "⭐ Bad"), so 5 and 4 stars are one tap; a desktop-only client still has the email link. Payload `rate:<1–5>:<appointment id>`, sent like the reminder buttons (#56), and only when the approved template has exactly our buttons (one approved earlier or edited at Meta gets none). **Sending**: the request (`completed + the salon's delay`, #D) still goes by email with the review link, and now also on the client's chat channel through the notification log: WhatsApp with the buttons when they opted in and the template is approved, else Telegram, Viber or a text with the link (needs the notifications module, like the booking messages). A client with neither email nor a chat channel isn't asked. **A tap** counts only from the visit's own client's number, for a completed visit within 60 days with no review yet; it records the review as on the review page but `source: whatsapp`, without words and **not published** (the client didn't choose, so the salon decides), audited. The tap also lands in the Inbox. Answers in the client's language (`WA_RATING_REPLIES`): 4–5 stars with a Google page set: thanks plus the link; 3, or no Google page: thanks; 1–2: sorry, someone will be in touch, and the AI is paused in that chat so the team answers; already rated; can't be rated now. **Owner alert** (PLAN §2I "≤2 → task for manager + owner alert"), for reviews from the page and WhatsApp alike: besides the high-priority task, each owner gets a bell notification (`review_unhappy`, opens Reviews). Reviews from WhatsApp show "by WhatsApp" in the list. |
| 65 | Phase 11: workflow messages by WhatsApp, and CASL on WhatsApp marketing | The workflow step "WhatsApp message" (#52, recorded only until now) **sends**: the salon's approved template for that message and the client's language (#55), to a client with a mobile who opted in to WhatsApp (Meta requires it, #56); for a marketing message (we-miss-you, birthday) also the consent rule of #44. Not sent, with the reason in the run log: no mobile, no WhatsApp opt-in, no consent, or no usable template. Logged and sent like the booking messages (dedupe `wf:<run>:<step>:whatsapp`). **CASL on WhatsApp**: a marketing message must name the salon with a mailing address and a phone, email or web address, and carry an unsubscribe mechanism (Act s.6(2); Electronic Commerce Protection Regulations SOR/2012-36 s.2(1), read on laws-lois.justice.gc.ca 2026-12-08). A WhatsApp template is fixed text approved by Meta: its footer is text only, at most 60 characters (…/templates/components), so the full details don't fit, and our email footer can't be appended. Regulations s.2(2): "If it is not practicable to include the information … and the unsubscribe mechanism … that information may be posted on a page on the World Wide Web that is readily accessible … by means of a link that is clearly and prominently set out in the message." So every **marketing** WhatsApp template is built with a footer "Sent by <salon>" (the footer words of #44, in the template's language) and a **URL button "Unsubscribe"** (at most two URL buttons; 25-character text; one variable at the end of the URL, with an example, per the components page) to `<booking site>/unsubscribe/{{1}}`; at send time the variable is the client's own unsubscribe token (#44), percent-encoded as the page asks. The unsubscribe page now also shows the salon's address and phone. A marketing template approved without that button (made before, or edited at Meta) is not used. The send-side JSON of a positional URL-button parameter (`{type: "button", sub_type: "url", index, parameters: [{type: "text", text}]}`) follows Meta's named example without `parameter_name`; the live check confirms it at go-live. Note: as #44 decided, the WhatsApp opt-in is also the client's express consent to WhatsApp offers, and an unsubscribe clears every opt-in, WhatsApp's included, so an unsubscribed client's booking messages go by text again; to revisit with the owner. MOCKED: Meta (CHANNELS_MODE=fake). |
| 66 | Phase 11: the rebooking reminder ("Rebooking nudges", §2I) | Pronto and the agent repo have no rebooking reminder; PLAN §5 gives each service `rebook_interval_days` ("drives rebook-due nudges and calls"), already editable as "Remind to rebook after (days)". A new workflow **trigger `client.rebook_due`**: a finished visit with a service that has an interval, that many days ago counted in the salon's local days, caught on any day of the week after (as a lapse, #45, so a scan missed while the server was down misses nobody), from 09:00 in the salon's zone. Left out: a client who has had that service again since, or has a booking ahead, or is deleted. One run per visit (`rebook:<appointment id>`), whatever number of its services are due; the run is about that visit, so its message can name the service and stylist. A new **message `rebook_due`** ("Time for your next {{service}} at {{salon}}?" / "…it's been {{days}} days since your {{service}} with {{staff}}…", words: first name, client name, salon, service, staff, days; six languages), **marketing** under CASL (it invites a purchase): consent, the salon's details and the unsubscribe link as for we-miss-you (#44), and on WhatsApp the marketing template parts of #65. It can only be sent by a rebooking workflow (it names the service): refused on `steps.N.event` otherwise. "Days" is now counted in the salon's calendar days for every workflow message (a visit at 18:00 four weeks ago is "28 days" on the 28th day, not 27). Every salon also gets a fourth ready-made workflow, switched off: **"Time to rebook"** (trigger above, send the reminder), named in its language. The database check on trigger types and `app_daily_workflows()` take the new trigger (migration `20261208001100_workflow_rebook_due`). For browser tests, `POST /dev/workflows/daily {at?}` runs the daily scan now or as at a time (404 in production). AI calls for rebooking (reason `rebook_due`, #52) can follow this trigger; they are placed from Phase 13. |
| 67 | Phase 11: package and membership reminders ("package expiry, membership renewal" nudges, §2I) | Two more workflow **triggers**, with "how many days before" (1 to 60, `triggerConfig.days`, 7 in the ready-made ones): **`client.package_expiring`**, a client's package (not refunded, client not deleted) that still has sessions left (`remaining[].left` > 0) and expires within that many of the salon's local days; **`client.membership_ending`**, an active membership period ending within that many days with no later active period of the same plan for the client (a renewal adds the next period, so a renewed membership isn't reminded; a cancelled one isn't either). Both are caught on any daily scan until the end itself, from 09:00 in the salon's zone, once per package or period (`package:<id>`, `membership:<id>`); runs are about the package or membership, and the run log names its client. Two **messages**, `package_expiring` ("Your {{package}} at {{salon}} ends on {{date}}" / "…you still have {{left}}…"; `left` is "2 sessions" / "1 session" in the client's language) and `membership_ending` ("Your {{plan}} membership at {{salon}} ends on {{date}}"), six languages, each only after its own trigger (refused on `steps.N.event` otherwise). **CASL** (read on laws-lois.justice.gc.ca): s.6(6)(d) takes a message that solely gives factual information about an ongoing subscription or membership, or the ongoing use of a product or service under one, out of the consent rule of s.6(1)(a) only; s.6(2) (identify the sender, contact details, an unsubscribe) still applies. So these **notices** need no consent and aren't marked Marketing, but carry the salon's details and the unsubscribe link (by email and text; on WhatsApp the footer and Unsubscribe button of #65, the template staying UTILITY), and are not sent to a client who unsubscribed (checked when the run sends and again when the message goes). Every salon gets two more ready-made workflows, off: "Package running out" and "Membership ending". The trigger check and `app_daily_workflows()` take the new triggers (migration `20261208001200_workflow_before_end`). The builder shows "Days before it ends" for them; the workflow card says "7 days before a package ends". The "Marketing" chip on a workflow card now follows the message's own marketing flag (it marked every message but the thank-you). |
| 68 | Phase 11: waitlist offers on WhatsApp ("waitlist slot offers (first to tap gets it)", §2I) | The waitlist (Phase 6) already holds a freed time for the client who has waited longest, for `WAITLIST_OFFER_HOURS` (2), passing it on when they say no or the hold runs out; until now nobody was told (MOCKED: the desk called). **Kept one client at a time**: offering the same time to several at once and letting the first tap win would break the oldest-first order the waitlist promises and leave the others with a "taken" message; within one offer the first answer wins, as before (the entry is locked and claimed, and a time booked meanwhile puts them back to waiting). New **message `waitlist_offer`** (not marketing: an answer to the client's own request; words: the visit's, plus `until`, the hold's end as a time of day; six languages), sent right after the offer pass commits, by the same channels as booking messages: WhatsApp when the client opted in and the salon's template is approved, else email plus a text (or Telegram/Viber). Its WhatsApp template (UTILITY) has two quick replies, "Book it" / "No thanks" (six languages, ≤25 characters); each carries `wl:yes|no:<entry>:<offered time, base-36 ms>`, so a tap on an older offer of the same entry can't take a newer one. A tap from the entry's own number (else ignored) books the time or passes it on through the desk's own `book`/`decline` (audit `via: whatsapp`, no user), and the client is answered in the chat: booked / already booked / no problem, still waiting / no longer held / just taken by someone else (six languages); a tap Meta sends twice is answered once. Once per offered time (`waitlist_offer:<entry>:<time>`). The Waitlist page's subtitle says clients are messaged. A call (the voice agent) stays Phase 13. |
| 69 | Phase 11: the owner and staff WhatsApp bot ("Owner/staff bot", §2I) | **Linking** copies Pronto's `lib/owner-chat-link.ts` rules (a chat becomes a team member's only through a one-time token from the dashboard, good for 15 minutes, single use, a compare-and-set so two chats racing for one token can't both win; never by a bare start), adapted to WhatsApp, which has no start parameter: Settings → Notifications gives an 8-character code (no 0/O/1/I/L) and a wa.me link that pre-fills "LINK <code>"; the member sends it from their own phone to the salon's number. Sending it is also their opt-in to the salon's messages, which Meta requires. Only a SHA-256 of the code is stored; a phone belongs to one member per salon (the latest to link it). New table `team_whatsapp` (one row per membership). **Commands** (Pronto's `/today` in its Telegram webhook, widened): today, tomorrow, done, late N (1–120), help, stop, in all six languages. They are answered as free text (the member has just written, so Meta's 24 hours are open) with the member's own permissions: someone who sees every diary gets the whole salon, a stylist only their own; done finishes their appointment that has begun (last 12 h) through the normal status change; late tells the client of their next appointment (begun up to 30 min ago or within 3 h) with the new client message "Running late" (all channels, editable) and puts a "staff_late" note in the owner's and managers' bell. Any other text from a linked phone, and anything from an unlinked one, goes on as an ordinary message. **What the bot starts** must be an approved template (Meta): the morning summary to owners and managers (08:00–11:00 local: today's count and first time, yesterday's finished, no-shows and sales), each stylist's schedule for tomorrow (18:00–21:00, only if they have appointments), and new online bookings; each member turns each off; a 15-minute job, once per day per member. Two new team messages, so 4 "To your team". |
| 70 | Phase 11: marketing broadcasts on WhatsApp ("Marketing broadcasts to segments with opt-in checks, 24h session-window rules, per-tenant messaging tier/quality tracking", §2I; cost tracking is its own item) | Read from Meta's docs on 2026-12-08 (developers.facebook.com/docs/whatsapp/messaging-limits, …/cloud-api/webhooks/reference/phone_number_quality_update, …/cloud-api/phone-numbers, …/pricing): outside the 24-hour customer service window (opened by the user's message) only templates may be sent; "you can only send messages to WhatsApp users who have opted in"; the messaging limit is the number of different users a business may deliver to outside a service window in a moving 24 hours, set per business portfolio, levels TIER_50, TIER_250 (where new portfolios start), TIER_2K, TIER_10K, TIER_100K, TIER_UNLIMITED (and TIER_NOT_SET); read it with `?fields=whatsapp_business_manager_messaging_limit` (`messaging_limit_tier` is deprecated) and from the `phone_number_quality_update` webhook (`max_daily_conversations_per_business`, else `current_limit`, which Meta is removing). **So:** campaigns get the WhatsApp channel. A WhatsApp campaign is sent only as **its own MARKETING template** (stored as `wa_templates` with event key `campaign:<id>`, named `campaign_<12 hex>_v<n>`), in the salon's language, with the "Sent by" footer and the client's Unsubscribe link (review log #65); "Send to Meta" on the campaign; it can be sent or scheduled only once approved, and a new text needs a new template (the old one at Meta is left unused). A template Meta pauses before a scheduled time puts the campaign back to draft (`template_off`). **Opt-in:** a client gets it only with their WhatsApp opt-in **and** marketing consent (CASL), checked when written and again at send. **Limit:** before each pass the number's quality and limit are read from Meta; a client who wrote in the last 24 hours takes no room; anyone already sent a template in the last 24 hours is counted once (all templates, ours included, so the count errs on the safe side); those over the limit wait, the campaign stays "sending", and each 10-minute pass sends more as room frees up. Quality and the limit show on Settings → Channels → WhatsApp ("Check with Meta") and in the campaign's audience line. **Not done, not found in the docs read:** Meta's per-user marketing frequency cap (its error code is not on those pages), so a message Meta refuses for it simply shows as failed; the page lists GREEN/UNKNOWN/NA for quality, so YELLOW/RED only colour the chip. |
| 71 | Phase 11: WhatsApp message costs ("cost tracking", §2I) | Read from Meta's docs on 2026-12-08 (developers.facebook.com/docs/whatsapp/pricing, …/cloud-api/webhooks/payloads/statuses, …/business-management-api/analytics#pricing-analytics, …/business-management-api/manage-whatsapp-business-accounts): Meta charges per **delivered** message, by category (marketing, utility, authentication, service) and the recipient's market; each status webhook may carry `pricing` (once, on sent or on delivered/read) with `pricing_model`, `type` (`regular` = charged; `free_customer_service`, `free_entry_point`, `free_group_customer_service` = free) and `category` (also marketing_lite, referral_conversion, authentication-international and the group_* ones; `billable` is deprecated); the WABA's `pricing_analytics` field (`.start().end().granularity(DAILY).metric_types(COST,VOLUME).dimensions(PRICING_CATEGORY,PRICING_TYPE)`) gives cost and volume per day, category and type "in your Messaging account's currency", the WABA's `currency` field. **So:** each priced status is kept once per message (`wa_message_costs`: our category, Meta's category and type, charged or free, linked to the notification or Inbox message it was; a repeat status changes nothing; an unknown category is logged and not counted, never guessed). Every hour (and on `POST /dev/whatsapp/pricing` in tests) each connected salon's charges for the last 3 UTC days are read again and kept per day, category and type (`wa_cost_days`; countries on one day add up; a day read again replaces its numbers). `GET /whatsapp/costs?days=30` (settings) and Settings → Channels → WhatsApp show messages charged and free, and what Meta charged, by category, in the account's currency. **Not done, on purpose:** our own price per message: rates differ by market and change, and Meta publishes them only as downloadable rate-card files, so the money shown is only what Meta reports. **Assumption:** the docs' examples give cost as a decimal (e.g. 0.0232) without saying major or minor units; it is read as major units of the currency. |
| 72 | Phase 11: WhatsApp catalog orders ("Catalog: sync products/services into the WhatsApp catalog; customers order retail products in chat → POS sale", §2I) | Read from Meta's docs on 2026-12-08 (developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/upload-inventory, …/catalogs/set-commerce-settings, …/catalogs/single-product-messages, …/catalogs/multi-product-messages, …/catalogs/catalog-messages, …/webhooks/reference/messages/order, …/ads-commerce/marketing-api/reference/product-catalog/items_batch, …/docs/marketing-api/reference/product-catalog): one catalog per WhatsApp account hierarchy, serving every number, **connected in WhatsApp Manager** (no API for that step was found); `POST /<PHONE_NUMBER_ID>/whatsapp_commerce_settings?is_catalog_visible=` (default false) and `?is_cart_enabled=` (default true); `POST /<CATALOG_ID>/items_batch` with `item_type: PRODUCT_ITEM`, `allow_upsert` and up to 5000 `requests` of `CREATE`/`UPDATE`/`DELETE` (under 3000 advised), each item needing id, title, description, availability, condition, brand, link, image and price written "9.99 USD", answered with `handles` and `validation_status` (errors per retailer id); an order arrives on the messages webhook as type `order` with `catalog_id`, `text` and `product_items` (`product_retailer_id`, `quantity`, `item_price`, `currency`); product and catalog messages can only be sent in existing chats and need no template. **So:** Settings → Channels → WhatsApp → "Sell in WhatsApp" takes the catalog ID; we check it with Meta (`GET /<CATALOG_ID>?fields=id,name`), make it visible with the cart on, and fill it: retail, active products with a price (retailer id `p_<id>`, "in stock" or "out of stock" by the branches' stock) and online-bookable services with a price (`s_<id>`, "available for order"), each linking to the booking page, in the salon's currency. Every hour, on "Sync now" and when set, only changed items are sent (we keep a hash of what Meta has) and items no longer sold are deleted; an item Meta refuses is listed with Meta's words and sent again next time. Meta needs a picture for every item: the item's own, else the salon's logo; an item with neither is listed ("needs a photo"), not sent. Removing the catalog deletes our items from it and hides it. **An order** is kept once per Meta message id (`wa_orders`), shown in the client's Inbox chat, and its products become an **open POS sale** for the client (found by their WhatsApp number, or added with source "whatsapp order") **at our own prices and taxes**; the client is answered (free text, in their language) with the lines and total, and a "Pay balance" link when the salon takes online payments, else "pay when you collect it". Services in the cart get the booking link instead (a service is booked, not bought); lines we don't sell any more are named; an order from another catalog, or with nothing we sell, makes no sale and is answered. The latest orders show on the card. **Assumptions, not found in the docs:** the unit of `item_price` (the example shows 30 and 7.99, the type says Integer), so it is kept for the record and never used for money; the response of `check_batch_request_status`, so a batch is judged by its immediate `validation_status` only. **Not done:** sending product or catalog messages from the bot's menu (clients open the catalog from the chat and the number's profile), and orders from a client whose number is hidden (username only): shown in the Inbox, no sale. |
| 73 | Phase 11: WhatsApp coexistence onboarding ("support coexistence onboarding (the app keeps working, history syncs, messages sent from the phone show up in the Inbox)", §2N) | Read from Meta's docs on 2026-12-08 (developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users, …/embedded-signup/implementation, …/webhooks/reference/smb_message_echoes, …/webhooks/reference/history, …/webhooks/reference/smb_app_state_sync, …/webhooks/reference/account_update): (1) **Signup**: a second button opens the same Embedded Signup with extras `{ setup: {}, featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" }`; Meta ends it with `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` and the account id only, so the number is the one `GET /<WABA>/phone_numbers` lists (more than one: refused, connect again). The number is already registered by the app: no `/register` call and no PIN of ours. `wa_accounts.coexistence` is set. (2) **Copy from the app**: right after connecting, `POST /<PHONE_NUMBER_ID>/smb_app_data` with `sync_type: "smb_app_state_sync"` (contacts) and then `"history"` (chats), each once and only within 24 hours of connecting (Meta's rule); Meta's `request_id`s, refusals and progress are kept in `wa_accounts.app_sync` and shown on the card, with **Ask again** while the 24 hours last. (3) **Webhooks** (one URL; numbers routed as before, account events by WABA): `smb_message_echoes` (what the salon sends from the app) join the chat as the salon's messages at their own time, not unread; an `edit` changes the words, a `revoke` shows "Deleted in the WhatsApp Business app"; the AI and menu are paused for that chat as when the team answers. `history` chunks are kept once per Meta message id at their own times, both sides, no unread counts and no answers, with Meta's delivery state as the tick; old client messages don't open the 24-hour reply window (it counts from the latest client message). Error 2593109 (sharing turned off in the app) shows as declined. `smb_app_state_sync` "add" with a number no client has makes a client (source `whatsapp_app`, no consent assumed), and links an existing chat with that number; "remove" and edits change no client. (4) **Offboarding** is only possible in the app (Meta has no API for it): `account_update` `PARTNER_REMOVED` (or `ACCOUNT_OFFBOARDED`) lets the number go as "Disconnect" does (keys dropped) and keeps Meta's `disconnection_info.reason`, which the card shows until the salon connects again; other account events change nothing. The card tells the salon where to disconnect in the app. Known limits, from Meta: messages sent from the app are free and don't open the 24-hour window; throughput is fixed at 20 messages a second; groups, disappearing and view-once messages, calls, broadcast lists and the app's catalog aren't shared with the API; copied media shows as a placeholder (Meta sends no file). Not checked against Meta itself: needs the Tech Provider app (CHANNELS_MODE=fake plays Meta, including refusing a second copy of the same kind). |
| 74 | Phase 12: order of the voice agent port | Read from the local clone of ai-agent-platform (commit 00bfc6a, 2026-07-02) on 2026-12-08. The voice tables already exist (Phase 1, §5.11: agents, phone_numbers, calls, outbound_calls, recordings, transcript segments, summaries, tool_executions, knowledge bases/documents/chunks, FAQs, memory facts, DND cache, usage) and `apps/voice` already runs in Docker (`infra/Dockerfile.node`, compose service `voice`). The modules to port and their size in the agent: `realtime` (2.5k lines: OpenAI Realtime connection, event processor, agent context, knowledge lookups), `media-stream` (1.2k: Twilio/Exotel audio over WebSocket, call sessions), `openai` (1k), `telephony` + `twilio` (1.8k: Twilio and Exotel providers, signatures), `voice` (3.1k: inbound routing, TwiML, numbers, call logs), `tool` (1.1k, framework already in `packages/ai-tools` since #62), `prompt-engine` (1.9k: layered prompts, templates, preview). Order, each step tested on its own with local stand-ins before the next: (1) the voice tools in `packages/ai-tools` next to the WhatsApp ones (find_client, reschedule, confirm, add_to_waitlist, record_feedback, send_whatsapp, take_message, transfer_call, end_call), through the same per-salon port so a call can only reach its own salon and caller; (2) the realtime core into `apps/voice` (OpenAI Realtime session, event handling, tool calls, barge-in) with a local OpenAI Realtime stand-in (`AI_MODE=fake`); (3) media streams and telephony (Twilio first, Exotel second; signature checks; inbound routing by the called number to the salon; warm transfer with `<Dial>`); (4) the prompt engine with salon templates per call reason in English and Hindi; (5) knowledge base kept in step with services, prices, hours and policies (pgvector embeddings, `knowledge_embeddings`); (6) the browser test call (the salon talks to its agent from Settings over WebSocket audio), end to end against the stand-ins. Dropped from the agent: auth, users, organizations, billing, payments, admin, its CRM (customers, leads, timeline, communication) and its Next.js dashboard; `organizationId` becomes `tenant_id` under the CRM's RLS (`withTenant`). Copied files keep the agent's origin noted at the top. |
| 75 | Phase 12: where a call's tools run | Decided 2026-12-08 while porting step 3. Booking a visit in the API is more than salon logic: it checks the online rules, makes or finds the client, takes a deposit, sends the confirmation by WhatsApp/SMS/email, syncs Google Calendar, tells open screens, and writes the audit log; that machinery (mail, queues, realtime, payments) lives only in `apps/api`. Moving it all into `packages/domain` would mean the voice service runs a second copy of it. So the voice tools run **in the API**, through the very code the WhatsApp bot uses (the booking tools' salon side is shared, `apps/api/src/modules/ai/salon-port.ts`), and the voice service calls them over an internal endpoint (`POST /api/v1/internal/voice/tools`, on the private network only: the public proxy answers 404 for `/api/v1/internal/*`, and the call carries `VOICE_INTERNAL_TOKEN`). The API, not the voice service, decides whose call it is: it reads the caller's number from the call row, so a tool can only reach that salon and that caller. What is pure salon logic (free times, time zones, taxes, deposits, recurrence, sale totals, message wording) is already in `packages/domain` and used by both. The tracker's "move salon logic into packages/domain" is read this way. |
| 76 | Phase 13: voice use cases and pages (decisions made while building; the full lists are in PROGRESS.md's Phase 13 entries) | Sources: the AI calling agent (outbound-call, campaign, call-summary, customer-memory modules) and this plan; the agent has no after-hours/overflow/no-answer routing, DND, calling window or concurrency above 1, so those follow §2B and the jobs table. **Inbound:** `phone_numbers.mode` decides: ai_always; after_hours (the AI outside the branch's hours and on closures, else `<Dial>` to forward_to); overflow and no_answer (`<Dial timeout action>` to forward_to, then the AI on busy, no-answer, failed or a missing DialCallStatus); forward_only never the AI. A forward to the called number or one of the salon's own numbers is a loop: dropped (the AI takes it) or, in forward_only, refused. Exotel numbers: ai_always only for now. A missed call from a known client: one AI callback 5 minutes later (at most one open per client) and one 'sorry we missed you' message per number per 30 minutes, at most 50 an hour per salon; strangers and withheld numbers get nothing. **Memory:** the agent's buildContext and personalised greeting; a household phone shared by several clients links no client and loads no memory (review #3: ask who it's for); past summaries go into the prompt as a marked data block. **Outbound:** Twilio Calls API with DetectMessageEnd answering-machine detection, timeout 30 s (Twilio's default; the agent used Enable/3 s, which cuts greetings off); a machine gets the agent's voicemail line and one WhatsApp. **Dialer (`voice.dial`, every minute):** per-salon concurrency `VOICE_TENANT_CONCURRENCY` (1–5, default 2); 09:00–21:00 in the salon's (or the booking's branch's) zone only, closed days allowed; DND and consent apply to promotional calls only (marketing reasons, and manual/lead calls from workflows; PACKAGE_EXPIRY respects unsubscribe); busy/no-answer retry +2 h up to max_attempts (3); every queued call is re-checked when dialled (booking still on, time off still there, hold still on, reason still allowed); an uncertain Twilio answer (timeout, 502/504) is never redialled blindly: a sweep reads the call back from Twilio. read_only salons get no outbound calls (to be confirmed). **After a call (`voice.post_call`):** transcript, one summary per call (the agent's prompt), memory facts (max 20), the client timeline, and a WhatsApp follow-up from fixed templates (no AI text sent to clients). **Workflows:** all 14 reasons, each allowed only under its triggers (`CALL_REASON_TRIGGERS`), checked when saved and when run; new trigger `appointment.no_show`; unanswered waitlist offers get one call 30 minutes into the hold (#68 stays one client at a time); unanswered WhatsApp reminders escalate to a call after the agent's `reminder_call_after_hours`. **Pages:** 'AI & Calls' (Calls, AI Agent, Phone numbers, Knowledge base with FAQs), the client Calls tab and 'Call with AI' (calls.trigger; one waiting call per client and reason). Calls need calls.listen (owner, manager, front desk; staff not yet); the rest settings.manage (ai.manage unused, to be confirmed). Only a live receptionist can answer a number; a receptionist answering one can't be paused or deleted. Not built: buying/porting numbers, PDF and website knowledge, voice minutes and token costs, the campaign dialer's own 'call' campaign channel (campaign calls are queued as outbound calls). |
| 77 | Phase 14: leads, tasks, team chat, activity, notifications and search (decisions made while building; the full lists are in PROGRESS.md's Phase 14 entries) | Sources: the theme's Deals, Tasks, Messages and Activity pages and command palette; the AI calling agent's lead module (phone normalisation, contact resolver, copied with headers); Meta's Graph API and Lead Ads webhook docs; MDN and RFC 8030/8291/8292 for web push. **Leads:** live under the crm module (no separate toggle); read needs clients.view, changes clients.edit (to be confirmed); default stages New, Contacted, Interested, Booked (won), Lost; converting matches a client by phone then email under advisory locks and never books anything; old phones are normalised on convert and by a one-time worker backfill. **Meta Lead Ads:** webhook at /api/v1/hooks/meta-leads with X-Hub-Signature-256 over the raw body; one Page belongs to one salon; connect checks debug_token (app id and scopes, exact live body to be confirmed) and the ADVERTISE task; permission and expired-token errors put the card in error and stop retries; with crm off a lead is not stored. **Tasks:** one assignee, statuses todo/doing/done; owners and managers see all, others see tasks assigned to or created by them (to be confirmed); due filters and the page use the salon's time zone; one due notice per task, due time and assignee. **Activity:** owners and managers only (settings.manage; to be confirmed); diffs never returned. **Search (⌘K):** at least 2 characters, prefix-only under 3; each group checks its own permission, module and own-scope. **Chat:** General per salon, DMs and named channels, gated by chat.use (every role); only active members with chat.use hear anything; author-only edit and delete; notices at most once per channel per person per 5 minutes; no replies, attachments, reactions or typing yet. **Notifications and web push:** one notifier writes bell rows in the caller's transaction and fans out after commit; push via web-push 3.6.7 (MPL-2.0, unmodified) to Google, Mozilla, Apple and Microsoft push hosts only; pushes carry no client details; a push is checked against its person and salon before every send; signing out ends that session's pushes; low stock sends one summary push per run. |
| 78 | Phase 15: dashboard, reports, call and WhatsApp analytics, exports (decisions made while building; the full lists are in PROGRESS.md's Phase 15 entries) | Sources: this plan (§2K, the Reports API row, the permissions row, `stats.rebuild`, acceptance #11), the theme's Home and Analytics pages, Phase 8's sales, register and commissions code, and the Phase 11–13 message and call tables. **Revenue** = sale lines and tips on the day a sale is paid in full, minus refunds on the day given; wallet top-ups and gift cards sold are not revenue (the visit they pay for is); "Money taken" (payments − refunds) is shown separately and equals the Z-report; one view `rpt_revenue` serves every report and the dashboard; tips carry no tax and stay out of before-tax revenue; refunds split before/after tax by a running total. **Reports:** revenue, services, products, staff (utilisation = union of booked intervals over merged shifts; monthly targets split by running total; attainment counts only stylists with a target), clients (lifetime block from a nightly materialised view in schema `rpt`, read through tenant-filtered functions, flagged stale after 36 h), retention, no-shows, leads (funnel by current stage, removed-stage row, lost outside the funnel), campaigns (salon-wide; revenue per message, as no sending cost is stored; to be confirmed), CSAT, commissions and Z-report (Phase 8 code reused). Local from/to in the salon's zone, at most 366 days; reports.all (commissions also reports.own); module off = 403 MODULE_DISABLED. **Calls:** browser test and deleted calls excluded; answered = inbound answered by a person or the AI (machine-answered = missed); outbound reach separate; AI-booked = successful book_appointment runs matched by reference, once per appointment; AI revenue = the visit's service and product lines before tax. **WhatsApp:** sent = sent/delivered/read or failed after Meta took it; local failures shown as not sent; a delivered/read status also sets sent_at; bookings split into AI, booking form and staff-entered; cost only as Meta reports it. **Home:** every card on real data or removed; money needs reports.all and POS; staff see their own day. **Export:** CSV (BOM, CRLF, formula-like text guarded, plain numbers left plain) and XLSX (typed cells). **Running:** reports on their own database pool (30 s, 5 connections); `stats.rebuild` nightly at 03:15 UTC (hour to be confirmed), one refresh at a time, rebuild limited to the current salon. |

Progress is tracked in **`PHASE_TRACKER.xlsx`**. Tick a phase's *Done* box when its definition of done is met.
