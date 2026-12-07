# Build progress

## Morning summary
- Phases approved: **0 (Foundation), 1 (Database), 2 (Auth & tenancy), 3 (Web foundation)**
- Current phase: **4 — Setup modules** (just started)
- Tests: 378 unit/integration (88 database tests on real Postgres, 112 API tests, 27 web unit tests) + 72 E2E, all green
- Mocked (needs your accounts/keys):
  - **Email sending (Resend)**: mails are captured locally (open http://localhost:4000/api/v1/dev/mail). Needs a Resend API key + a sending domain.
  - **Sign in with Google**: tested against a fake Google server. Needs a Google OAuth client id/secret (redirect URI in README).
- Needs your decision:
  - **pgvector for local Postgres 16.** Homebrew's pgvector only ships for Postgres 18/19, and building it from source into your
    Postgres 16 was blocked by the permission system (it changes files outside the project). Only the AI agent's
    `knowledge_embeddings` table needs it; that table moves to Phase 12. Options: allow the source build, or upgrade local Postgres to 18.
    (The unused Homebrew `pgvector` bottle is installed; `brew uninstall pgvector` removes it.)
  - **Plan prices.** PLAN.md names the tiers (Free trial / Starter / Pro / Enterprise) but not prices or limits, so no plans are seeded.
    Billing (Phase 13) needs them from you.
- Heads-up: `PHASE_TRACKER.xlsx` looked open in Excel (lock file present) when I ticked it. If Excel saves over it, the ticks are lost;
  close it without saving and reopen to see them.

## Environment notes (2026-12-07)
- Node 22.23, npm 10.9, corepack (pnpm via corepack), git 2.54, Postgres 16 + Redis 8 (Homebrew, running).
- **Docker not installed**: local dev uses native Postgres/Redis; Docker files are written but not run.
- **pgvector**: not available for local Postgres 16 (see Stuck above). CI's pgvector/pgvector:pg16 image has it.
- Disk: ~2.9 GB free at start; you freed space, ~6 GB free after Phase 0 installs. The supervisor pauses below 1.5 GB.

## Log
- 2026-12-07: Supervisor set up (every 15 min). Phase 0 started.
- 2026-12-07: Phase 2 (Auth & tenancy) approved; Phase 3 (Web foundation) started.
- 2026-12-07: Phase 3 checkpoint (local commit, not pushed): `GET/PATCH /onboarding`, Socket.IO server with Redis adapter, session carries salon settings. 112 API + 103 shared tests green.
- 2026-12-07: Phase 3 checkpoint (local commit, not pushed): web app on path routing (React Router 7) behind sign-in. Auth pages, salon/onboarding gates, setup wizard, i18n in 5 languages, TanStack Query, Socket.IO client, permission- and module-aware nav, TS lint for web. Phase 0 browser tests now sign in first and use path URLs (`/contacts`, not `#/contacts`), because the dashboard is no longer public; old `#/` links still redirect. A fast reload could lose the rotated refresh cookie and sign the user out: refresh now uses `keepalive` and retries the API's 409 race answer with back-off. Still to do: seed data removal, Phase 3 E2E, SPA fallback in Caddy.
- 2026-12-07: Phase 3 E2E added (18 tests: deep-link sign-in and return, open-redirect guard, wrong password, show/hide password, two-step sign-in, forgot and full reset with reuse refused, invalid invite, language switch remembered, register validation and duplicate email, five-step wizard with bad phone and saved values checked against the API, `?step=` skip refused, `#/` redirect, unknown address, signed-in redirect off sign-in pages, live sign-out, staff blocked from Automations). Full suite 70 green, Phase 3 specs 3 runs in a row. Bugs they caught: the reset email links to `/reset-password` but the app only had `/reset`; first-time visitors were told their session had ended. Static images now serve `index.html` for unknown paths (`infra/Caddyfile.static`, not run locally: no Docker or Caddy on this Mac). Still to do: replace the theme's demo data with empty states.
- 2026-12-07: Phase 3 (Web foundation) approved; Phase 4 (Setup modules) started.
- 2026-12-07: Phase 4 survey. Every table already exists (setup.prisma: branches, business hours, closures, booking settings, tax rates, tenant settings; staff.prisma: staff, shifts, time off, service categories, services, staff_services, resources, service_resources). Sources to copy: Pronto's settings tabs and business-hours/break migrations for rules and UI flow, Pronto's `api/business/logo` route for upload checks, the agent repo's `storage` module for the R2 client (built against a local fake: MOCKED until an R2 bucket and keys exist). Next: API routes per module with the cross-salon 404 helper, then the Settings panels.
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): API for branches (`/branches`, `PUT /branches/:id/hours`), closures, booking settings and tax rates. Whole salon can read; changing needs `settings.manage`; every change audited and announced live (`settings.changed`). Rules: one main branch, always open, can't be removed or demoted (promote another instead); a new branch copies the main branch's hours; removing a branch removes its closures; closures are salon-wide or per branch, at most 366 days counting both ends, real dates only (leap days checked); removing a tax rate unlinks services and products. Concurrent "make default" changes queue on a per-salon lock (the first test run hit a 500 from the one-main-branch index, and tax rates could end with two defaults). Booking-policy limits are my choice, since PLAN and Pronto don't set them: slot interval 5/10/15/20/30/45/60 min, notice up to 7 days, booking ahead 1–730 days, cancel/reschedule window up to 720 h, percent deposit 0–100. New shared `expectIsolated` test helper for the cross-salon 404 rule. Tests: API 130, shared 137. Next: staff, shifts, time off, services, resources; logo upload; Settings panels.
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): service menu API: `/service-categories`, `/services` (with `PATCH /services/reorder`), `/resources`. Services carry duration, before/after buffers, price type (fixed / from / free, where free is always 0), tax rate (the salon default unless set), colour, group capacity, online booking on/off, per-service deposit override (same rules as the booking policy), GST SAC code (6 digits, as in PLAN's example 999721), rebook reminder interval, and the rooms/chairs/machines they need. Category names are unique per salon ignoring case (simultaneous creates queue on a lock: one wins, the rest get 409). Removing a category keeps its services; removing a resource unlinks it; removed services leave the menu but stay in history. Links to another salon's category, tax rate or resource are 404. Tests: API 143, shared 141. Next: staff (shifts, time off, services they do), logo upload, Settings panels.
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): staff API: `/staff` profiles (title, contact, colour, bio, home branch or none, bookable/active, sort), `PUT /staff/:id/shifts` (split shifts, one break inside each shift, seasonal rotas via valid-from/to; overlapping shifts on the same weekday and dates refused, touching ends allowed), `PUT /staff/:id/services` (the services they do, with their own price/duration), `/staff/:id/time-off` (times must carry a time zone, end after start, at most 366 days; editing one end is checked against the stored other end). A profile can be linked to one team login (one login per profile; simultaneous links: one wins, the rest get 409); removing the profile unlinks the login. Everyone in the salon sees the team; commission rates only show to owners and managers. My choices (no source in PLAN or Pronto): commission is hidden from staff and receptionists; time off added by a manager counts as approved. Fixed a test-harness flake (not a product bug): parallel test workers could generate the same email or fake client IP in the same millisecond, giving a rare 401 on a fresh signup; test emails and IPs now carry the worker identity (10 clean runs in a row afterwards). Tests: API 156, shared 148. Next: logo upload, Settings panels, Phase 4 E2E.
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): salon logo upload. `POST /business/logo` (one file in the `logo` field, as in Pronto) and `DELETE /business/logo`, owners and managers only. Rules from Pronto's logo route: at most 2 MB, a new file name per upload, the old file removed only after the new one is saved (a failed cleanup never fails the upload). The file type is read from the file's own bytes, not the browser's label: PNG, JPG and WebP. SVG is left out on purpose (Pronto allows it): an SVG can carry script and ours are served from our own domain. Simultaneous uploads queue per salon, so the salon always ends with one logo and one file; a salon can only ever remove files under its own folder. Storage follows the agent repo's storage module: the same provider contract, its S3 client copied for R2, and a local-folder provider served at `/api/v1/files` (images only, `nosniff`, sandboxed, no path tricks). `STORAGE_DRIVER=local|r2` in `.env.example`. MOCKED: R2 storage (needs an R2 bucket + keys); uploads go to the local folder until then. Tests: API 167 (6 logo integration, 5 storage unit), three clean full runs. Next: business details + brand colour in Settings, the Settings panels, Phase 4 E2E.
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): `GET /business` (whole salon) and `PATCH /business` (owners and managers) for Settings → Business: name, type, phone, address, city, country, currency, time zone, language, brand colour (null = the theme's own accent), plus the logo URL and booking slug (read-only). Same rules as the wizard's business step: phone/address/city live on the main branch, the main branch follows the salon's time zone and keeps the salon's name until it is renamed. My choice: a new business type in Settings does not reset the enabled modules (the wizard does), because Settings → Modules owns them. Every change is audited with a field-by-field before/after and announced live (`tenant.updated`). Tests: API 170, shared 149. Next: the Settings panels in the web app (brand colour → accent), Phase 4 E2E.
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): first Settings panel in the web app, Settings → Business (`/settings/business`), in the theme's settings layout: details form (same fields and checks as the setup wizard, field errors from the server shown on the field, Reset, values update live when someone else saves unless you are mid-edit), logo card (upload, replace, remove, preview; type and size checked in the browser for a quick answer and again by the server from the file's bytes), brand colour (the wizard's swatches plus any colour; the custom picker saves once it rests, not on every drag step). Brand colour → accent was already wired in Phase 3 (`data-accent="brand"`, a member's own Appearance accent wins); it now changes at once on every open page of the salon. Staff and receptionists see the panel read-only. The `api()` client now sends file uploads (FormData) as is. New strings in all 5 languages. E2E (new `e2e/phase-4`): details with a bad phone then a good save surviving reload, Reset; logo upload/remove plus wrong type, over 2 MB and a text file named .png; brand colour reaching a second open page live and going back to the theme default; staff read-only. E2E uploads go to `test-results/e2e-uploads`. Next: Branches & hours, Closures, Booking policy, Tax, Services, Resources, Staff panels.
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): Settings → Branches & hours (`/settings/branches`): branch picker with Main/Closed tags, add a branch (name, city, time zone; it starts with the main branch's hours, as the API does), branch details (name, phone, address, city, time zone, open for bookings: always on for the main branch), make main, remove with a confirmation (not offered for the main branch), weekly hours with breaks and "copy Monday", and holidays & closures (upcoming only, single day or range, this branch or every branch; salon-wide ones show on every branch). Read-only for staff and receptionists. The weekly-hours editor is now one shared component used by both the setup wizard and this panel. New strings in all 5 languages. E2E: add/make main/remove branch, hours errors (closing before opening, break outside hours) then a good week surviving reload, closures (range ending before it starts refused, salon-wide visible on the other branch, remove), staff read-only. Next: Booking policy, Tax, Services & categories, Resources, Staff panels.
- 2026-12-07: Fix (found by the full E2E run, not a test change): Phase 0's "corrupted saved preferences" test failed once with a 409 refresh race in the console. Under the full parallel run, a sign-in refresh interrupted by a reload took over a second to land, and the next page stopped waiting for it after 1 s and raced it. The client now waits up to 3 s for an interrupted refresh from another page (it still goes ahead the moment that refresh marks itself done). Accepting the old token on the server instead was ruled out: both pages share one cookie jar, so whichever answer landed last would win and could end the session. New unit test for "stops waiting as soon as the other page is done".
- 2026-12-07: Phase 4 checkpoint (local commit, not pushed): Settings → Booking policy (`/settings/booking`): slot interval, how far ahead, when booking closes (entered in minutes, hours or days; stored in minutes), cancel and reschedule windows, auto-confirm, "any available stylist", waitlist, phone check, deposit (none, percent, fixed amount in the salon's currency, full price) and booking terms; one Save for the whole policy, Reset, errors on the field they belong to. Settings → Tax (`/settings/tax`): rates with Default and included/added-on-top tags, add (refuses non-numbers and over 100 %), edit in place, make default (only one at a time), remove with a warning that services and products using it lose their tax until another is picked. Both read-only for staff and receptionists; all strings in 5 languages. E2E: booking policy errors then save + reload + Reset, fixed vs full deposit, tax add/refuse/default/edit/remove, staff read-only on both. Next: Services & categories, Resources, Staff panels.

## Phase 0 — APPROVED 2026-12-07
- Monorepo: pnpm 12 + Turborepo; apps: web (theme), booking, api, voice, worker; package: server-kit.
- `pnpm verify` green from a clean build: lint (0 warnings), typecheck, 61 jest tests
  (server-kit 27, api 13, voice 13, worker 8) against real Postgres + Redis, production build, 39 Playwright tests.
- Edge cases covered: dependency down → /ready 503 while /health stays 200; hanging checks time out; CORS allow-list;
  request-id injection; malformed JSON; oversized body; bad env lists every error; port bounds; Redis URL parsing (TLS, credentials);
  bad BullMQ job fails without killing the worker; 12 deep-linked pages with zero console errors; unknown route fallback;
  back/forward; ⌘K palette; corrupted saved prefs; mobile no horizontal scroll; booking slug validation.
- Decisions: jest (not vitest) for the NestJS packages so the agent's ~150 spec files port unchanged; `jest.base.cjs` compiles
  two ESM-only deps (path-to-regexp, cookie). E2E servers use ports 4173/4174 so they never clash with dev servers.
- Not run locally: Docker compose (Docker not installed). The CI workflow will exercise the build on GitHub.
- Your own theme dev server is still running from `Downloads/Dashboard 26` on port 5174; I left it alone.

## Phase 3 — APPROVED 2026-12-07 06:20
- The dashboard now sits behind sign-in, on normal addresses (`/contacts`; old `#/contacts` links redirect). Gates: signed out goes to
  `/login` and comes back afterwards; no salon goes to "create your salon"; owners and managers finish the 5-step setup wizard first
  (business, hours with breaks, services and prices, team invites, branding colour). Staff never see the wizard.
- Pages in the theme's style: sign in (with two-step codes), register, forgot/reset password, confirm email, accept invite, Google callback.
  Navigation hides pages your role or your salon's modules don't allow, and the page itself says "no access" if opened by link.
- API client: access token in memory only; refreshes a minute before expiry and once on a 401; survives reloads mid-refresh (keepalive)
  and waits for another tab's refresh instead of racing it. Five UI languages (en, hi, es, pt, it), remembered per device; the profile
  language applies until you pick one. Live updates over Socket.IO: salon changes refresh the page's data; a session ended elsewhere signs
  the page out at once. Your brand colour becomes the dashboard accent.
- The theme's sample data is gone: a new salon starts empty (lists show empty states; charts and figures read 0 until the reports phase).
  The theme's product name is replaced by "Salon CRM". Fake behaviours removed: random "live" numbers, bot replies in chat and inbox.
- Tests: 27 new web unit tests (redirect guard, API client: refresh sharing, race retries, expiry, errors) + 19 new E2E
  (see the log above, plus "every page renders for an empty salon with no errors, NaN or sample data"). Full `pnpm verify` green.
- Bugs the new tests caught and fixed: reset emails linked to a page that didn't exist; first-time visitors were told their session
  ended; a fast reload could sign you out; divisions by zero showed `NaN%` on empty charts.
- Changed old tests (not weakened): Phase 0 browser tests now sign in first and use path URLs, because the dashboard is no longer public.
- Not run locally: the static container's Caddy config (no Docker/Caddy here).
- Mocked: unchanged (email via Resend, Google sign-in).

## Phase 2 — APPROVED 2026-12-07
- Accounts: sign-up (creates the salon on a 14-day trial with the business-type preset: modules, starter services priced 0, hours, tax),
  login, refresh, logout, "sign out other devices", email verification, forgot/reset password, TOTP two-factor (authenticator apps),
  Sign in with Google (PKCE; links to an existing account only when Google says the email is verified).
- Sessions: 15-minute access tokens + rotating refresh cookie (httpOnly, SameSite=Strict, scoped to /api/v1/auth); replaying an old refresh
  cookie ends the whole session family; a 10 s grace covers two tabs refreshing at once. Passwords: argon2id. TOTP secrets: AES-256-GCM.
- Teams: invite by email (owner/manager/receptionist/staff), accept as a new or existing account, change role/status, remove; a salon always
  keeps an active owner; nobody edits themselves. Permission matrix from PLAN §7 with per-member grant/revoke; a global guard checks permission,
  module and salon status (suspended → 402, read-only blocks writes). Multi-salon users switch salons; owners can open more salons (max 20).
- Audit log for sign-ins, password/2FA changes, team changes. Brute-force limits in Redis (login per email+IP and per IP, 2FA, forgot, resend,
  register, invites), now with a `Retry-After` header.
- Tests: 99 API integration tests (incl. cross-salon access attempts on every team route, token tampering, rate limits, Google flow against a fake
  provider, open-redirect attempts) + 14 new E2E against the production build. Full `pnpm verify` green.
- Built from your agent repo's auth module (limiter, token handling) and the reference app (email layout, business presets).
  Email templates live in `apps/api/src/modules/mail` for now; they move to a shared templates package when WhatsApp templates arrive.

## Phase 1 — APPROVED 2026-12-07
- `packages/db` (@salon/db): 114 tables / 50 enums from `scripts/schema-spec.txt` (generator → Prisma multi-file schema), two migrations
  (`init`, `security`), `withTenant()` / `withUser()` / `TenantDb`, tenant lookups, `pgErrorCode()`, demo seed (Glow Studio, Bengaluru/INR/GST and
  Urban Edge Barbers, Toronto/CAD/HST; 3 users incl. one in both salons).
- Isolation: forced RLS on every tenant table (98 + tenants, memberships, audit_logs), tenant FK on every tenant_id, 127 composite (tenant_id, x) FKs,
  SECURITY DEFINER lookups owned by app_admin. `app_secure_all()` re-applies all of it; every new migration must end with it.
- Rules in the database: no double booking (exclusion constraint incl. buffers; group-capacity trigger), gap-free counters and GST invoice numbers
  per device per financial year, stock levels from the ledger, client stats recomputed from paid sales, sanity CHECKs, soft-delete-aware uniques.
- Tests: 85 db tests (meta-checks that fail if a future table skips RLS/FKs; every-table cross-tenant leak scan for both tenants; read/update/delete/
  insert/move across tenants; composite FK even for admin; pooled-connection leak; 20 parallel mixed-tenant transactions; injection-shaped tenant
  ids; lookups incl. soft-deleted/unverified/malformed; tenant delete cascades fully; 12 concurrent bookings → 1; group capacity under concurrency;
  buffers; cancel/no-show/soft-delete free the slot; Toronto DST; 40 concurrent counters; rollback doesn't burn numbers; FY boundaries + leap day;
  refunds/reassign/delete update client stats; Hindi + emoji names; money rounding). Full `pnpm verify` green incl. all Phase 0 E2E.
- Bugs the tests caught and fixed: timestamps shifted by the server's time zone through the Prisma pg adapter (now pinned to UTC);
  the slug format CHECK was case-insensitive on citext; tenant deletion could fail on RESTRICT FKs; group services blocked by the exclusion constraint.
- Following your "never guess" note: client-stats recompute, per-salon unique phone, blank-SKU rule and group capacity follow the reference app's
  migrations; the Prisma adapter setup follows your agent repo's PrismaService. The theme's seed data is generic B2B CRM data, so salon demo data is new.
- Not done here (by design): `knowledge_embeddings` (pgvector, Phase 12); plan rows (prices needed). No E2E added: this phase has no screens.
