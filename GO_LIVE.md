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
| 1 | Domain on **Cloudflare DNS** + Let's Encrypt (through Caddy, no account) | All hostnames, salon subdomains `{slug}.yourcrm.com`, salons' own domains | Buy the domain, add it to Cloudflare. Certificates: Caddy gets them itself; give it an email for expiry notices | `DNS_MODE=live` (default in production), `CUSTOM_DOMAIN_TARGET=book.yourcrm.com`, optional `CUSTOM_DOMAIN_IPV4` (VPS IP, for salons using a bare domain); on the caddy container: `DOMAIN`, `ACME_EMAIL` | subdomains + custom domains built (`infra/Caddyfile.prod`) |
| 2 | **VPS** (Ubuntu, Docker) | Runs api, voice, worker, web, booking, Caddy | Any provider; 4 vCPU / 8 GB to start | (server) | Phase 17 |
| 3 | **Postgres 16 + pgvector** | Database | On the VPS (Docker image `pgvector/pgvector:pg16`) or managed | `DATABASE_URL`, `DATABASE_ADMIN_URL`, `DATABASE_OWNER_URL` | built |
| 4 | **Redis** | Queues, rate limits, live updates | On the VPS (Docker) or managed | `REDIS_URL` | built |
| 5 | Secrets you generate | Sign-in tokens, encryption | `openssl rand -base64 48` (two), `openssl rand -base64 32` (one) | `JWT_ACCESS_SECRET`, `REFRESH_TOKEN_PEPPER`, `ENCRYPTION_KEY` | built |
| 6 | **Resend** | All email (sign-up, invites, booking confirmations, review requests) | resend.com → API Keys; verify the sending domain | `MAIL_TRANSPORT=resend`, `RESEND_API_KEY`, `MAIL_FROM` | built |
| 7 | **Google Cloud** OAuth client + Calendar API | Sign in with Google; stylists' calendar sync | console.cloud.google.com → Credentials → OAuth client ID (Web); enable Google Calendar API; publish the consent screen | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VITE_GOOGLE_SIGNIN=true` | built |
| 8 | **Cloudflare R2** (2 buckets) | Logos, photos, documents, import/export files | Cloudflare → R2 → buckets (one public with custom domain, one private) → API token | `STORAGE_DRIVER=r2`, `R2_*`, `STORAGE_PUBLIC_URL` | built |
| 9 | **Cloudflare Turnstile** | Bot check on the booking page | Cloudflare → Turnstile → Add site | `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | built |
| 10 | **Stripe** (primary) | Booking deposits (P7), POS card payments (P8), SaaS billing (P16) | Deposits: **each salon** pastes its own secret key and webhook signing secret in Settings → Payments (dashboard.stripe.com → Developers → API keys; Webhooks → add endpoint). For the live check: a test-mode key of your own | `PAYMENTS_MODE=live` (default in production); `LIVE_TEST_STRIPE_SECRET_KEY` (test mode) for `pnpm test:live`; SaaS billing keys come with Phase 16 | deposits built |
| 11 | **Razorpay** (India) | Same as Stripe, for India salons | Each salon: dashboard.razorpay.com → Account & Settings → API keys; Webhooks → add the URL from Settings → Payments with a secret | `LIVE_TEST_RAZORPAY_KEY_ID`, `LIVE_TEST_RAZORPAY_KEY_SECRET` (test mode) for `pnpm test:live` | deposits built |
| 12 | **Twilio** | SMS (main client channel in Canada) and booking codes; phone numbers for the AI receptionist | console.twilio.com → Account SID + Auth Token; buy a Canadian number; A2P/10DLC or toll-free verification for SMS | SMS: added with Phase 10. AI receptionist: the platform's `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `VOICE_PUBLIC_URL` (voice service; the SID puts callers through to the salon) | Phase 10, 12–13 |
| 13 | **MSG91** (India) | SMS in India (DLT registered) | msg91.com → API key, DLT template ids | added with Phase 10 | Phase 10 |
| 14 | **Telegram** | Telegram channel | @BotFather → new bot → token | added with Phase 10 | Phase 10 |
| 15 | **Viber** | Viber channel | Viber partner / bot account → auth token | added with Phase 10 | Phase 10 |
| 16 | **Meta WhatsApp Cloud API** | WhatsApp messages, templates, booking bot (India launch) | Meta Business verification → become a **Tech Provider** (developers.facebook.com → your app → WhatsApp); App settings → Basic (app id, secret); Facebook Login for Business → Configurations → create from the "WhatsApp Embedded Signup" template (configuration id); allowed domains for the JavaScript SDK = the web app's HTTPS host; subscribe the app's WhatsApp webhook (fields `messages`, `account_update`, `message_template_status_update`, `phone_number_quality_update`, and for salons that keep the WhatsApp Business app `smb_message_echoes`, `history`, `smb_app_state_sync`) with the URL below and a verify token you make up. **Each salon** then connects its own number in Settings → Channels → WhatsApp and adds its own payment method in WhatsApp Manager | `META_APP_ID`, `META_APP_SECRET`, `META_ES_CONFIG_ID`, `WHATSAPP_VERIFY_TOKEN` | built (Embedded Signup; sending in Phase 11) |
| 17 | **OpenAI** | AI receptionist (Realtime), WhatsApp AI replies and booking, call summaries | platform.openai.com → API keys; set a monthly spend limit there. Then `AI_MODE=live` (the default in production) | `OPENAI_API_KEY` (optional: `OPENAI_MODEL`, default `gpt-5.2`; `OPENAI_TRANSCRIPTION_MODEL`, default `gpt-4o-transcribe-diarize`, for voice notes; `OPENAI_TIMEOUT_MS`) | WhatsApp AI replies built (Phase 11); voice in Phase 12–13 |
| 18 | **Exotel** (India) | Indian phone numbers for the AI receptionist | Exotel account + KYC + virtual number | `EXOTEL_WEBHOOK_SECRET` (or, without one, `EXOTEL_API_TOKEN`) and `VOICE_PUBLIC_URL` (voice service) | India launch |
| 19 | **Sentry** | Error tracking | sentry.io → projects (api, voice, web, booking) → DSNs | added with Phase 17 | Phase 17 |
| 20 | **Grafana / uptime monitor** | Metrics, alerts, uptime | Grafana Cloud (or self-hosted) + an uptime checker | added with Phase 17 | Phase 17 |
| 21 | **Meta Lead Ads** | Leads from Facebook/Instagram lead forms into Leads (Deals) | The same Meta app as row 16: add the `leads_retrieval`, `pages_manage_metadata`, `pages_show_list` and `pages_read_engagement` permissions (app review); subscribe the app's Page webhook to the `leadgen` field with the URL below and a verify token you make up. **Each salon** then connects its Facebook Page in Integrations → Meta Lead Ads (the person connecting needs the ADVERTISE task on the Page) | `META_APP_ID`, `META_APP_SECRET`, `META_LEADS_VERIFY_TOKEN` | built (Phase 14; checked against a local stand-in; the exact permission list and debug_token answer to be confirmed) |
| 22 | **Web push** | Notifications on staff phones and computers | No account: generate a key pair once with `npx web-push generate-vapid-keys`; set the same three values on the API and the worker. iPhone/iPad need the app added to the Home Screen (iOS 16.4+) | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | built (Phase 14; sends checked against a local stand-in) |

