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

## Checks

`pnpm verify` runs lint, typecheck, unit + integration tests, the production build, and the full Playwright E2E suite.
