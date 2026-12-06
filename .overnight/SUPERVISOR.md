# Overnight supervisor: rules for every 15-minute tick

The user is asleep. A recurring job fires every 15 minutes while this session is idle and points here.
Each tick, follow these steps in order. This file is the user's standing instruction for the night (given in chat on 2026-12-07).

## 1. Safety checks first
- Free disk: `df -k ~ | tail -1`. If under **1.5 GB free**: do not install or build anything. Append a `PAUSED: low disk` line to
  `PROGRESS.md` and end the tick. **Never delete the user's files or caches to make room.**
- `pg_isready` and `redis-cli ping` must pass. If not, try `brew services start postgresql@16` / `redis` once, then log and end the tick.
- Read `PROGRESS.md` (bottom) to see the current phase and its state.

## 2. Is the current phase done? (the gate)
Phase N is approved only when **all** of these are true:
1. Every deliverable for phase N on the `Tasks` tab of `PHASE_TRACKER.xlsx` is implemented, **or** it depends on an external account
   the user hasn't set up yet (Meta, Exotel, Twilio, Razorpay, OpenAI, Resend, Google, R2…). In that case it is built against a
   **local fake/mock** of that provider, and the line in `PROGRESS.md` says `MOCKED: <what> (needs <account/key>)`.
2. `pnpm verify` passes from a clean state. It runs lint + typecheck + unit + integration + **the full E2E suite of every phase so far** (regressions included).
3. The work is committed on `main` as `phase N: <phase name>`, tagged with an **annotated** tag (`git tag -a phase-N-done -m ...`), and pushed to `origin` (see §4).

If the gate passes:
- Tick phase N in `PHASE_TRACKER.xlsx` (Phases: Done = ✔, Started/Finished dates; Tasks: ✔ every finished deliverable; leave mocked ones
  unticked and say "mocked" in Notes) with `node .overnight/tick.mjs` or openpyxl. Commit `tracker: phase N done`.
- Append to `PROGRESS.md`: `## Phase N — APPROVED <time>` + test counts + mocks + known issues.
- **Start phase N+1 immediately** in the same tick.

If the gate does not pass: keep working on phase N (fix failures, finish deliverables).

## 3. Testing policy (after every phase, and before approving it)
Write tests **with** the code, not after. Each phase adds:
- **Unit:** pure logic (slot engine, money/tax, permissions, template rendering, parsers).
- **API integration** (real Postgres test DB, migrations applied, seeded with two tenants):
  - happy path; validation errors (400 + field errors); unauthenticated 401; wrong role 403;
  - **cross-tenant: tenant B gets 404 for every tenant A id, on every endpoint** (shared helper, required on every new route);
  - idempotency (same `Idempotency-Key` twice gives one record); concurrency (parallel requests, e.g. two bookings for one slot gives exactly one 201 and one 409);
  - boundaries: empty lists, pagination edges, max lengths, unicode/Hindi names, money rounding, timezone + DST, midnight crossing, leap day;
  - soft-deleted records invisible; audit log written.
- **E2E (Playwright, Chromium only)** against the running web + booking apps + API: the user-visible flows of the phase, including
  error states (bad login, expired token, slot taken, offline POS sync).
- `pnpm verify` runs **all** tests from every phase every time. A failing old test blocks approval.
- **Never** delete, skip (`.skip`/`.only`), or weaken a test or assertion to make it pass. Fix the code. If a test is truly wrong, fix it and
  explain why in `PROGRESS.md`.

## 4. Hard rules (no exceptions overnight)
- Commit messages are plain: **no `Co-Authored-By: Claude` trailer and no Claude/AI attribution of any kind** (user's explicit instruction). Author = the repo's configured git identity.
- Git remote: `origin` = `https://github.com/YoursoftDigitalCanada/salon-crm.git` (the user added it and asked for the push on 2026-12-07).
  **Push `main` + the `phase-N-done` tag only after a phase is APPROVED**, with a plain `git push origin main --follow-tags`.
  Never `--force`, never other branches, no PRs. Before pushing, check `git diff origin/main --stat` and `git grep -nI -E "(sk-|rzp_live|EAA[A-Za-z0-9]{20}|BEGIN (RSA|EC|OPENSSH) PRIVATE KEY)"`
  so no `.env` or secret ever leaves the machine; if anything matches, don't push, log it as `STUCK:`.
  If a push is rejected (remote moved), don't merge or rebase blindly: log `STUCK: push rejected` and keep working locally.
- **Do not create accounts**, sign up, accept terms, or enter any real credentials/API keys anywhere. Use fakes and `.env.example` placeholders.
- Do not touch anything outside `/Users/abhishek/Downloads/Saloon` except: Homebrew/npm/pnpm installs the build needs
  (e.g. `brew install pgvector`, `pnpm install`, `npx playwright install chromium`), the scratchpad, and the local Postgres/Redis.
- Do not modify the original theme zip, the Pronto clone or the ai-agent-platform clone (copy from them).
- Pronto-derived files keep the MIT header comment and are listed in `THIRD_PARTY_NOTICES.md` (PLAN.md §15).
- Local dev runs on **native Postgres 16 + Redis** (Homebrew; Docker is not installed). Docker files are still written and kept correct, but not run.
- If stuck on the same error for 3 attempts, write `STUCK:` with details in `PROGRESS.md`, then try another deliverable of the same phase.
- Keep each tick productive: work until a natural checkpoint (a commit), then end the turn so the next tick can fire.

## 5. Morning report
Keep the top of `PROGRESS.md` current: phases approved, current phase + % of its deliverables, test totals,
everything MOCKED (what account/key the user needs to provide), and anything STUCK that needs a decision.
