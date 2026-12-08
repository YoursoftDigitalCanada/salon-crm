// Phase 17 (Dev B): load test of the public booking page's two hot paths, availability and booking (PLAN.md Phase 17
// "load test availability + booking"). Plain Node 22 (fetch), no dependencies; after the agent repo's
// scripts/launch-readiness-load.mjs (fixed request count per concurrency level, p50/p95/p99, failures).
//
//   LOAD_API_URL=http://localhost:4310 LOAD_SLUG=glow-studio node loadtest/run.mjs
//
// It BOOKS REAL APPOINTMENTS in the salon it is pointed at: run it only against a test database (never production).
// The API counts its rate limits per client address: 600 booking-page reads (page + availability) per address per
// minute, then 429 (common/rate-limit.guard.ts), and 20 bookings per address in 10 minutes. Every request here carries
// its own X-Forwarded-For address, which the API trusts (server-kit fastifyOptions.trustProxy), so the limits never
// apply to the test. Through Caddy that header is replaced by the real address: run it against the API itself (inside
// the compose network on the server; GO_LIVE.md §5 "Load test"). Any 429 shows in the statuses and fails the no429
// check. The bot check must be off (CAPTCHA_PROVIDER=none) with no OTP required by the salon.
//
// Phases:
//   1. availability, cold: every request asks for a different (date, service, stylist), so the 30 s cache never helps
//   2. availability, warm: the same few questions again and again (what a busy booking page mostly sees)
//   3. booking: distinct free slots booked concurrently, one client each
//   4. contention: many clients try the SAME slot at once; exactly one may get it (the exclusion constraint)
// Targets (to be confirmed with the owner; GO_LIVE.md §4): availability p95 < 300 ms, booking p95 < 800 ms, no 5xx,
// no double booking. Exit 1 when a target is missed.

const API = (process.env.LOAD_API_URL ?? "http://localhost:4310").replace(/\/$/, "");
const SLUG = process.env.LOAD_SLUG ?? "glow-studio";
const LEVELS = (process.env.LOAD_LEVELS ?? "1,10,25,50").split(",").map(Number);
const PER_LEVEL = Number(process.env.LOAD_REQUESTS ?? 200);
const BOOKINGS = Number(process.env.LOAD_BOOKINGS ?? 100);
const BOOK_CONCURRENCY = Number(process.env.LOAD_BOOK_CONCURRENCY ?? 25);
const CONTENDERS = Number(process.env.LOAD_CONTENDERS ?? 25);
const TARGET = { availabilityP95: 300, bookingP95: 800 };
/**
 * Review item 18 (D69): two bookings for the same stylist are at least the service's duration plus this many minutes
 * apart. The public page doesn't show a service's buffers (services.buffer_before_min / buffer_after_min): set it to
 * the largest buffer of the salon under test (default 30).
 */
const BUFFER_MIN = Number(process.env.LOAD_BUFFER_MIN ?? 30);

const base = `${API}/api/v1/public/${SLUG}`;
let ipN = 0;
const freshIp = () => {
  ipN++;
  return `10.${(ipN >> 16) & 255}.${(ipN >> 8) & 255}.${ipN & 255}`;
};
let phoneN = Date.now() % 100_000;
const phone = () => `98${String(++phoneN % 100_000_000).padStart(8, "0")}`;

function pct(sorted, p) {
  if (!sorted.length) return null;
  return Number(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)].toFixed(1));
}
function summary(name, concurrency, timings, statuses, wallMs) {
  const t = [...timings].sort((a, b) => a - b);
  const count = (pred) => Object.entries(statuses).filter(([s]) => pred(Number(s))).reduce((n, [, c]) => n + c, 0);
  return {
    name,
    concurrency,
    requests: timings.length,
    rps: Number(((timings.length / wallMs) * 1000).toFixed(1)),
    p50: pct(t, 0.5),
    p95: pct(t, 0.95),
    p99: pct(t, 0.99),
    max: t.length ? Number(t[t.length - 1].toFixed(1)) : null,
    statuses,
    errors5xx: count((s) => s >= 500 || s === 0),
  };
}

