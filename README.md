# Salon CRM

Multi-tenant SaaS CRM for salons: bookings, clients, POS, inventory, WhatsApp automation and an AI calling agent.
See [PLAN.md](PLAN.md) for the full design and [PROGRESS.md](PROGRESS.md) for build status.

## Local development (macOS, native services)

Needs Node 22, pnpm (via corepack), and Postgres 16 + Redis running locally (`brew services start postgresql@16 redis`).

```bash
cp .env.example .env
pnpm install
pnpm exec playwright install chromium
pnpm --filter @salon/db db:setup                                            # roles app_user/app_admin + databases
DATABASE_OWNER_URL=postgresql://$USER@localhost:5432/salon_crm pnpm --filter @salon/db migrate:deploy
pnpm --filter @salon/db seed                                                # demo salons glow-studio + urban-edge
pnpm dev
```

### Database rules (packages/db)
- The schema is generated: edit `packages/db/scripts/schema-spec.txt`, run `pnpm --filter @salon/db schema:gen`, then create a migration
  with `prisma migrate diff`. **End every migration with `SELECT app_secure_all();`** so new tables get row-level security,
  composite tenant foreign keys, `updated_at` triggers and grants. The db tests fail if a table is missed.
- Apps connect as `app_user` (RLS applies) and run tenant work inside `withTenant(prisma, tenantId, tx => ...)`.
  `app_admin` bypasses RLS and is for the super-admin panel only. Always create clients with `createPrisma()` (it pins the session to UTC).
- The db tests build their own database (`salon_crm_dbtest`) as a superuser: `PG_SUPER_URL` (default: your OS user on localhost).

| App | URL |
|---|---|
| Dashboard (`apps/web`) | http://localhost:5173 |
| Booking page (`apps/booking`) | http://localhost:5174/b/your-salon |
| API (`apps/api`) | http://localhost:4000/api/v1/health |
| Voice service (`apps/voice`) | http://localhost:4100/api/v1/health |

### Auth settings (apps/api)
- `JWT_ACCESS_SECRET`, `REFRESH_TOKEN_PEPPER` (32+ characters each) and `ENCRYPTION_KEY` (32 bytes, base64) are required;
  `.env.example` has dev-only values. Generate real ones with `openssl rand -base64 48` / `openssl rand -base64 32`.
- Email: `MAIL_TRANSPORT=capture` keeps every mail in Redis; open http://localhost:4000/api/v1/dev/mail to see verification,
  reset and invitation links (never mounted in production). `MAIL_TRANSPORT=resend` + `RESEND_API_KEY` sends for real.
- Sign in with Google: set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` and register
  `${API_PUBLIC_URL}/api/v1/auth/google/callback` as the redirect URI. Without them the endpoint answers 503.

## Checks

`pnpm verify` runs lint, typecheck, unit + integration tests, the production build, and the full Playwright E2E suite.

`pnpm test:live` checks each outside service (email, Google, R2, Turnstile; payments, SMS, WhatsApp and voice as their phases land) with the real keys in `.env`. Without keys every check is skipped. Going live, step by step: [GO_LIVE.md](GO_LIVE.md).
