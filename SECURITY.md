# Security checklist (Phase 17)

The security pass for launch (PLAN.md §2 security line, Phase 17; review log #26–#28, #79–#81). Each item links to the
code that does it and the test that proves it. "Accepted" means a known limit with the reason; "to be confirmed" means
it needs a real account or a decision before launch.

## 1. Rate limits

All counters live in Redis (`bf:<scope>:<id>`, [BruteForceService](apps/api/src/common/brute-force.service.ts)).
Over the limit is `429 RATE_LIMITED` with `Retry-After`. An IPv6 client is counted per /64 network and an
IPv4-mapped address (`::ffff:1.2.3.4` and its hex form `::ffff:102:304`) as its IPv4
([common/ip.ts](apps/api/src/common/ip.ts)), so rotating addresses inside one customer's network doesn't reset a limit.
Check and count are one atomic Lua step (brute-force.service.ts `consume`): refuse when the key is at the limit,
else INCR, and EXPIRE when the key has no TTL. So N parallel requests can't all read "under the limit" (Phase 17 QA),
a refused retry doesn't push the window out, and a key can never lose its TTL and lock someone out for good (the voice
flood cap does the same). Passwords and 2FA codes are counted before they are checked (at most `max` guesses are ever
checked, however many arrive at once); a correct one clears or gives back its count, as before. Several limits on one
request are all-or-none (`consumeAll`). `HEAD` counts as `GET`.

The address is the TCP peer unless the peer is a trusted proxy: loopback and private ranges by default, or
`TRUSTED_PROXIES` (packages/server-kit/src/http.ts; api and voice). A client's own X-Forwarded-For is ignored.

