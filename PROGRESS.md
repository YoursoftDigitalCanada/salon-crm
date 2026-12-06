# Build progress

## Morning summary
- Phases approved: **0 (Foundation)**
- Current phase: **1 — Database** (starting)
- Tests: 61 unit/integration + 39 E2E (desktop + mobile), all green
- Mocked (needs your accounts/keys): —
- Stuck / needs your decision: —

## Environment notes (2026-12-07)
- Node 22.23, npm 10.9, corepack (pnpm via corepack), git 2.54, Postgres 16 + Redis 8 (Homebrew, running).
- **Docker not installed**: local dev uses native Postgres/Redis; Docker files are written but not run.
- **pgvector not installed**: `brew install pgvector` when Phase 1 needs it.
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
