# Salon CRM

Multi-tenant SaaS CRM for salons: bookings, clients, POS, inventory, WhatsApp automation and an AI calling agent.
See [PLAN.md](PLAN.md) for the full design and [PROGRESS.md](PROGRESS.md) for build status.

## Local development (macOS, native services)

Needs Node 22, pnpm (via corepack), and Postgres 16 + Redis running locally (`brew services start postgresql@16 redis`).

```bash
cp .env.example .env
pnpm install
pnpm exec playwright install chromium
pnpm dev
```

| App | URL |
|---|---|
| Dashboard (`apps/web`) | http://localhost:5173 |
| Booking page (`apps/booking`) | http://localhost:5174/b/your-salon |
| API (`apps/api`) | http://localhost:4000/api/v1/health |
| Voice service (`apps/voice`) | http://localhost:4100/api/v1/health |

## Checks

`pnpm verify` runs lint, typecheck, unit + integration tests, the production build, and the full Playwright E2E suite.