| What | Limit | Where | Test |
|---|---|---|---|
| Sign-in | 5 per account / 15 min, 50 per address / 15 min | `LIMITS` in brute-force.service.ts, auth.service.ts | apps/api/test/auth.spec.ts |
| 2FA code | 5 / 15 min | `LIMITS.mfa` | apps/api/test/auth.spec.ts |
| Sign-up | 10 per address / hour (per /64) | auth.service.ts `register` | apps/api/test/security-pass.spec.ts ("rotating addresses inside one /64") |
| Forgot password, verify resend | 3 per email / hour, 20 per address / hour; 5 / hour | auth.service.ts | apps/api/test/auth.spec.ts |
| Team invitations | 50 per salon / day | team.service.ts | apps/api/test/team.spec.ts |
| Booking codes (SMS pumping) | 3 per phone per salon / 10 min, 6 per phone / hour, 10 per address / hour, 300 per salon / day | `OTP_LIMITS`, [verification.service.ts](apps/api/src/modules/public/verification.service.ts) | apps/api/test/public-booking.spec.ts |
| Public booking, manage, waitlist, reviews | 20 / 60 / 10 per address / 10 min; reviews 60 / 10 | public.service.ts, reviews.service.ts | apps/api/test/public-booking.spec.ts |
| Code request and sign-up before the bot check | the per-address limit runs first, so a flood never reaches the captcha provider | verification.service.ts `countCodeRequest`, auth.service.ts `register` | captcha.spec.ts ("limit before captcha") |
| Phone and WhatsApp bookings | 20 per phone / 10 min | public.service.ts | apps/api/test/voice-tools.spec.ts |
| Platform admin | 300 per admin / min; impersonation 20 / hour | [admin.guard.ts](apps/api/src/modules/admin/admin.guard.ts) | apps/api/test/admin.spec.ts |
| Custom-domain checks, TLS ask | 20 per salon / 10 min; 600 per address / min | domains.service.ts | apps/api/test/domains.spec.ts |
| Test WhatsApp through Twilio (Phase 18E) | 10 per salon / hour | `wa-twilio-test` in rate-limit.guard.ts | apps/api/test/phase18-whatsapp-twilio.spec.ts |
| Salon email sender: save (`PUT /channels/email`, signs in to the SMTP server or checks the Resend key) | 10 per salon / hour | `email-sender` in rate-limit.guard.ts | apps/api/test/phase18-review-fixes.spec.ts |
| Salon email sender: test email (`POST /channels/email/test`) | 10 per salon / hour | `email-sender-test` in rate-limit.guard.ts | apps/api/test/phase18-review-fixes.spec.ts |
| Own Twilio for calls: save (`PUT /channels/voice`, checks the keys with Twilio) | 10 per salon / hour | `voice-account` in rate-limit.guard.ts | apps/api/test/phase18-review-fixes.spec.ts |
| WhatsApp through Twilio: connect (`PUT /whatsapp/twilio`, checks the keys with Twilio) | 10 per salon / hour | `wa-twilio-connect` in rate-limit.guard.ts | apps/api/test/phase18-review-fixes.spec.ts |
| WhatsApp with the salon's own Meta app: connect (`POST /whatsapp/own-app`, checks the token with Meta) | 10 per salon / hour | `wa-own-app` in rate-limit.guard.ts | apps/api/test/phase18-review-fixes.spec.ts |
| **Inbound webhooks** (new) | 6000 / min per address, route and salon/channel in the path, and 12000 / min per address and route whatever the path says (so rotating the salon id doesn't give a fresh bucket); both to be confirmed | [rate-limit.guard.ts](apps/api/src/common/rate-limit.guard.ts) | security-pass.spec.ts |
| **Voice: a call is ringing** (new) | 600 per address (IPv6 /64) per provider / min, before the signature check (to be confirmed) | apps/voice/src/calls/incoming-call.controller.ts | apps/voice/test/flood-cap.spec.ts |
| **Booking page reads** (new) | 600 per address / min, one counter for the salon page, availability and its published reviews (reviews at this cap: to be confirmed); a review link's page keeps 60 / 10 min | rate-limit.guard.ts, reviews.service.ts | security-pass.spec.ts |
| **Receptionist test call** (new) | 10 per salon / hour | rate-limit.guard.ts | security-pass.spec.ts |
| **Whole-salon export** (new) | 3 accepted per salon / day, counted after the owner's proof (wrong proofs count toward the 5-per-15-min proof lock instead) | tenant-data.service.ts `startExport` | security-pass.spec.ts |
| **Reports** (new) | 600 per salon / min; as a CSV/XLSX file 60 per salon / 10 min | rate-limit.guard.ts | security-pass.spec.ts |
| **Exports, imports** (new) | client export 10 per salon / hour; inventory export 30 / 10 min; imports 30 / 10 min | rate-limit.guard.ts | security-pass.spec.ts |
| **AI knowledge sources** (Phase 18D) | document uploads 60 per salon / hour; website imports and refreshes 20 per salon / hour | rate-limit.guard.ts | security-pass.spec.ts |

The global guard (`RateLimitGuard`, registered after `AuthGuard` in app.module.ts) matches route templates; a test
checks every pattern in `ROUTE_LIMITS` matches a real route, so a typo can't leave a family unlimited.

Webhook keys: the address alone would let one provider's shared senders (Meta, Twilio) fill one salon's bucket for
every salon; the route and its salon/channel alone would let anyone fill a salon's bucket. So the key is all three
(`ip|route|params`), and the signature check stays the real gate.

**Redis down.** Reads that only protect capacity fail open: booking page reads, published reviews, a review link's page, reports (a warning
in the log and `rate_limit_fail_open_total{scope}` on /metrics). Everything that protects an account, money or a
phone number fails closed (5xx): sign-in, 2FA, sign-up, booking codes, bookings, webhooks, exports and imports. Test:
security-pass.spec.ts ("Redis down").

