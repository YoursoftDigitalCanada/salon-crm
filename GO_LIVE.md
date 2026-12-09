# Go-live checklist

Everything is built and tested first against local fakes (captured email and SMS, a fake Google, a local file folder,
test keys). Going live means: create the accounts below, put their keys in `.env`, register the URLs and DNS records,
then run every test suite again, including the live one. **No code changes are needed to switch a service from mock
to real**: only `.env` (PLAN.md review log #26).

`yourcrm.com` below stands for your real domain. `${API_PUBLIC_URL}` is `https://api.yourcrm.com`.

This file grows with the build: each phase that adds a provider adds its rows here and its variables to `.env.example`.

---

## 1. Accounts and keys

Status: **built** = the code is there and the mock is in use today; **Phase N** = arrives with that phase.

| # | Service | Used for | Where to get the keys | `.env` | Status |
|---|---|---|---|---|---|
| 1 | Domain at **any DNS provider** (A records, a wildcard `*` record, TXT/MX/CNAME) + Let's Encrypt (through Caddy, no account) | All hostnames, salon subdomains `{slug}.yourcrm.com`, salons' own domains | Buy the domain and use any DNS provider that supports A records, a wildcard `*` record and TXT/MX/CNAME records (your Canadian server provider's DNS will do; Cloudflare is not needed). Certificates: Caddy gets them itself; give it an email for expiry notices | `DNS_MODE=live` (default in production), `CUSTOM_DOMAIN_TARGET=book.yourcrm.com`, optional `CUSTOM_DOMAIN_IPV4` (VPS IP, for salons using a bare domain); on the caddy container: `DOMAIN`, `ACME_EMAIL` | subdomains + custom domains built (`infra/Caddyfile.prod`) |
| 2 | **VPS** (Ubuntu, Docker) | Runs api, voice, worker, web, booking, Caddy | Any provider; 4 vCPU / 8 GB to start. `DOMAIN` (row 1) is also read by the API (bot-check hostnames). Only loopback and private-range proxies (Caddy on the host or the Docker network) may set X-Forwarded-For; with a public load balancer in front, list it in `TRUSTED_PROXIES` | (server); `TRUSTED_PROXIES` (optional, comma-separated CIDRs) | Phase 17 |
| 3 | **Postgres 16 + pgvector** | Database | On the VPS (Docker image `pgvector/pgvector:pg16`) or managed | `DATABASE_URL`, `DATABASE_ADMIN_URL` (read by no app today; leave it set), `DATABASE_OWNER_URL`; the four role passwords `APP_USER_PASSWORD`, `APP_ADMIN_PASSWORD`, `APP_PLATFORM_PASSWORD`, `APP_WORKER_PASSWORD` (P17 review: the `migrate` step refuses to run in production without all four; it never changes an existing role's password unless `ROTATE_ROLE_PASSWORDS=1`), and `APP_MONITOR_PASSWORD` for the metrics exporter's role `app_monitor`; `DATABASE_PLATFORM_URL` (super-admin panel, role `app_platform` with its own strong password `APP_PLATFORM_PASSWORD`; P16); `DATABASE_WORKER_URL` (the worker's login, role `app_worker` with its own strong password `APP_WORKER_PASSWORD`; P17, SECURITY.md: the worker refuses to start in production without it) | built |
| 4 | **Redis** | Queues, rate limits, live updates | On the VPS (Docker) or managed | `REDIS_URL` | built |
| 5 | Secrets you generate | Sign-in tokens, encryption | `openssl rand -base64 48` (two), `openssl rand -base64 32` (one) | `JWT_ACCESS_SECRET`, `REFRESH_TOKEN_PEPPER`, `ENCRYPTION_KEY` | built |
| 6 | **Resend** | All email (sign-up, invites, booking confirmations, review requests) | resend.com → API Keys; verify the sending domain | `MAIL_TRANSPORT=resend`, `RESEND_API_KEY`, `MAIL_FROM` | built |
| 7 | **Google Cloud** OAuth client + Calendar API | Sign in with Google; stylists' calendar sync | console.cloud.google.com → Credentials → OAuth client ID (Web); enable Google Calendar API; publish the consent screen | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VITE_GOOGLE_SIGNIN=true` | built |
| 8 | **S3-compatible storage on your Canadian server provider** (2 buckets) | Logos, photos, documents, import/export files; kept in Canada with the database (PLAN.md review log #80) | At your provider: create two buckets (one public, one private) and an access key for them; note the S3 endpoint and region, and the public bucket's URL | `STORAGE_DRIVER=s3`, `S3_ENDPOINT` (leave empty for AWS S3), `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_PRIVATE_BUCKET` (must be a different bucket: the API refuses to start otherwise), `S3_FORCE_PATH_STYLE` (default: true with an endpoint, false for AWS), `STORAGE_PUBLIC_URL` = the public bucket's URL. `STORAGE_DRIVER=r2` with the `R2_*` names keeps working as an alias, but only when no `S3_*` is set (never mixed). Uploads go through the API (no browser-to-bucket uploads), so the buckets need no CORS rule. Check with `pnpm test:live` ("File storage (S3-compatible)") | built (generic S3, Phase 17) |
| 9 | **Bot check: Turnstile or hCaptcha, or none** | Bot check on the booking page and signup | Choose one: hCaptcha (dashboard.hcaptcha.com → add a site) needs no Cloudflare; Turnstile (Cloudflare → Turnstile → Add site) also works | `CAPTCHA_PROVIDER` = `turnstile` (default) \| `hcaptcha` \| `none`; hCaptcha: `HCAPTCHA_SITE_KEY`, `HCAPTCHA_SECRET` (verify URL defaults to `https://api.hcaptcha.com/siteverify`); Turnstile: `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`. In production the chosen provider's secret **and** site key are required (the API won't start without them); `none` in production starts with a loud warning. The site key must accept **any hostname** (salons' custom domains are added all the time; Turnstile: "Any hostname"; hCaptcha: to be confirmed which plan allows it), because the API itself checks the answer's hostname: the platform domain, its subdomains, or a salon's verified custom domain. Turnstile widgets also send an action (`booking`, `otp`, `signup`) the API checks. Check with `pnpm test:live` ("Bot check") | built (Phase 17) |
| 10 | **Stripe** (primary) | Booking deposits (P7), POS card payments (P8), SaaS billing (P16) | Deposits: **each salon** pastes its own secret key and webhook signing secret in Settings → Payments (dashboard.stripe.com → Developers → API keys; Webhooks → add endpoint). For the live check: a test-mode key of your own | `PAYMENTS_MODE=live` (default in production); `LIVE_TEST_STRIPE_SECRET_KEY` (test mode) for `pnpm test:live`; SaaS billing: row 23 | deposits built |
| 11 | **Razorpay** (India) | Same as Stripe, for India salons | Each salon: dashboard.razorpay.com → Account & Settings → API keys; Webhooks → add the URL from Settings → Payments with a secret | `LIVE_TEST_RAZORPAY_KEY_ID`, `LIVE_TEST_RAZORPAY_KEY_SECRET` (test mode) for `pnpm test:live` | deposits built |
| 12 | **Twilio** | SMS (main client channel in Canada) and booking codes; phone numbers for the AI receptionist | console.twilio.com → Account SID + Auth Token; buy a Canadian number; A2P/10DLC or toll-free verification for SMS | SMS: added with Phase 10. AI receptionist: the platform's `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `VOICE_PUBLIC_URL` (voice service; the SID puts callers through to the salon) | Phase 10, 12–13 |
| 13 | **MSG91** (India) | SMS in India (DLT registered) | msg91.com → API key, DLT template ids | added with Phase 10 | Phase 10 |
| 14 | **Telegram** | Telegram channel | @BotFather → new bot → token | added with Phase 10 | Phase 10 |
| 15 | **Viber** | Viber channel | Viber partner / bot account → auth token | added with Phase 10 | Phase 10 |
| 16 | **Meta WhatsApp Cloud API** | WhatsApp messages, templates, booking bot. **Required for the Canada launch** (owner's decision 2026-12-08, PLAN.md review log #57 and #79) | **Start these first; they take days to weeks:** (1) Meta **Business Verification** of your company (Business Settings → Security Centre); (2) apply to become a WhatsApp **Tech Provider** and get **Embedded Signup** approved for your app; (3) **template approval**: after a salon connects its number, it sends its templates to Meta from Settings → Channels → WhatsApp → Templates (one per message event, in **English (`en`) and French (`fr`)** for Canadian salons; amounts appear in the salon's own currency, CA$ for Canadian salons, never ₹). The templates to submit in both languages (event keys from `packages/domain/src/message-templates.ts`) are: service messages `booking_confirmed`, `booking_rescheduled`, `booking_cancelled`, `reminder_24h`, `reminder_1h`, `thank_you`, `review_request`, `package_expiring`, `membership_ending`, `waitlist_offer`, `running_late`, `call_link`, `missed_call`, `call_voicemail`, `call_follow_up`, `payment_receipt`, and the team's `new_booking`, `low_stock`, `daily_summary`, `staff_schedule`; marketing `reactivation`, `birthday`, `rebook_due` (and campaigns) go only to clients with CASL consent and WhatsApp opt-in. Which category Meta gives each template (utility or marketing) is Meta's call at review: to be confirmed per template. Then: Meta Business verification → become a **Tech Provider** (developers.facebook.com → your app → WhatsApp); App settings → Basic (app id, secret); Facebook Login for Business → Configurations → create from the "WhatsApp Embedded Signup" template (configuration id); allowed domains for the JavaScript SDK = the web app's HTTPS host; subscribe the app's WhatsApp webhook (fields `messages`, `account_update`, `message_template_status_update`, `phone_number_quality_update`, and for salons that keep the WhatsApp Business app `smb_message_echoes`, `history`, `smb_app_state_sync`) with the URL below and a verify token you make up. **Each salon** then connects its own number in Settings → Channels → WhatsApp and adds its own payment method in WhatsApp Manager | `META_APP_ID`, `META_APP_SECRET`, `META_ES_CONFIG_ID`, `WHATSAPP_VERIFY_TOKEN` | built (Embedded Signup; sending in Phase 11) |
| 17 | **OpenAI** | AI receptionist (Realtime), WhatsApp AI replies and booking, call summaries | platform.openai.com → API keys; set a monthly spend limit there. Then `AI_MODE=live` (the default in production) | `OPENAI_API_KEY` (optional: `OPENAI_MODEL`, default `gpt-5.2`; `OPENAI_TRANSCRIPTION_MODEL`, default `gpt-4o-transcribe-diarize`, for voice notes; `OPENAI_TIMEOUT_MS`) | WhatsApp AI replies built (Phase 11); voice in Phase 12–13 |
| 18 | **Exotel** (India) | Indian phone numbers for the AI receptionist | Exotel account + KYC + virtual number | `EXOTEL_WEBHOOK_SECRET` (or, without one, `EXOTEL_API_TOKEN`) and `VOICE_PUBLIC_URL` (voice service) | India launch |
| 19 | **Sentry** (optional) | Error tracking (errors only: no tracing, no session replay). Off without a DSN: nothing is loaded or sent | **Data region to be confirmed with the owner first** (salon and client data stays in Canada, review log #80: Sentry's regions are the US and the EU; error events carry no personal data, see below, but the owner decides). Then sentry.io → create projects (Node: api, voice, worker; React: web, booking; or one Node and one React project) → Client Keys (DSN). In each project's settings keep "Data Scrubber" on and turn "Store IP addresses" off; the code already sends no user, request body, headers, query or IP and redacts emails, phone numbers and tokens. Check: §5 "Monitoring" (send a test error from each) | `SENTRY_DSN`, `SENTRY_ENVIRONMENT=production` (api, voice, worker and the backup command; empty = off); build time: `VITE_SENTRY_DSN_WEB`, `VITE_SENTRY_DSN_BOOKING` (empty = the SDK is never loaded) | built (Phase 17; off until a DSN is set) |
| 20 | **Grafana / uptime monitor** | Metrics, alerts, uptime | Metrics: self-hosted on the VPS (Prometheus, Alertmanager, Grafana and exporters: `infra/docker-compose.prod.yml` profile `monitoring`, files in `infra/monitoring/`; Grafana Cloud also works by pointing it at the same scrape targets). Alert email goes through Resend SMTP (row 6): put the two addresses in `infra/monitoring/alertmanager.yml` (its `CHANGE_ME` values) on the server, and the API key in the file `secrets/alertmanager-smtp-password` beside the repo (git-ignored, `chmod 600`; §5 "Monitoring"). Uptime: any outside monitor with keyword checks and heartbeats (UptimeRobot, Better Stack, or Uptime Kuma on **another** machine; owner's choice, to be confirmed): enter the checks in `infra/monitoring/uptime-checks.yml`, plus one heartbeat for the nightly backup | `GRAFANA_ADMIN_PASSWORD`; `BACKUP_HEARTBEAT_URL` (the monitor's heartbeat URL); `WORKER_HEALTH_PORT` (default 4200) | built (Phase 17; to be confirmed on the server) |
| 21 | **Meta Lead Ads** | Leads from Facebook/Instagram lead forms into Leads (Deals) | The same Meta app as row 16: add the `leads_retrieval`, `pages_manage_metadata`, `pages_show_list` and `pages_read_engagement` permissions (app review); subscribe the app's Page webhook to the `leadgen` field with the URL below and a verify token you make up. **Each salon** then connects its Facebook Page in Integrations → Meta Lead Ads (the person connecting needs the ADVERTISE task on the Page) | `META_APP_ID`, `META_APP_SECRET`, `META_LEADS_VERIFY_TOKEN` | built (Phase 14; checked against a local stand-in; the exact permission list and debug_token answer to be confirmed) |
| 22 | **Web push** | Notifications on staff phones and computers | No account: generate a key pair once with `npx web-push generate-vapid-keys`; set the same three values on the API and the worker. iPhone/iPad need the app added to the Home Screen (iOS 16.4+) | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | built (Phase 14; sends checked against a local stand-in) |
| 23 | **Platform billing account** (Stripe for Canada and everywhere else; Razorpay for India) | SaaS subscriptions: the salons pay **you** for their plan (P16). Not the salons' own accounts of rows 10–11 | Stripe: dashboard.stripe.com (your own account) → Developers → API keys (secret or restricted key with Checkout, Subscriptions, Invoices, Customers); Products → one price per plan and interval (Solo/Team/Pro/AI × monthly/yearly, Team's extra-staff price, the extra phone-number price) and put their ids in the `plans.provider_plan_ids` column; Webhooks → add the URL below. Razorpay: dashboard.razorpay.com → API keys; Subscriptions → one plan per plan and interval (ids in `plans.provider_plan_ids`); Webhooks → the URL below with a secret. Stripe → Settings → Billing → Customer portal: save the default configuration (the Pay now / Update card buttons open it; without it Stripe refuses the session). Paying an overdue Razorpay subscription from the app is **to be confirmed** (the app shows "contact support to pay the open invoice"). Tax (GST/HST/QST, Indian GST) is **to be confirmed** with an accountant: Stripe Tax is off and prices are tax-exclusive placeholders | `BILLING_MODE=live` (default in production; `fake` = local test checkout, refused in production), `BILLING_STRIPE_SECRET_KEY`, `BILLING_STRIPE_WEBHOOK_SECRET`, `BILLING_RAZORPAY_KEY_ID`, `BILLING_RAZORPAY_KEY_SECRET`, `BILLING_RAZORPAY_WEBHOOK_SECRET`; worker (billing emails): `MAIL_TRANSPORT`, `RESEND_API_KEY`, `MAIL_FROM`, `WEB_URL`, `APP_NAME` | built (fake mode in use; plan prices are placeholders, to be confirmed) |

## 2. URLs to register at each provider

| Provider | Register this URL | Why |
|---|---|---|
| Google OAuth client | `${API_PUBLIC_URL}/api/v1/auth/google/callback` | Sign in with Google |
| Google OAuth client | `${API_PUBLIC_URL}/api/v1/gcal/callback` | Connect a stylist's Google Calendar |
| Google Calendar (automatic) | `${API_PUBLIC_URL}/api/v1/webhooks/gcal` | Change notices (needs public HTTPS) |
| Google OAuth consent screen | Authorised domain `yourcrm.com` | Required by Google |
| Bot check (Turnstile or hCaptcha) | Hostnames: `book.yourcrm.com`, `*.yourcrm.com` (or "any hostname" for salons' own domains) | Bot check |
| Stripe (each salon, in their own Stripe account) | `${API_PUBLIC_URL}/api/v1/webhooks/stripe/{tenantId}`: shown with a Copy button in Settings → Payments. Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired` | Deposit paid / checkout expired |
| Razorpay (each India salon) | `${API_PUBLIC_URL}/api/v1/webhooks/razorpay/{tenantId}` (shown in Settings → Payments). Events: `payment_link.paid`, `payment_link.expired`, `payment_link.cancelled` | Deposit paid / link expired |
| Stripe (platform billing account, row 23) | `${API_PUBLIC_URL}/api/v1/webhooks/stripe` (no salon id). Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed` | Salons' subscriptions, plan changes, renewals and failed payments (signed with `BILLING_STRIPE_WEBHOOK_SECRET`) |
| Razorpay (platform billing account, row 23) | `${API_PUBLIC_URL}/api/v1/webhooks/razorpay` (no salon id). Events: `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.paused`, `subscription.resumed`, `subscription.updated`, `subscription.cancelled`, `subscription.completed` | Same, for India salons (signed with `BILLING_RAZORPAY_WEBHOOK_SECRET`) |
| Meta app → WhatsApp → Configuration | Callback URL `${API_PUBLIC_URL}/api/v1/hooks/whatsapp`, verify token = `WHATSAPP_VERIFY_TOKEN`; fields `messages`, `account_update`, `message_template_status_update`, `phone_number_quality_update`, and for salons that keep the WhatsApp Business app `smb_message_echoes`, `history`, `smb_app_state_sync` | One URL for every salon's WhatsApp messages and delivery statuses (signed with the app secret) |
| A salon's own Meta app → WhatsApp → Configuration (Phase 18C, each salon that connects with its own app) | Callback URL `${API_PUBLIC_URL}/api/v1/hooks/whatsapp/salon/{tenantId}` and the salon's own verify token, both shown with Copy buttons in Settings → Channels → WhatsApp after connecting; fields `messages`, `message_template_status_update`, `phone_number_quality_update`, `account_update`, `user_preferences` | That salon's messages, statuses, template reviews and limits, signed with its own App secret. Works without `META_*` on the server (Embedded Signup needs them) |
| Meta app → Facebook Login for Business → Settings | Allowed domains for the JavaScript SDK: the web app's HTTPS host | Embedded Signup returns the salon's code and ids only to these pages |
| Meta app → Webhooks → Page | Callback URL `${API_PUBLIC_URL}/api/v1/hooks/meta-leads`, verify token = `META_LEADS_VERIFY_TOKEN`; field `leadgen` | New Lead Ads leads reach the right salon (each Page belongs to one salon) |
| Twilio → Phone Numbers → each AI receptionist number → Voice configuration | A call comes in: Webhook `${VOICE_PUBLIC_URL}/api/v1/twilio/incoming`, HTTP POST | The voice service finds the salon from the dialled number and streams the call to the AI (signed with the Auth Token; the stream URL it answers with is made per call) |
| Exotel → the virtual number's call flow | The flow's step that hands the call to an outside URL: `${VOICE_PUBLIC_URL}/api/v1/exotel/incoming`, signed with the webhook secret (which Exotel step does this is to be confirmed in the Exotel dashboard at the India launch; the AI agent's code doesn't say) | Same, for Indian numbers (the stream URL carries a per-call token made with the secret) |
| Telegram, Viber | Webhook URLs are added here by the phase that builds each one | — |

## 3. DNS records (any DNS provider)

| Name | Type | Points to | For |
|---|---|---|---|
| `app` | A | VPS IP | Dashboard |
| `api` | A | VPS IP | API |
| `book` | A | VPS IP | Booking site (`book.yourcrm.com/b/{slug}`) |
| `*` | A | VPS IP | Salon subdomains (`{slug}.yourcrm.com`); Caddy issues their certificates on demand |
| `voice` | A | VPS IP | Voice service (phone providers' webhooks, media streams) |
| `files` (optional) | CNAME | the public bucket's host at your storage provider, if it supports a custom domain; otherwise skip it and set `STORAGE_PUBLIC_URL` to the provider's own bucket URL | Public files (logos) |
| Resend records | TXT / MX / CNAME | exactly as Resend shows for your sending domain (SPF, DKIM, return path) | Email deliverability |
| `_dmarc` | TXT | `v=DMARC1; p=none; rua=mailto:you@yourcrm.com` (tighten later) | Email deliverability |
| A salon's own domain | CNAME (by the salon, at their DNS) | `book.yourcrm.com` (= `CUSTOM_DOMAIN_TARGET`); a bare domain (glowstudio.ca) uses an A record to `CUSTOM_DOMAIN_IPV4` | Custom booking domain. The salon also adds `_salon-verify.<domain>` TXT `salon-verify=…`; both records are shown in Settings → Online booking, and certificates are issued only after it verifies there |

Certificates come from Let's Encrypt through Caddy, so the records must point straight at the server: if your DNS provider offers a proxy or CDN in front (for example Cloudflare's orange cloud), keep it off for `*` and `book` so Caddy can answer the certificate challenges.

## 4. Switching on, in order

0. **Data residency first:** the server, the database, its backups and both storage buckets are all at your Canadian provider, in a Canadian region. No client files or data go through Cloudflare or another outside store (PLAN.md review log #80).
1. Fill `.env` from `.env.example` with every key from §1 (keep the file only on the server; never commit it).
2. Register the URLs in §2 and create the DNS records in §3.
3. Run the database migrations: `pnpm --filter @salon/db migrate:deploy` (as `DATABASE_OWNER_URL`). On the server, `infra/deploy.sh` does this for you (the compose `migrate` step, §5).
4. Run everything again on a machine with the real `.env`:
   ```bash
   pnpm verify
   ```
   ```bash
   pnpm test:live
   ```
   `pnpm test:live` reports each service as passed, failed or skipped (skipped = its keys or test target are missing). Every line must say passed before launch.
5. On the server, check the proxy config (it could not be validated on the build machine, which has no Caddy) and the certificate check:
   ```bash
   docker compose -f infra/docker-compose.prod.yml --env-file .env --env-file infra/.release exec caddy caddy validate --config /etc/caddy/infra/Caddyfile.prod --adapter caddyfile
   ```
   ```bash
   docker compose -f infra/docker-compose.prod.yml --env-file .env --env-file infra/.release exec caddy wget -qO- "http://api:4000/api/v1/internal/tls-allowed?domain=example.com"
   ```
   The first must say `Valid configuration`; the second must fail with 404 (example.com is not a salon's). From outside, `https://api.yourcrm.com/api/v1/internal/tls-allowed?domain=x` must also be 404. Then open a test salon's `https://{slug}.yourcrm.com`: the first visit takes a few seconds while Caddy gets the certificate.
6. **Live runs that only work on the real server** (Phase 17 builds and tests them locally first; PLAN.md review log #27):
   - [ ] Production deploy on the VPS: §5 "First deploy" (`docker compose ... config` passes, every image builds, `infra/deploy.sh` ends with "Smoke test: N passed, 0 failed"). The compose file, Dockerfiles and deploy script could not be run on the build machine (no Docker there): to be confirmed on the server.
   - [ ] Backups: the cron line is installed, the first night's `nightly` run leaves a `.dump` and `.json` under `private/backups/` in the private bucket, and the heartbeat shows at the uptime monitor (§5 "Backups").
   - [ ] Restore drill on the real server: `restore-check` says OK, then the full drill of §5 "Restore drill" (fetch, restore into a new database, compare counts) is done once and its time written down.
   - [ ] Sentry receives a test error from api, voice, worker, web and booking, and none of them shows an email, phone number, IP or request body (§5 "Monitoring").
   - [ ] Grafana shows the "Salon CRM overview" dashboard with data; stopping the worker for 3 minutes sends the `ServiceDown` alert email; the uptime monitor alerts when the API is stopped and clears when it's back.
   - [ ] Load test numbers on the real server (§5 "Load test"), against a test salon, then that salon's test bookings removed.
   - [ ] 50-call live voice soak on a real Twilio number, then VAD tuning for Canadian English and French.
     How to run it (the local harness, `pnpm --filter @salon/voice soak`, drives the same 50 calls against fake telephony and must pass first; its numbers are in PLAN.md's Phase 17 notes):
     1. Set up a test salon on production with a live AI receptionist on the real Twilio number (the "salon number"), language English, and a second Twilio number on the same account to place the calls from (the "caller number"). Note the Twilio account's outbound calls-per-second limit in the console (a new account's default is low; to be confirmed for this account), and keep the AI minutes plan limit above 50 calls × 2 min.
     2. On the server, note the voice container's memory: `docker stats --no-stream voice` (and repeat after each run).
     3. Write the caller's side as TwiML in `soak-en.xml` (it speaks, waits for the AI, talks over it once, then hangs up):
        ```xml
        <Response><Pause length="5"/><Say voice="Polly.Joanna">Hi, I'd like a haircut tomorrow at five.</Say><Pause length="2"/><Say voice="Polly.Joanna">Sorry, actually, make it six.</Say><Pause length="8"/><Say voice="Polly.Joanna">Thanks, bye.</Say><Pause length="2"/><Hangup/></Response>
        ```
        and the French one in `soak-fr.xml` with `<Say language="fr-CA" voice="Polly.Chantal">` and the same lines in French.
     4. Sequential run: 50 calls, one after another (each waits for the last to finish), recording the caller's leg:
        ```bash
        for i in $(seq 1 50); do curl -s -u "$TWILIO_ACCOUNT_SID:$TWILIO_AUTH_TOKEN" "https://api.twilio.com/2010-04-01/Accounts/$TWILIO_ACCOUNT_SID/Calls.json" --data-urlencode "To=$SALON_NUMBER" --data-urlencode "From=$CALLER_NUMBER" --data-urlencode "Twiml=$(cat soak-en.xml)" --data-urlencode "Record=true" | jq -r .sid; sleep 30; done
        ```
     5. Concurrent run: the same 50 calls started together (drop the `sleep 30`; Twilio queues them at the account's calls-per-second rate, so the last starts within a minute), then the same two runs with `soak-fr.xml` after setting the agent's language to French.
     6. Results, for each run:
        - Dropped calls: none. Check with `select status, end_reason, count(*) from calls where to_e164 = '<salon number>' and created_at > now() - interval '2 hours' group by 1, 2;`. Every call should be `completed` with `caller_hung_up`; any `failed` or `openai_closed` is a drop. Compare with Twilio's call log (no failed or busy calls).
        - Latency to first audio and turn-taking: open 10 recordings per run in an audio editor and measure the gap from the call's answer to the greeting's first sound, and from the end of each caller sentence to the AI's reply. Targets, from the AI calling agent's QA audit: endpoint → response p95 under 300 ms, total perceived p95 under 700 ms. The voice service's own timings are on its metrics endpoint (Prometheus/Grafana, `/api/v1/metrics` on the compose network): `voice_turn_latency_seconds` (caller's end of speech → the answer's first audio sent) and `voice_time_to_first_audio_seconds` (call start → the greeting's first audio), per language; read their p95 for the run's window, e.g. `histogram_quantile(0.95, sum by (le, language) (rate(voice_turn_latency_seconds_bucket[30m])))`. They leave out Twilio's and the phone network's legs, which the recordings show.
        - Barge-in: on "Sorry, actually…" the AI stops speaking within about half a second in every recording checked.
        - Memory: the voice container's memory back within about 50 MB of where it started once all calls have ended (to be confirmed on the real server), and no restarts (`docker compose ps`).
        - Line quality: Twilio Voice Insights shows no jitter or packet-loss warnings for the runs.
     7. VAD tuning (the defaults are the AI calling agent's, the same for every language: tune them here, in the live soak): if the AI cuts callers off mid-sentence, or answers too slowly, change that language's setting in `.env` without a release (the compose file must pass `VOICE_VAD_PRESETS` to the voice container), e.g. `VOICE_VAD_PRESETS={"fr-CA":{"mode":"semantic_vad","eagerness":"medium"}}` (or `server_vad` with `threshold`, `prefixPaddingMs`, `silenceDurationMs`; apps/voice/src/realtime/vad-presets.ts), restart the voice service, and repeat the 10-call sequential run for that language. Write the final values and the numbers into PLAN.md's Phase 17 notes.
   - [ ] India launch only: the same soak on an Exotel number (Indian English, Hindi), WhatsApp template sends. The caller side is Exotel's; the steps and checks are the same, with the `en-IN` and `hi-IN` presets.

## 5. Server: deploy, backups, monitoring, restore (Phase 17)

Everything here runs on the one Canadian VPS (step 0). The files are in `infra/`; none of them could be run on the build
machine (no Docker), so each command below is **to be confirmed on the server** the first time.

Every command names the release that is running: `infra/deploy.sh` writes it to `infra/.release` (`RELEASE=<sha>`,
git-ignored) after a passing smoke test, and tags its images `:latest` too. Below, `$DC` stands for
`docker compose -f infra/docker-compose.prod.yml --env-file .env --env-file infra/.release` (before the first deploy
there is no `infra/.release`: leave that part out).

### First deploy

1. Install Docker Engine with the compose plugin, `git`, `curl` and `python3` (the smoke test reads JSON with it). Make a
   `deploy` user in the `docker` group and clone the repo to `/opt/salon-crm` (the path `infra/backup.cron` uses).
2. Put the filled-in `.env` (step 1) in `/opt/salon-crm/.env`, `chmod 600`. Besides §1's keys, the compose file needs:
   `POSTGRES_PASSWORD`, `DOMAIN`, `ACME_EMAIL`, `VITE_API_URL` (`https://api.yourcrm.com`), `VITE_BOOKING_HOST`
   (`book.yourcrm.com`), `GRAFANA_ADMIN_PASSWORD`, `SMOKE_SLUG` (a salon whose booking page the smoke test opens), and
   the database URLs pointing at the `postgres` service, e.g.
   `DATABASE_OWNER_URL=postgresql://postgres:<POSTGRES_PASSWORD>@postgres:5432/salon_crm`,
   `DATABASE_URL=postgresql://app_user:<APP_USER_PASSWORD>@postgres:5432/salon_crm` (and the admin and platform URLs the
   same way), `DATABASE_WORKER_URL=postgresql://app_worker:<APP_WORKER_PASSWORD>@postgres:5432/salon_crm`,
   `REDIS_URL=redis://redis:6379`.
   **The four role passwords** `APP_USER_PASSWORD`, `APP_ADMIN_PASSWORD`, `APP_PLATFORM_PASSWORD` and
   `APP_WORKER_PASSWORD` (`openssl rand -base64 24` each) must all be set: the `migrate` step (which creates the roles)
   refuses to run in production without them. It creates a missing role with its password and **never changes an
   existing role's password** unless `ROTATE_ROLE_PASSWORDS=1` is set for that one run (then update the matching URLs and
   redeploy). For monitoring also set `APP_MONITOR_PASSWORD` (role `app_monitor`, `pg_monitor`: statistics only; the
   Postgres exporter logs in with it, never as `postgres`). `DATABASE_ADMIN_URL` is read by no app at present; leave it
   set. The app containers never receive `DATABASE_OWNER_URL`, `POSTGRES_PASSWORD`, the role passwords, the backup key or
   `GRAFANA_ADMIN_PASSWORD` (the compose file blanks them there); only `migrate` and `backup` get what they need.
3. Check the compose file, then deploy **outside calling hours** (see step 4):
   ```bash
   docker compose -f infra/docker-compose.prod.yml --env-file .env config --quiet
   ```
   ```bash
   infra/deploy.sh
   ```
   The script: reads the release now running (`infra/.release`), pulls (fast-forward only), builds every image tagged
   with the commit, starts Postgres and Redis, takes a backup labelled `predeploy-<sha>` when the stack already ran,
   creates the roles and runs the migrations as `DATABASE_OWNER_URL` (the `migrate` image), then rolls api, worker,
   tenant-worker, web and booking one at a time (each must pass its health check before the next) and **voice last**,
   validates the new Caddyfile inside the running Caddy and reloads it (`caddy reload`: no restart), runs
   `infra/smoke-test.sh`, and only then records the release in `infra/.release` and tags the images `:latest`.
4. What a deploy does to running work (to be confirmed on the server): each service is **replaced in place** (no
   blue/green). The old container gets SIGTERM and time to finish (api 30 s for requests in flight, worker and
   tenant-worker 60 s for the job in hand, voice 120 s for calls in progress), then it is stopped; requests that arrive
   while a service restarts get errors until its health check passes again, typically 10 to 30 s per service, longer for
   the API's first start. A phone call still going after 120 s is cut. Hence: deploy outside the salons' calling hours.
5. Rollback. If a step after the migrations fails (rolling, Caddy, smoke test), the script prints and runs
   `RELEASE=<previous> docker compose -f infra/docker-compose.prod.yml --env-file .env up -d --no-deps --wait --wait-timeout 300 api worker tenant-worker web booking voice`
   and leaves `infra/.release` on the previous release. By hand, the same command with the release you want, then
   `printf 'RELEASE=%s\n' <previous> > infra/.release`. **Migrations are not reversed**: the previous release runs on the
   new schema (migrations are written to be additive). A release whose migration must be undone is restored from its
   `predeploy-<sha>` backup (restore drill below).
6. Smoke test on its own at any time (read-only, books nothing):
   ```bash
   DOMAIN=yourcrm.com SMOKE_SLUG=<salon> SMOKE_COMPOSE="docker compose -f infra/docker-compose.prod.yml --env-file .env --env-file infra/.release" infra/smoke-test.sh
   ```
   It checks the API's and voice's `/api/v1/health` and `/api/v1/ready`, the worker's readiness inside its container,
   that `/api/v1/metrics` is **not** reachable from outside (404 from Caddy; the API also answers 404 itself to any
   request carrying `X-Forwarded-For`, `X-Real-IP` or `Forwarded`), the dashboard, the salon's booking page, its data and
   tomorrow's free times.

Health URLs (every service): `/api/v1/health` = the process is up; `/api/v1/ready` = it can reach Postgres and Redis
(503 otherwise). The worker (4200, `WORKER_HEALTH_PORT`) and tenant-worker (4300) have no public address: their ports
are used by Docker's health check and Prometheus only.

### Backups

- What: every night `pg_dump` (custom format) of the whole database to the **private** bucket, under
  `private/backups/<database>/<YYYY-MM-DD>t<hhmmss>z.dump` (deploys add `-predeploy-<sha>`), each with a `.json`
  manifest (row count of every table, SHA-256) and the day's index written after it. A dump with no tables fails; two
  dumps of the same database never run at once. Encrypted with `BACKUP_ENCRYPTION_KEY` (AES-256-GCM, required in
  production: the backup refuses to run without it; a plain backup is refused when a key is set). Keep a copy of the key
  in the owner's password manager: a backup can't be read without it. Kept `BACKUP_RETENTION_DAYS` (30) days (backups
  older than 60 days are not looked at: delete any by hand). Every `BACKUP_RESTORE_CHECK_DAY` (UTC weekday,
  0 = Sunday) the newest backup is restored into a scratch database (`<database>_rc_<hash>`, never the live one, dropped
  afterwards) and every table's row count must match the manifest (a table missing from either side fails it). Known
  limits, to be confirmed with the owner as the data grows: the dump is held in memory while it is encrypted and
  uploaded, and one upload is a single PUT (5 GB at most on S3-compatible storage); streaming and multipart uploads are a
  follow-up.
- Create the log file (owned by the cron user), the log rotation and the cron line (07:30 UTC; change `MAILTO` and, if
  needed, the user and path first):
  ```bash
  sudo install -o deploy -g deploy -m 640 /dev/null /var/log/salon-crm-backup.log
  ```
  ```bash
  sudo cp infra/logrotate-salon-crm /etc/logrotate.d/salon-crm && sudo chmod 644 /etc/logrotate.d/salon-crm && sudo logrotate -d /etc/logrotate.d/salon-crm
  ```
  ```bash
  sudo cp infra/backup.cron /etc/cron.d/salon-crm-backup && sudo chmod 644 /etc/cron.d/salon-crm-backup
  ```
- Run it once by hand and check the bucket:
  ```bash
  $DC --profile ops run --rm backup nightly
  ```
  ```bash
  $DC --profile ops run --rm backup restore-check
  ```
  **The main alert is the heartbeat**: the uptime monitor expects `BACKUP_HEARTBEAT_URL` every 24 h and alerts when a
  night is missed or failed (no heartbeat is sent on failure). Second channels: cron mails the last lines to `MAILTO`,
  and Sentry gets the error when `SENTRY_DSN` is set.
- To be confirmed at the provider: a lifecycle rule on the private bucket that expires `private/backups/` after 31 days
  (a second guard), and ideally a separate key that can't delete backups (object lock), so a stolen app key can't erase them.

### Restore drill (do it once before launch, then every quarter; write down how long it took)

1. Fetch a backup (newest, a given day's newest, or one by name) as a plain, checked and decrypted `pg_dump` file:
   ```bash
   $DC --profile ops run --rm -T backup fetch 2026-12-08 > /tmp/salon.dump
   ```
2. Restore it into a **new** database next to the live one and compare (the live database is never touched):
   ```bash
   $DC exec -T postgres createdb -U postgres salon_crm_drill
   ```
   ```bash
   $DC exec -T postgres pg_restore -U postgres --no-owner --no-acl --exit-on-error -d salon_crm_drill < /tmp/salon.dump
   ```
   ```bash
   $DC exec -T postgres psql -U postgres -d salon_crm_drill -c "select count(*) from tenants; select count(*) from appointments;"
   ```
   The counts must equal the backup's manifest (`tables` in its `.json`). Then drop it
   (`$DC exec -T postgres dropdb -U postgres salon_crm_drill`) and delete `/tmp/salon.dump`.
3. A real disaster restore: the same file restored into an **empty** production database **after the roles step only**
   (never after the migrations: the dump brings its own schema). Stop api, voice, worker and tenant-worker; drop and
   recreate `salon_crm`; create the roles without migrating:
   `$DC --profile ops run --rm --entrypoint node migrate packages/db/scripts/setup-local.mjs` with
   `SETUP_URL=postgresql://postgres:<POSTGRES_PASSWORD>@postgres:5432/postgres SETUP_DATABASES=salon_crm` (to be
   confirmed in the first drill: the migrate image's paths); then
   `pg_restore --exit-on-error -U postgres -d salon_crm` (without `--no-owner` / `--no-acl`), start the services and run
   the smoke test. The tenant-worker's daily sweep then purges any salon whose restore window ended meanwhile (a salon
   purged after the backup was taken comes back deleted, and is purged again by the sweep).

### Monitoring

- **Sentry** (§1 row 19) is optional and off without a DSN. **Its data region is to be confirmed with the owner** before
  it is switched on (Canadian data residency, review log #80). Events carry no personal data: no user, IP, headers,
  body or query string; the request is named by its route template (`/api/v1/clients/:id`, never the real id; the
  browser apps send their router pattern), database errors keep only their code, model or table and column names, and
  emails, phone numbers, tokens, passwords, cookies and password hashes are redacted from any text. The worker forwards
  only `console.error` calls that carry an Error. Each service sends its release (`RELEASE`). To check it: set the DSNs,
  redeploy (web and booking read theirs at build time), then send one test error per service, e.g.
  `$DC exec api node -e "const k=require('@salon/server-kit');k.initSentry({dsn:process.env.SENTRY_DSN,service:'api',environment:process.env.SENTRY_ENVIRONMENT});k.captureError(new Error('sentry test api'));k.flushSentry().then(()=>process.exit(0))"`
  (same for voice, worker and tenant-worker, changing the two names), and from the browser console on the dashboard and
  booking site (an uncaught `setTimeout(()=>{throw new Error('sentry test web')})`). Check the events show no email,
  phone, IP or request body.
- **Prometheus + Grafana + Alertmanager** (§1 row 20), on the server only (127.0.0.1). First the Alertmanager SMTP
  password (the Resend API key) in its own file, never in the tracked config:
  ```bash
  mkdir -p secrets && (umask 077; printf '%s' '<resend api key>' > secrets/alertmanager-smtp-password)
  ```
  Then (only the monitoring services):
  ```bash
  $DC --profile monitoring up -d prometheus alertmanager grafana postgres-exporter redis-exporter node-exporter
  ```
  Open them through an SSH tunnel: `ssh -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090 deploy@<vps>`, then Grafana at
  `http://localhost:3000` (admin / `GRAFANA_ADMIN_PASSWORD`: read on Grafana's **first** start only; changing it in
  `.env` later does nothing, change it in Grafana), dashboard "Salon CRM: overview". Prometheus scrapes
  `/api/v1/metrics` of api (4000), voice (4100), worker (4200) and tenant-worker (4300) on the compose network. Alerts
  (`infra/monitoring/alerts.yml`): a service or Postgres/Redis down, 5xx rate, slow availability (p95 > 300 ms) or
  booking (p95 > 800 ms), event loop lag, disk over 85 %, Postgres connections near the limit, Redis memory, and
  `TenantPurgeOverdue` (a deleted salon more than a day past its purge). Test: `$DC stop worker` for **5 minutes** (2 to
  fail the alert's `for`, plus scrape and evaluation intervals and Alertmanager's grouping) must send the `ServiceDown`
  email; start it again.
- **Uptime** (§1 row 20): enter the checks in `infra/monitoring/uptime-checks.yml` at the outside monitor (every minute,
  two regions) and the backup heartbeat. Test: stop the API for 2 minutes; the monitor must alert and then clear.

### Load test

`node loadtest/run.mjs` (no dependencies) measures the public booking page's availability and booking endpoints and
checks the targets: availability p95 < 300 ms, booking p95 < 800 ms, no 5xx, no double booking (to be confirmed with
the owner). Its bookings are a whole service plus `LOAD_BUFFER_MIN` (default 30; set it to the salon's largest buffer)
apart per stylist, and after the burst on one slot it checks that exactly one request won and that the slot is no
longer offered. It **books real appointments**: run it only against a test database, or against a test salon on the
real server before launch (with `CAPTCHA_PROVIDER=none` and the per-address limits allowing it, then delete that salon).
The API counts its rate limits per client address (600 booking-page reads per address per minute, then 429; 20
bookings per address in 10 minutes). The script sends each request with its own `X-Forwarded-For` address, which the
API trusts (`trustProxy`), so one machine looks like many visitors. Through Caddy the real address of the machine is
used instead (Caddy does not pass on a header it didn't add; to be confirmed), so on the server run it **inside the
compose network** against the API container, e.g.
`$DC --profile ops run --rm -v "$PWD/loadtest:/lt:ro" -e LOAD_API_URL=http://api:4000 -e LOAD_SLUG=<test salon> --entrypoint node backup /lt/run.mjs`;
from outside, expect 429s after 600 reads a minute. The build machine's numbers (one API process, local Postgres):
availability p95 131 ms cold / 33 ms warm at 50 concurrent, booking p95 333 ms at 25 concurrent (100 bookings), 1 of 25
concurrent requests for the same slot booked and 24 refused, no 5xx and no 429.

### Deleting a salon and its data

An owner can download everything (Settings → Your data → Export: a .zip with every table as JSON and CSV plus the
salon's files) and delete the salon there (type the salon's address). Both ask the owner to prove it is them: their
password, or for an owner who signs in with Google only a 6-digit code we email (10 minutes, 5 tries), plus the
authenticator code when two-factor sign-in is on. A live subscription must be cancelled first. A finished export is kept
**7 days**, then deleted by the daily sweep (to be confirmed with the owner); downloading it needs the owner's own
signed-in session and nothing more (to be confirmed).

The salon is closed at once for everyone: its booking page, domain, WhatsApp number, phone number, queued messages and
background jobs stop. For `TENANT_PURGE_DAYS` (30) days the owner can restore it: "Deleted salons" on the "Create your
salon" screen (where an owner with no other salon lands) and in Settings → Your data, or
`POST /api/v1/me/tenants/{id}/restore`; after the window the API answers 410 and the salon can't be restored. Then the
tenant-worker erases it for good: it ends the salon's platform subscription at Stripe / Razorpay, gives back its
stylists' Google Calendar access, deletes its files, keeps its platform invoices (6 years, to be confirmed with an
accountant: CRA) labelled with the salon's name and id, deletes all its rows, and deletes the accounts of people who
belonged to no other salon (platform staff are kept). A purge that fails is retried (5 times, backing off), and the daily
sweep (08:00 UTC) purges any salon past its window whose job was lost; `TenantPurgeOverdue` alerts when one is still
there a day later. Every step is in the audit log (`tenant.purged` outlives the salon).

**Manual steps after a purge** (no code does them yet): release the salon's Twilio phone numbers in the Twilio console,
and remove its WhatsApp number from the WhatsApp Business account in Meta Business Manager (the `tenant.purged` audit
row names the salon). To purge one deleted salon now (only if its window is over), or run the sweep now:
```bash
$DC run --rm --entrypoint node tenant-worker dist/ops/tenant-jobs-cli.js purge <tenant id>
```
```bash
$DC run --rm --entrypoint node tenant-worker dist/ops/tenant-jobs-cli.js sweep
```
Backups still hold a purged salon until they expire (30 days more); after a disaster restore the sweep purges it again.