/** Runs `jobs` (functions returning { status }) with `concurrency` workers; times each. */
async function pool(jobs, concurrency) {
  const timings = [];
  const statuses = {};
  const results = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        const t0 = performance.now();
        let r;
        try {
          r = await jobs[i]();
        } catch (e) {
          r = { status: 0, error: String(e) };
        }
        timings.push(performance.now() - t0);
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        results[i] = r;
      }
    }),
  );
  return { timings, statuses, results, wallMs: performance.now() - started };
}

async function get(url) {
  const r = await fetch(url, { headers: { "x-forwarded-for": freshIp() } });
  const body = await r.json().catch(() => null);
  return { status: r.status, body };
}

async function book(slot, serviceId, staffId, ip = freshIp()) {
  const r = await fetch(`${base}/bookings`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ serviceIds: [serviceId], staffId, startsAt: slot, firstName: "Load", lastName: `Test ${ipN}`, phone: phone() }),
  });
  const body = await r.json().catch(() => null);
  return { status: r.status, body };
}

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function main() {
  const page = await get(base);
  if (page.status !== 200) throw new Error(`GET ${base} answered ${page.status}: ${JSON.stringify(page.body)}`);
  const services = (page.body.services ?? []).filter((s) => !s.capacity || s.capacity <= 1);
  const staff = page.body.staff ?? [];
  if (!services.length) throw new Error("the salon has no services bookable online");
  console.error(`salon ${SLUG}: ${services.length} services, ${staff.length} stylists; API ${API}`);
  const report = { api: API, slug: SLUG, at: new Date().toISOString(), node: process.version, phases: [] };

  // 1 + 2. Availability.
  const combos = [];
  const maxDays = Math.max(2, Number(page.body.booking?.maxAdvanceDays ?? 60));
  for (let d = 1; d <= maxDays; d++) for (const s of services) for (const st of ["any", ...(s.staff ?? []).map((x) => x.id)]) combos.push({ date: day(d), serviceId: s.id, staffId: st });
  combos.sort(() => Math.random() - 0.5);
  let c = 0;
  for (const level of LEVELS) {
    const jobs = Array.from({ length: PER_LEVEL }, () => {
      const q = combos[c++ % combos.length];
      return () => get(`${base}/availability?serviceIds=${q.serviceId}&staffId=${q.staffId}&date=${q.date}`);
    });
    const r = await pool(jobs, level);
    report.phases.push(summary("availability (cold)", level, r.timings, r.statuses, r.wallMs));
  }
  const hot = combos.slice(0, 5);
  for (const level of LEVELS) {
    const jobs = Array.from({ length: PER_LEVEL }, (_, i) => {
      const q = hot[i % hot.length];
      return () => get(`${base}/availability?serviceIds=${q.serviceId}&staffId=${q.staffId}&date=${q.date}`);
    });
    const r = await pool(jobs, level);
    report.phases.push(summary("availability (warm)", level, r.timings, r.statuses, r.wallMs));
  }

  // 3. Bookings: distinct free slots (a stylist each, so no two jobs can want the same chair).
  const svc = services[0];
  // The service's length with this stylist (a stylist may take longer: durationOverride), plus the buffer above.
  const spacingMs = (staffId) => ((svc.staff ?? []).find((x) => x.id === staffId)?.durationMin ?? svc.durationMin ?? 60) * 60_000 + BUFFER_MIN * 60_000;
  const slots = [];
  const lastByStaff = new Map();
  // The second half of the booking window (the salon's maxAdvanceDays), from the far end.
  for (let d = maxDays; d > maxDays / 2 && slots.length < BOOKINGS + 1; d--) {
    const a = await get(`${base}/availability?serviceIds=${svc.id}&staffId=any&date=${day(d)}`);
    for (const s of a.body?.slots ?? []) {
      // Slots of one service overlap in time: a stylist's bookings are kept a whole service plus its buffer apart, so no
      // two bookings ever need the same stylist at once (review item 18).
      const t = Date.parse(s.startsAt);
      const staffId = s.staffIds?.find((id) => Math.abs(t - (lastByStaff.get(id) ?? -Infinity)) >= spacingMs(id));
      if (!staffId) continue;
      lastByStaff.set(staffId, t);
      slots.push({ startsAt: s.startsAt, staffId });
      if (slots.length >= BOOKINGS + 1) break;
    }
  }
  if (slots.length < BOOKINGS + 1) throw new Error(`found only ${slots.length} free slots`);
  const contested = slots.pop();
  const b = await pool(slots.map((s) => () => book(s.startsAt, svc.id, s.staffId)), BOOK_CONCURRENCY);
  const codes = (rs) => rs.filter((r) => r.status !== 201).reduce((o, r) => ((o[r.body?.error?.code ?? r.status] = (o[r.body?.error?.code ?? r.status] ?? 0) + 1), o), {});
  report.phases.push({ ...summary("booking", BOOK_CONCURRENCY, b.timings, b.statuses, b.wallMs), refused: codes(b.results) });

  // 4. Contention: everyone wants the same stylist at the same minute.
  const k = await pool(Array.from({ length: CONTENDERS }, () => () => book(contested.startsAt, svc.id, contested.staffId)), CONTENDERS);
  const won = k.results.filter((r) => r.status === 201).length;
  report.phases.push({ ...summary("contention (same slot)", CONTENDERS, k.timings, k.statuses, k.wallMs), booked: won, refused: codes(k.results) });
  // Review item 18: the API's own word is not enough: the contested time must now be gone from that stylist's free
  // times (one appointment holds it), and the answers must agree (one 201, every other one refused).
  // The salon's own date of that moment can be the UTC date or a day either side: all three are asked.
  const at = Date.parse(contested.startsAt);
  const days = [-1, 0, 1].map((o) => new Date(at + o * 86_400_000).toISOString().slice(0, 10));
  const answers = await Promise.all(days.map((d) => get(`${base}/availability?serviceIds=${svc.id}&staffId=${contested.staffId}&date=${d}`)));
  const after = { status: answers.every((a) => a.status === 200) ? 200 : answers.find((a) => a.status !== 200).status };
  const stillFree = answers.some((a) => (a.body?.slots ?? []).some((x) => Date.parse(x.startsAt) === at));
  report.contested = { startsAt: contested.startsAt, staffId: contested.staffId, booked: won, stillOfferedAfter: stillFree, availabilityStatus: after.status };

  const avail = report.phases.filter((p) => p.name.startsWith("availability"));
  const checks = {
    availabilityP95: Math.max(...avail.map((p) => p.p95 ?? Infinity)) <= TARGET.availabilityP95,
    bookingP95: (report.phases.find((p) => p.name === "booking").p95 ?? Infinity) <= TARGET.bookingP95,
    no5xx: report.phases.every((p) => p.errors5xx === 0),
    // Rate limiting (429) means the test measured the limiter, not the API: see the header comment.
    no429: report.phases.every((p) => !p.statuses[429]),
    allBooked: (b.statuses[201] ?? 0) === slots.length,
    noDoubleBooking: won === 1 && (k.statuses[201] ?? 0) === 1,
    contestedSlotTaken: after.status === 200 && !stillFree,
  };
  report.targets = TARGET;
  report.checks = checks;
  console.log(JSON.stringify(report, null, 2));
  console.error("\nphase                       conc   reqs   rps     p50     p95     p99     max   statuses");
  for (const p of report.phases)
    console.error(
      `${p.name.padEnd(27)} ${String(p.concurrency).padStart(4)} ${String(p.requests).padStart(6)} ${String(p.rps).padStart(6)} ${String(p.p50).padStart(7)} ${String(p.p95).padStart(7)} ${String(p.p99).padStart(7)} ${String(p.max).padStart(7)}   ${JSON.stringify(p.statuses)}`,
    );
  console.error(`\nchecks: ${JSON.stringify(checks)}`);
  if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