Accepted (Phase 17 QA): signed-in routes need Redis anyway (sessions, the impersonation and token checks), so with
Redis down `/reports` answers 500 whatever its own limit says. Only the public pages (salon page, free times, published
reviews, a review link's page) stay up while Redis is down.

## 2. Security headers and CSP

- **API**: helmet defaults (nosniff, `X-Frame-Options: SAMEORIGIN`, CSP `default-src 'self'`, HSTS, no
  `X-Powered-By`), [packages/server-kit/src/http.ts](packages/server-kit/src/http.ts). Test: security-pass.spec.ts.
- **Dashboard (app.)** and **booking site (book., custom domains)**: CSP in [infra/Caddyfile.prod](infra/Caddyfile.prod)
  snippets `csp_web` and `csp_booking`.
  - No inline scripts allowed, except the dashboard's one theme script (stops a flash of the wrong theme), allowed by its
    sha256. A test recomputes the hash from apps/web/index.html, so changing that script without updating Caddy fails.
  - Allowed hosts: Turnstile (challenges.cloudflare.com), hCaptcha (hcaptcha.com, *.hcaptcha.com), Facebook SDK for
    WhatsApp sign-up (dashboard only), Sentry, the API (https and, on the dashboard, `wss://api.` for live updates) and
    voice hosts; `{$CSP_CONNECT_EXTRA}` adds more. No Stripe.js: payments go to Stripe's hosted pages, so js.stripe.com
    is not allowed (a test fails if it comes back).
  - Dashboard: `frame-ancestors 'none'` and `X-Frame-Options: DENY`. Booking site: `frame-ancestors *`, because salons
    embed the booking widget in their own websites, except the manage, review and unsubscribe links (`/manage*`,
    `/review*`, `/unsubscribe*`): `frame-ancestors 'none'` and `X-Frame-Options: DENY` (each acts with a secret link;
    no clickjacking).
  - Caddy is not run by the tests (not installed here): the test reads the Caddyfile. To be confirmed with
    `caddy validate` on the server.
  - Test: security-pass.spec.ts ("security headers").

## 3. Secrets at rest

Encrypted with `ENCRYPTION_KEY` (AES-256-GCM, [common/crypto.ts](apps/api/src/common/crypto.ts)) or stored only as a
hash. A database test fails if a new column named like a secret, token or password is neither `_enc` nor `_hash`
([packages/db/test/security-pass.spec.ts](packages/db/test/security-pass.spec.ts)).

| Column | How |
|---|---|
| channel_accounts.config_enc (Phase 18B: also a salon's SMTP password or Resend key), integrations.config_enc, wa_accounts.access_token_enc, wa_accounts.flow_key_enc, wa_accounts.own_app_enc (Phase 18C: a salon's own Meta app secret and its webhook verify token), staff.gcal_refresh_token_enc, users.totp_secret_enc | encrypted |
| webhooks_out.secret_enc | encrypted (Phase 17: renamed from plaintext `secret`; nothing writes it yet; the migration stops if the table has rows) |
| users.password_hash | argon2id |
| api_keys, auth_tokens, refresh_tokens, invitations, appointments.manage_token, staff.ics_token, staff.gcal_channel_token, team_whatsapp.code | sha-256 hash |
| channel_accounts.webhook_secret | dropped in Phase 17 (unused; the secret lives in config_enc) |
| push_subscriptions.keys | accepted: the browser's public key and auth secret, needed in clear to encrypt Web Push |
| gift_cards.code | accepted, to be confirmed: the code is a bearer value printed on the card; hashing needs a show-once screen |

Migration: packages/db/prisma/migrations/20261212000700_security_pass/migration.sql. A test checks that every value in
every `*_enc` column has encrypt()'s shape (base64 of iv 12 | tag 16 | ciphertext), so plaintext in one fails
(apps/api/test/security-pass.spec.ts, packages/db/test/security-pass.spec.ts).

**Uploads:** presigned (browser-to-bucket) uploads are not built. Every upload goes through the API, which checks the
type and size and writes to the bucket; the browser only reads public files or signed links.

## 4. Inbound webhooks verify their signature

Every webhook refuses an unsigned or wrongly signed request before doing anything. Tests send bad signatures.

| Webhook | Check | Test |
|---|---|---|
| Stripe, Razorpay (deposits, SaaS billing) | `Stripe-Signature` (with tolerance), `X-Razorpay-Signature` HMAC; modules/payments/providers.ts, modules/billing/providers.ts | payments.unit.spec.ts, billing-webhooks.spec.ts |
| WhatsApp (messages, Flows) | `X-Hub-Signature-256` HMAC of the raw body; Flow requests also decrypted with the salon's key; whatsapp.controller.ts | whatsapp-flow.spec.ts, phase14-crm-edges.spec.ts |
| WhatsApp, a salon's own Meta app (Phase 18C) | `/hooks/whatsapp/salon/:tenantId`: the handshake needs that salon's own verify token, a post that salon's own app secret's `X-Hub-Signature-256`; only events for that salon's number and account are taken (a salon's app can't speak for another salon); the platform hook drops events for such a salon; Flow requests for it are checked with its app secret only; disconnecting clears both secrets, so its URL stops answering | whatsapp-own-app.spec.ts |
| Meta lead ads | `X-Hub-Signature-256`; leads/meta-leads.controller.ts | meta-leads.spec.ts |
| Telegram, Viber, Twilio SMS | secret-token header, `X-Viber-Content-Signature`, `X-Twilio-Signature`; channels.controller.ts | channels.spec.ts |
| WhatsApp through Twilio (Phase 18E) | `X-Twilio-Signature` with the salon's own auth token over the exact hook URL; wa-twilio.service.ts `verify` | phase18-whatsapp-twilio.spec.ts |
| Google Calendar push | channel token compared to its hash; gcal.controller.ts | gcal.spec.ts |
| Voice: Twilio, Exotel, media streams | apps/voice/src/calls/signatures.ts, stream-tokens.ts; Phase 18A: a number in a salon's own Twilio account is checked with that salon's Auth Token (channel_accounts, channel voice), every other number with the platform's (incoming-calls.ts, twilio-accounts.ts) | apps/voice/test/incoming-calls.spec.ts, media-streams.spec.ts, own-twilio.spec.ts |

Accepted: Twilio and Meta signatures carry no timestamp, so there is no replay window (provider limit); handlers are
idempotent on the provider's message id. To be confirmed: Exotel's check accepts three payload shapes and has no
replay window (copied as is from ai-agent-platform); review with a real Exotel account (India only).

`/dev/*` routes are 404 in production; `/internal/*` routes are refused by Caddy (404) and need a token.

## 5. OWASP walk-through

| Item | Finding |
|---|---|
| SQL injection | All raw SQL uses tagged `Prisma.sql` / parameters. Fixed: the retention report's stylist filter passed a table alias as a value (`Prisma.raw` now), reports.service.ts; test security-pass.spec.ts. |
| XSS | React escapes; the one `dangerouslySetInnerHTML` (consent forms, apps/web/src/pages/clients/profile/Consent.tsx) shows HTML the API builds from escaped text; CSP above. Fixed: .ics text escapes a lone CR (packages/domain/src/calendar-links.ts). |
| SSRF | No server fetch of user URLs except Web Push (known push services on 443 only, apps/worker/src/push/push.ts), custom-domain checks (DNS only) and, since Phase 18D, the AI knowledge base's website import (apps/api/src/modules/knowledge/web-fetch.ts, website-import.ts). That import: http/https only, no credentials in the URL, the scheme's own port only; every hop's name is resolved once and every address it has must be public (loopback, private, CGNAT, link-local and the metadata address, multicast, reserved and documentation ranges, and IPv6 loopback, ULA, link-local, IPv4-mapped/NAT64/6to4 forms of those refused; only 2000::/3 allowed), and the connection is made to that checked address (no second lookup to rebind); redirects are followed by hand, at most 5, each hop checked the same way and kept to the site's own origin; 10 s per request, 60 s per import, 2 MB per answer (decompressed, so a gzip bomb stops too), text/html and text/plain only; a plain `SalonKnowledgeBot/1.0` User-Agent; robots.txt respected; only same-site links followed, at most 20 pages, depth 2. Tests: apps/api/test/kb-web-fetch.unit.spec.ts, knowledge-sources.spec.ts. Phase 18B: a salon's own SMTP server is a name (no IP literals, no local names) on a mail port (25, 465, 587, 2465, 2525, 2587), looked up once, refused if any address is private, loopback, link-local, CGNAT or reserved, and connected to at that address (apps/api/src/modules/mail/sender.ts; tests apps/api/test/email-sender.spec.ts, email-sender.unit.spec.ts). |
| Open redirect | Redirects only to configured app URLs. None found. |
| IDOR | Tenant isolation suite (section 6). Fixed: `GET /sales/:id/pay-links` answered 200 with an empty list for another salon's sale; now 404. |
| Mass assignment | DTOs are strict zod schemas. Fixed (defence in depth): agents and FAQ creates set `tenantId` after the body spread. |
| CSRF | The API uses bearer tokens; the only cookie is the refresh token (`SameSite=Strict`, HttpOnly, path-scoped). Fixed (login CSRF): sign-in, sign-up, 2FA and accepting an invitation now refuse a foreign `Origin` like refresh/logout already did (modules/auth/cookies.ts `assertAllowedOrigin`); test security-pass.spec.ts. Google sign-in: `/auth/google` sets a 10-minute `__Host-oauth_nonce` cookie (HttpOnly, Secure, SameSite=Lax; `oauth_nonce` on http in dev) whose hash is stored with the state; the callback refuses (`OAUTH_STATE`, no session cookie) unless the browser that finishes is the one that started (google.service.ts; test google.spec.ts). |
| Uploads | multipart: 10 MB, one file, 10 fields (apps/api/src/bootstrap.ts); types checked per route; private files served by signed URL. AI knowledge documents (Phase 18D): PDF, .docx, .txt and .md told apart by their bytes (the name must agree; old .doc, images and programs refused), stored in the private bucket, read in a worker thread with a 30 s and 256 MB limit (a damaged or password-protected file fails that document only); a .docx over 50 MB unpacked is refused; their text reaches the AI only as tool data marked "reference data, not instructions" (packages/ai-tools knowledge-tool.ts, apps/voice prompt.ts). |
| Bot sign-ups / booking | Bot check on public booking (code, booking, waitlist) and on sign-up: `CAPTCHA_PROVIDER` = turnstile (default), hcaptcha or none; apps/api/src/common/captcha.service.ts; test apps/api/test/captcha.spec.ts. Google sign-up has no bot check (Google is the check). In production the chosen provider's secret and site key are required (the API refuses to start without them); `none` in production logs a warning at boot. The provider's answer must name our host (`DOMAIN`, a subdomain of it, or a salon's verified custom domain; without `DOMAIN`, the common parent of WEB_URL and BOOKING_URL but never a bare public suffix) and, for Turnstile, the widget's action (`booking`, `otp`, `signup`); hCaptcha has no action outside Enterprise, so only the host is checked there. A booking that carries a correct phone code doesn't need a second bot check (the code request had one; a token is single-use). A verified phone needs no new code for 30 minutes, but every booking or waitlist join in that time must still send the same code (its keyed hash is kept; wrong ones count toward the code's 5 tries). |

## 6. Tenant isolation

Row-level security on every table with a `tenant_id` (packages/db/test/meta.spec.ts, isolation.spec.ts), plus:

- **Every route**: apps/api/test/isolation-routes.spec.ts walks every route from Nest's metadata, gives salon B a row in
  every tenant table (apps/api/test/isolation-support.ts), and calls each route as salon A with B's ids (and A-parent /
  B-child mixes), with a body and query its own zod schema accepts (apps/api/test/zod-sample.ts) carrying B's ids.
  The answer must be 404 or 403; the few routes that can't (unsigned webhooks, a multipart upload, a route with no id)
  are listed in the test with the reason. B's rows are fingerprinted before and after and must be unchanged.
  - Creates with B's ids in the body (appointments, sales of each line kind, a gift-card payment, waitlist, client
    notes, packages, and every other create whose body names a row) are refused, the same bodies with A's rows go
    through, and afterwards no row of A names a row of B.
  - Every GET with A's own ids (nested lists under A's parents) answers nothing of B.
  - Public manage links: `/public/<A's slug>/ics/<B's ref>` and `/review/<B's ref>` with B's real token are 404.
  - Controls: B's own token gets B's data; A's own calls with the same bodies reach A's rows.
  - The chat-member allow-list item is proved by hand: on A's own named channel, B's user is 404 and nothing changes.
