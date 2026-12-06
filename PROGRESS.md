# Build progress

## Morning summary
- Phases approved: none yet
- Current phase: **0 — Foundation** (in progress)
- Tests: —
- Mocked (needs your accounts/keys): —
- Stuck / needs your decision: —

## Environment notes (2026-12-07)
- Node 22.23, npm 10.9, corepack (pnpm via corepack), git 2.54, Postgres 16 + Redis 8 (Homebrew, running).
- **Docker not installed**: local dev uses native Postgres/Redis; Docker files are written but not run.
- **pgvector not installed**: `brew install pgvector` when Phase 1 needs it.
- **Disk: only ~2.9 GB free** at start. The supervisor pauses below 1.5 GB.

## Log
- 2026-12-07: Supervisor set up (every 15 min). Phase 0 started.
