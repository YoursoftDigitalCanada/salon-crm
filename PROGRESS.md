# Build progress

## Morning summary
- Phases approved: **0 (Foundation), 1 (Database)**
- Current phase: **2 — Auth & tenancy** (starting)
- Tests: 146 unit/integration (85 of them database tests on real Postgres) + 39 E2E, all green
- Mocked (needs your accounts/keys): —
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