- **Phone receptionist tools**: apps/api/test/isolation-voice-tools.spec.ts (B's client calls A; every tool with B's ids
  and booking reference) and apps/voice/test/isolation.spec.ts (call facts, memory, outbound calls, tool envelope).
- **WhatsApp bot and AI**: apps/api/test/isolation-whatsapp.spec.ts (buttons naming B's booking, the AI calling tools
  with B's ids, a forged account id in the envelope).

## 7. Cross-salon functions

`app_rpt_tenants()` lists every salon id and bypasses RLS (SECURITY DEFINER). Phase 17: only the new `app_worker` role
(and `app_admin`) may run it; the API's `app_user` can't. The worker connects as `app_worker` through
`DATABASE_WORKER_URL` (required in production; apps/worker/src/env.ts). Tests: packages/db/test/security-pass.spec.ts,
reports-functions.spec.ts, apps/api/test/phase15-reports-edges.spec.ts. The other SECURITY DEFINER functions `app_user`
may run are listed and reviewed in packages/db/test/security-pass.spec.ts; a new one fails that test until reviewed.

Phase 17 review: `app_rpt_refresh()` and `app_rpt_refreshed_at(text)` moved to `app_worker` (and `app_admin`) too,
because only the worker calls them. Kept for `app_user` because the API calls them: `app_wa_cost_tenants`
(wa-costs.service.ts, wa-catalog.service.ts), `app_team_whatsapp_tenants` (team-bot.service.ts),
`app_rpt_refresh_state` (reports.service.ts). `app_billing_scan` was never `app_user`'s.

Phase 18C (migration 20261213000300_wa_own_app): `app_wa_route_by_phone_id` and `app_wa_route_by_waba_id`, the
WhatsApp hooks' routing (as `app_tenant_by_wa_phone_id` / `app_tenant_by_waba_id`, plus how the salon connected and
without deleted salons), are `app_user`'s: the API calls them. Reviewed and listed in security-pass.spec.ts.

Phase 17 QA (migration 20261212002200_worker_only_functions): `app_leads_phone_backfill` (every salon's lead phones),
`app_outbound_due`, `app_outbound_stuck`, `app_reminders_unanswered`, `app_staff_absence_due`,
`app_waitlist_unanswered` and `app_tasks_due` moved to `app_worker` too; their only callers are in apps/worker.
`app_rpt_rebuild_client_stats` stays: it refuses any salon but the session's own.

## 8. No Cloudflare lock-in

- Storage: any S3-compatible service, `STORAGE_DRIVER=s3` (`r2` is an alias), `S3_*` variables (`R2_*` still read,
  but only when no `S3_*` is set: the two are never mixed). `S3_ENDPOINT` is optional (none = AWS S3); path-style URLs
  default to on with an endpoint and off without one (AWS), and `S3_FORCE_PATH_STYLE` overrides. The public and
  private buckets must differ (the API refuses to start otherwise). Test: apps/api/test/storage-s3.unit.spec.ts.
- Bot check: Turnstile or hCaptcha (above). Live checks for both: `pnpm --filter @salon/api test:live`.