## 2. URLs to register at each provider

| Provider | Register this URL | Why |
|---|---|---|
| Google OAuth client | `${API_PUBLIC_URL}/api/v1/auth/google/callback` | Sign in with Google |
| Google OAuth client | `${API_PUBLIC_URL}/api/v1/gcal/callback` | Connect a stylist's Google Calendar |
| Google Calendar (automatic) | `${API_PUBLIC_URL}/api/v1/webhooks/gcal` | Change notices (needs public HTTPS) |
| Google OAuth consent screen | Authorised domain `yourcrm.com` | Required by Google |
| Cloudflare Turnstile | Hostnames: `book.yourcrm.com`, `*.yourcrm.com` (or "any hostname" for salons' own domains) | Bot check |
| Stripe (each salon, in their own Stripe account) | `${API_PUBLIC_URL}/api/v1/webhooks/stripe/{tenantId}`: shown with a Copy button in Settings → Payments. Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired` | Deposit paid / checkout expired |
| Razorpay (each India salon) | `${API_PUBLIC_URL}/api/v1/webhooks/razorpay/{tenantId}` (shown in Settings → Payments). Events: `payment_link.paid`, `payment_link.expired`, `payment_link.cancelled` | Deposit paid / link expired |
| Meta app → WhatsApp → Configuration | Callback URL `${API_PUBLIC_URL}/api/v1/hooks/whatsapp`, verify token = `WHATSAPP_VERIFY_TOKEN`; fields `messages`, `account_update`, `message_template_status_update`, `phone_number_quality_update`, and for salons that keep the WhatsApp Business app `smb_message_echoes`, `history`, `smb_app_state_sync` | One URL for every salon's WhatsApp messages and delivery statuses (signed with the app secret) |
| Meta app → Facebook Login for Business → Settings | Allowed domains for the JavaScript SDK: the web app's HTTPS host | Embedded Signup returns the salon's code and ids only to these pages |
| Meta app → Webhooks → Page | Callback URL `${API_PUBLIC_URL}/api/v1/hooks/meta-leads`, verify token = `META_LEADS_VERIFY_TOKEN`; field `leadgen` | New Lead Ads leads reach the right salon (each Page belongs to one salon) |
| Twilio → Phone Numbers → each AI receptionist number → Voice configuration | A call comes in: Webhook `${VOICE_PUBLIC_URL}/api/v1/twilio/incoming`, HTTP POST | The voice service finds the salon from the dialled number and streams the call to the AI (signed with the Auth Token; the stream URL it answers with is made per call) |
| Exotel → the virtual number's call flow | The flow's step that hands the call to an outside URL: `${VOICE_PUBLIC_URL}/api/v1/exotel/incoming`, signed with the webhook secret (which Exotel step does this is to be confirmed in the Exotel dashboard at the India launch; the AI agent's code doesn't say) | Same, for Indian numbers (the stream URL carries a per-call token made with the secret) |
| Telegram, Viber | Webhook URLs are added here by the phase that builds each one | — |

## 3. DNS records (Cloudflare)

| Name | Type | Points to | For |
|---|---|---|---|
| `app` | A | VPS IP | Dashboard |
| `api` | A | VPS IP | API |
| `book` | A | VPS IP | Booking site (`book.yourcrm.com/b/{slug}`) |
| `*` | A | VPS IP | Salon subdomains (`{slug}.yourcrm.com`); Caddy issues their certificates on demand |
| `voice` | A | VPS IP | Voice service (phone providers' webhooks, media streams) |
| `files` | CNAME (R2 custom domain) | set up from the R2 bucket page | Public files (logos) |
| Resend records | TXT / MX / CNAME | exactly as Resend shows for your sending domain (SPF, DKIM, return path) | Email deliverability |
| `_dmarc` | TXT | `v=DMARC1; p=none; rua=mailto:you@yourcrm.com` (tighten later) | Email deliverability |
| A salon's own domain | CNAME (by the salon, at their DNS) | `book.yourcrm.com` (= `CUSTOM_DOMAIN_TARGET`); a bare domain (glowstudio.ca) uses an A record to `CUSTOM_DOMAIN_IPV4` | Custom booking domain. The salon also adds `_salon-verify.<domain>` TXT `salon-verify=…`; both records are shown in Settings → Online booking, and certificates are issued only after it verifies there |

Proxy (orange cloud) off for `*` and `book` so Caddy can answer the certificate challenges.

## 4. Switching on, in order

1. Fill `.env` from `.env.example` with every key from §1 (keep the file only on the server; never commit it).
2. Register the URLs in §2 and create the DNS records in §3.
3. Run the database migrations: `pnpm --filter @salon/db migrate:deploy` (as `DATABASE_OWNER_URL`).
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
   docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile
   ```
   ```bash
   docker compose exec caddy wget -qO- "http://api:4000/api/v1/internal/tls-allowed?domain=example.com"
   ```
   The first must say `Valid configuration`; the second must fail with 404 (example.com is not a salon's). From outside, `https://api.yourcrm.com/api/v1/internal/tls-allowed?domain=x` must also be 404. Then open a test salon's `https://{slug}.yourcrm.com`: the first visit takes a few seconds while Caddy gets the certificate.
6. **Live runs that only work on the real server** (Phase 17 builds and tests them locally first; PLAN.md review log #27):
   - [ ] Production deploy on the VPS (deploy script + compose file), then the smoke test.
   - [ ] Backup and restore drill on the real server.
   - [ ] Sentry receives a test error from each app; Grafana dashboards and uptime alerts fire on a test outage.
   - [ ] 50-call live voice soak on a real Twilio number, then VAD tuning for Canadian English and French.
   - [ ] India launch only: the same soak on an Exotel number (Indian English, Hindi), WhatsApp template sends.
