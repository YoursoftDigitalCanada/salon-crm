// QA edge cases for Phase 13 in the worker: calling hours in +05:30 and -03:30 zones and across daylight-saving changes,
// per-salon concurrency at its limits, stale claims, attempts and Twilio error retries, suspended / closed salons,
// consent and DND per reason, post-call parsing / size limits / re-runs, and the workflow call-reason matrix.
import { CALL_OUTCOMES, fakeCallAi, SUMMARY_INSTRUCTIONS, type AiFetch } from "@salon/ai-tools";
import type { Fetch } from "@salon/channels";
import { createPrisma, DEMO, type OutboundReason, type PrismaClient } from "@salon/db";
import { callReasonAllowed, type CallSegment, CALL_REASON_TRIGGERS, type VoiceMessageJob, WORKFLOW_CALL_REASONS, WORKFLOW_TRIGGERS, workflowSaveSchema, type WorkflowTrigger } from "@salon/shared";
import { inCallingWindow, nextCallingStart } from "../src/voice/calling-window";
import { voiceConsentOf } from "../src/voice/consent";
import { type DialDeps, dialDue, fakeTwilioCalls, PROVIDER_RETRY_MS, STALE_DIALING_MS } from "../src/voice/dial";
import { postCall, type PostCallDeps } from "../src/voice/post-call";

const GLOW_NUMBER = "+15145550971";
const URBAN_NUMBER = "+15145550972";
const SJ_NUMBER = "+15145550973";
/** Kolkata is UTC+05:30 all year. */
const KOL = (hhmmss: string, day = "2026-12-08") => new Date(new Date(`${day}T${hhmmss.length === 5 ? `${hhmmss}:00` : hhmmss}+05:30`).getTime());
const NOON = KOL("12:00");

let admin: PrismaClient;
let app: PrismaClient;
let requests: Array<{ url: string; body: string }>;
let fetchImpl: Fetch;
const clients: Record<string, string> = {};
const made = { agents: [] as string[], numbers: [] as string[], clients: [] as string[], households: [] as string[] };
let sj: { tenantId: string; branchId: string; clientId: string } | null = null;

const deps = (now: Date, over: Partial<DialDeps["env"]> = {}): DialDeps => ({
  prisma: app,
  fetch: fetchImpl,
  now: () => now,
  env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "tok", TWILIO_MACHINE_DETECTION: "Enable", TWILIO_MACHINE_DETECTION_TIMEOUT: 3, VOICE_TENANT_CONCURRENCY: 2, ...over },
});

async function queue(tenantId: string, clientId: string, reason: OutboundReason = "REMINDER", over: Record<string, unknown> = {}) {
  return (await admin.outboundCall.create({ data: { tenantId, clientId, reason, source: "manual", scheduledAt: new Date("2026-01-01T00:00:00Z"), ...over } })).id;
}
const row = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id }, include: { call: true } });

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  for (const [tenantId, e164] of [
    [DEMO.glow.id, GLOW_NUMBER],
    [DEMO.urban.id, URBAN_NUMBER],
  ] as const) {
    const agent = await admin.agent.create({ data: { tenantId, name: "QA dialler", status: "live" } });
    made.agents.push(agent.id);
    made.numbers.push((await admin.phoneNumber.create({ data: { tenantId, provider: "twilio", e164, agentId: agent.id } })).id);
  }
  const mk = async (key: string, tenantId: string, phone: string | null, extra: Record<string, unknown> = {}) => {
    clients[key] = (await admin.client.create({ data: { tenantId, firstName: `QA ${key}`, phoneE164: phone, ...extra } })).id;
    made.clients.push(clients[key]!);
  };
  for (let i = 0; i < 7; i++) await mk(`g${i}`, DEMO.glow.id, `+9198000097${String(i).padStart(2, "0")}`);
  await mk("dnd", DEMO.glow.id, "+919800009790");
  await mk("dndOptin", DEMO.glow.id, "+919800009791", { optInMarketing: true });
  await mk("implied", DEMO.glow.id, "+919800009792", { lastVisitAt: new Date("2024-12-08T00:00:00Z") });
  await mk("lapsed", DEMO.glow.id, "+919800009793", { lastVisitAt: new Date("2024-12-07T23:59:59Z") });
  await mk("u0", DEMO.urban.id, "+14165550970");
  await mk("u1", DEMO.urban.id, "+14165550971");
  await mk("u2", DEMO.urban.id, "+14165550972");
  for (const e164 of ["+919800009790", "+919800009791"]) await admin.dndCache.upsert({ where: { e164 }, create: { e164, isDnd: true, checkedAt: new Date() }, update: { isDnd: true } });

  // A salon in Newfoundland (UTC-03:30 / -02:30 in summer).
  const t = await admin.tenant.create({ data: { name: "QA St John's", slug: `qa-stjohns-${Date.now()}`, timezone: "America/St_Johns", status: "active" } });
  const b = await admin.branch.create({ data: { tenantId: t.id, name: "Water St", timezone: "America/St_Johns", isDefault: true } });
  const agent = await admin.agent.create({ data: { tenantId: t.id, name: "QA SJ", status: "live" } });
  made.agents.push(agent.id);
  made.numbers.push((await admin.phoneNumber.create({ data: { tenantId: t.id, provider: "twilio", e164: SJ_NUMBER, agentId: agent.id } })).id);
  const c = await admin.client.create({ data: { tenantId: t.id, firstName: "QA Nfld", phoneE164: "+17095550970" } });
  made.clients.push(c.id);
  sj = { tenantId: t.id, branchId: b.id, clientId: c.id };
});

afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { clientId: { in: made.clients } } });
  await admin.call.deleteMany({ where: { OR: [{ fromE164: { in: [GLOW_NUMBER, URBAN_NUMBER, SJ_NUMBER] } }, { toE164: "+15145550979" }] } });
  await admin.memoryFact.deleteMany({ where: { clientId: { in: made.clients } } });
  await admin.dndCache.deleteMany({ where: { e164: { in: ["+919800009790", "+919800009791"] } } });
  await admin.phoneNumber.deleteMany({ where: { id: { in: made.numbers } } });
  await admin.agent.deleteMany({ where: { id: { in: made.agents } } });
  await admin.client.deleteMany({ where: { id: { in: made.clients } } });
  await admin.household.deleteMany({ where: { id: { in: made.households } } });
  if (sj) {
    await admin.branch.deleteMany({ where: { tenantId: sj.tenantId } }).catch(() => undefined);
    await admin.tenant.deleteMany({ where: { id: sj.tenantId } }).catch(() => undefined);
  }
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});

beforeEach(async () => {
  requests = [];
  fetchImpl = fakeTwilioCalls((r) => requests.push(r));
  await admin.outboundCall.deleteMany({ where: { tenantId: { in: [DEMO.glow.id, DEMO.urban.id, ...(sj ? [sj.tenantId] : [])] } } });
});

describe("calling window (pure)", () => {
  it("Asia/Kolkata (+05:30): 08:59:59 out, 09:00 in, 20:59:59 in, 21:00:00 out", () => {
    expect(inCallingWindow(KOL("08:59:59"), "Asia/Kolkata")).toBe(false);
    expect(inCallingWindow(KOL("09:00:00"), "Asia/Kolkata")).toBe(true);
    expect(inCallingWindow(KOL("20:59:59"), "Asia/Kolkata")).toBe(true);
    expect(inCallingWindow(KOL("21:00:00"), "Asia/Kolkata")).toBe(false);
    expect(nextCallingStart(KOL("21:00:00"), "Asia/Kolkata")).toEqual(new Date("2026-12-09T03:30:00Z"));
    expect(nextCallingStart(KOL("23:59:59"), "Asia/Kolkata")).toEqual(new Date("2026-12-09T03:30:00Z"));
    // 00:00 local is 18:30Z the day before: the 09:00 is the same local day.
    expect(nextCallingStart(new Date("2026-12-08T18:30:00Z"), "Asia/Kolkata")).toEqual(new Date("2026-12-09T03:30:00Z"));
  });

  it("America/St_Johns (-03:30 in winter, -02:30 in summer)", () => {
    const z = "America/St_Johns";
    // 09:00 NST = 12:30Z; 21:00 NST = 00:30Z the next UTC day.
    expect(inCallingWindow(new Date("2026-12-08T12:29:59Z"), z)).toBe(false);
    expect(inCallingWindow(new Date("2026-12-08T12:30:00Z"), z)).toBe(true);
    expect(inCallingWindow(new Date("2026-12-09T00:29:59Z"), z)).toBe(true);
    expect(inCallingWindow(new Date("2026-12-09T00:30:00Z"), z)).toBe(false);
    expect(nextCallingStart(new Date("2026-12-09T00:30:00Z"), z)).toEqual(new Date("2026-12-09T12:30:00Z"));
    // Summer: 09:00 NDT = 11:30Z.
    expect(inCallingWindow(new Date("2026-07-01T11:29:00Z"), z)).toBe(false);
    expect(inCallingWindow(new Date("2026-07-01T11:30:00Z"), z)).toBe(true);
    // Spring forward 2026-03-08: 21:30 NST on the 7th (01:00Z) -> 09:00 NDT on the 8th (11:30Z).
    expect(nextCallingStart(new Date("2026-03-08T01:00:00Z"), z)).toEqual(new Date("2026-03-08T11:30:00Z"));
    // Fall back 2026-11-01: 21:30 NDT on Oct 31 (00:00Z Nov 1) -> 09:00 NST on Nov 1 (12:30Z).
    expect(nextCallingStart(new Date("2026-11-01T00:00:00Z"), z)).toEqual(new Date("2026-11-01T12:30:00Z"));
  });

  it("America/Toronto, both DST days and the days around them", () => {
    const z = "America/Toronto";
    // Spring forward day, 01:30 EST (06:30Z, before the change): the same day's 09:00 EDT = 13:00Z.
    expect(nextCallingStart(new Date("2026-03-08T06:30:00Z"), z)).toEqual(new Date("2026-03-08T13:00:00Z"));
    // Spring forward day, 03:30 EDT (07:30Z, just after it): still 13:00Z.
    expect(nextCallingStart(new Date("2026-03-08T07:30:00Z"), z)).toEqual(new Date("2026-03-08T13:00:00Z"));
    // The evening of the spring-forward day: 21:00 EDT (01:00Z on the 9th) -> 09:00 EDT on the 9th.
    expect(nextCallingStart(new Date("2026-03-09T01:00:00Z"), z)).toEqual(new Date("2026-03-09T13:00:00Z"));
    // The day before spring forward, 21:00 EST (02:00Z on the 8th) -> 09:00 EDT on the 8th.
    expect(nextCallingStart(new Date("2026-03-08T02:00:00Z"), z)).toEqual(new Date("2026-03-08T13:00:00Z"));
    // Fall back: the repeated 01:30 (05:30Z EDT and 06:30Z EST) both -> 09:00 EST = 14:00Z.
    expect(nextCallingStart(new Date("2026-11-01T05:30:00Z"), z)).toEqual(new Date("2026-11-01T14:00:00Z"));
    expect(nextCallingStart(new Date("2026-11-01T06:30:00Z"), z)).toEqual(new Date("2026-11-01T14:00:00Z"));
    // The day before fall back: 09:00 EDT (13:00Z) in, 08:59 out; the evening of fall back: 21:00 EST = 02:00Z Nov 2.
    expect(inCallingWindow(new Date("2026-10-31T13:00:00Z"), z)).toBe(true);
    expect(inCallingWindow(new Date("2026-10-31T12:59:00Z"), z)).toBe(false);
    expect(inCallingWindow(new Date("2026-11-02T01:59:59Z"), z)).toBe(true);
    expect(inCallingWindow(new Date("2026-11-02T02:00:00Z"), z)).toBe(false);
    expect(nextCallingStart(new Date("2026-11-02T02:00:00Z"), z)).toEqual(new Date("2026-11-02T14:00:00Z"));
  });
});

describe("calling window in the dialer", () => {
  it("Kolkata: a row due at 20:59:59 is dialled; at 21:00:00 it moves to the next 09:00", async () => {
    const a = await queue(DEMO.glow.id, clients.g0!);
    expect(await dialDue(deps(KOL("20:59:59")))).toMatchObject({ dialled: 1 });
    expect(await row(a)).toMatchObject({ status: "dialing", attempts: 1 });
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
    const b = await queue(DEMO.glow.id, clients.g0!);
    expect(await dialDue(deps(KOL("21:00:00")))).toMatchObject({ dialled: 0, rescheduled: 1 });
    expect(await row(b)).toMatchObject({ status: "pending", attempts: 0, scheduledAt: new Date("2026-12-09T03:30:00Z"), statusReason: "Outside calling hours (09:00–21:00)" });
    expect(requests).toHaveLength(1);
  });

  it("St John's salon: 20:59:59 NST dialled; 21:00:00 NST waits for 09:00 NST", async () => {
    const a = await queue(sj!.tenantId, sj!.clientId);
    expect(await dialDue(deps(new Date("2026-12-09T00:29:59Z")))).toMatchObject({ dialled: 1 });
    expect(await row(a)).toMatchObject({ status: "dialing" });
    await admin.outboundCall.deleteMany({ where: { tenantId: sj!.tenantId } });
    const b = await queue(sj!.tenantId, sj!.clientId);
    await dialDue(deps(new Date("2026-12-09T00:30:00Z")));
    expect(await row(b)).toMatchObject({ status: "pending", scheduledAt: new Date("2026-12-09T12:30:00Z") });
  });

  it("Toronto salon on the fall-back night waits for 09:00 EST (14:00Z), then is dialled", async () => {
    const id = await queue(DEMO.urban.id, clients.u0!);
    await dialDue(deps(new Date("2026-11-01T01:30:00Z"))); // 21:30 EDT Oct 31
    expect(await row(id)).toMatchObject({ status: "pending", scheduledAt: new Date("2026-11-01T14:00:00Z") });
    expect((await dialDue(deps(new Date("2026-11-01T13:59:00Z")))).dialled).toBe(0);
    expect((await dialDue(deps(new Date("2026-11-01T14:00:00Z")))).dialled).toBe(1);
  });

  it("OBSERVED: a salon closed that day (Sunday / a closure) is still called inside 09:00–21:00", async () => {
    // Glow (seed) is closed on Sundays. 2026-12-13 is a Sunday.
    const id = await queue(DEMO.glow.id, clients.g0!);
    expect((await dialDue(deps(KOL("12:00", "2026-12-13")))).dialled).toBe(1);
    expect(await row(id)).toMatchObject({ status: "dialing" });
    // A closure day for the whole salon.
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
    const closure = await admin.closure.create({ data: { tenantId: DEMO.glow.id, startsOn: new Date("2026-12-08"), endsOn: new Date("2026-12-08"), reason: "QA closure" } });
    try {
      const id2 = await queue(DEMO.glow.id, clients.g1!);
      expect((await dialDue(deps(NOON))).dialled).toBe(1);
      expect(await row(id2)).toMatchObject({ status: "dialing" });
    } finally {
      await admin.closure.deleteMany({ where: { id: closure.id } });
    }
  });
});

describe("concurrency", () => {
  it("VOICE_TENANT_CONCURRENCY=1: one dialled, the rest wait", async () => {
    const ids = [await queue(DEMO.glow.id, clients.g0!), await queue(DEMO.glow.id, clients.g1!)];
    expect(await dialDue(deps(NOON, { VOICE_TENANT_CONCURRENCY: 1 }))).toMatchObject({ dialled: 1 });
    expect((await Promise.all(ids.map(row))).map((o) => o.status).sort()).toEqual(["dialing", "pending"]);
  });

  it("VOICE_TENANT_CONCURRENCY=5: five of six dialled", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await queue(DEMO.glow.id, clients[`g${i}`]!, "REMINDER", { scheduledAt: new Date(Date.UTC(2026, 0, 1, 0, i)) }));
    expect(await dialDue(deps(NOON, { VOICE_TENANT_CONCURRENCY: 5 }))).toMatchObject({ dialled: 5 });
    expect((await Promise.all(ids.map(row))).map((o) => o.status)).toEqual(["dialing", "dialing", "dialing", "dialing", "dialing", "pending"]);
    expect(requests).toHaveLength(5);
  });

  it("another salon's dialing / in-progress rows don't use this salon's lines", async () => {
    await queue(DEMO.urban.id, clients.u0!, "REMINDER", { status: "dialing", claimedAt: NOON, attempts: 1 });
    await queue(DEMO.urban.id, clients.u1!, "REMINDER", { status: "in_progress", claimedAt: NOON, attempts: 1 });
    await queue(DEMO.glow.id, clients.g0!);
    await queue(DEMO.glow.id, clients.g1!);
    // NOON Kolkata is 01:30 in Toronto: Urban has no due rows anyway.
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 2 });
  });

  it("this salon's in-progress row holds a line; a dialing row with no CallSid claimed over 10 minutes ago doesn't, and is swept back to pending (review item 2)", async () => {
    const live = await queue(DEMO.glow.id, clients.g0!, "REMINDER", { status: "in_progress", claimedAt: new Date(NOON.getTime() - 30 * 60_000), attempts: 1 });
    const stale = await queue(DEMO.glow.id, clients.g1!, "REMINDER", { status: "dialing", claimedAt: new Date(NOON.getTime() - STALE_DIALING_MS - 1000), attempts: 1 });
    const ids = [await queue(DEMO.glow.id, clients.g2!), await queue(DEMO.glow.id, clients.g3!)];
    // 2 lines, 1 held by the live call: one goes.
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 1 });
    expect((await Promise.all(ids.map(row))).filter((o) => o.status === "dialing")).toHaveLength(1);
    // Review item 2: no CallSid and claimed over 10 minutes ago: back to pending (attempts left), behind the older rows.
    expect(await row(stale)).toMatchObject({ status: "pending", attempts: 1, statusReason: "No answer from Twilio" });
    expect(await row(live)).toMatchObject({ status: "in_progress" });
  });

  it("a skipped row doesn't take a line: concurrency 1, first due is DND, the next one is dialled in the same run", async () => {
    // Review item 1: DND skips promotional calls only, so the DND row is a campaign call.
    const dnd = await queue(DEMO.glow.id, clients.dnd!, "CAMPAIGN", { scheduledAt: new Date("2026-01-01T00:00:00Z") });
    const ok = await queue(DEMO.glow.id, clients.g0!, "REMINDER", { scheduledAt: new Date("2026-01-01T00:01:00Z") });
    expect(await dialDue(deps(NOON, { VOICE_TENANT_CONCURRENCY: 1 }))).toMatchObject({ dialled: 1, skipped: 1 });
    expect(await row(dnd)).toMatchObject({ status: "skipped" });
    expect(await row(ok)).toMatchObject({ status: "dialing" });
  });
});

describe("suspended salon", () => {
  it("rows of a suspended (or cancelled) salon are not dialled and stay pending", async () => {
    for (const status of ["suspended", "cancelled"] as const) {
      await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.urban.id } });
      await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status } });
      try {
        const id = await queue(DEMO.urban.id, clients.u0!);
        expect(await dialDue(deps(new Date("2026-12-08T15:00:00Z")))).toMatchObject({ dialled: 0, skipped: 0 });
        expect(await row(id)).toMatchObject({ status: "pending", attempts: 0 });
        expect(requests).toHaveLength(0);
      } finally {
        await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status: "active" } });
      }
    }
  });
});

describe("attempts and Twilio errors", () => {
  const down: Fetch = async () => ({ ok: false, status: 503, text: async () => "" });

  it("5xx retries are capped at max_attempts: 3 requests, then failed, and no 4th", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return { ok: false, status: 503, text: async () => "" };
    };
    const id = await queue(DEMO.glow.id, clients.g0!);
    let t = NOON.getTime();
    for (let i = 1; i <= 3; i++) {
      await dialDue(deps(new Date(t)));
      const o = await row(id);
      expect(o.attempts).toBe(i);
      expect(o.status).toBe(i < 3 ? "pending" : "failed");
      t += PROVIDER_RETRY_MS;
    }
    expect((await row(id)).statusReason).toBe("Twilio: Twilio answered 503");
    await dialDue(deps(new Date(t + PROVIDER_RETRY_MS)));
    expect(calls).toBe(3);
  });

  it("max_attempts reached exactly (2 of 2) on a 5xx: failed, not pending", async () => {
    fetchImpl = down;
    const id = await queue(DEMO.glow.id, clients.g0!, "REMINDER", { attempts: 1, maxAttempts: 2 });
    await dialDue(deps(NOON));
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 2 });
  });

  it("429 is retried in 5 minutes; a network error leaves the row dialing for the sweep (review item 3); missing Twilio settings fail at once", async () => {
    fetchImpl = async () => ({ ok: false, status: 429, text: async () => JSON.stringify({ code: 20429, message: "Too Many Requests" }) });
    const a = await queue(DEMO.glow.id, clients.g0!);
    await dialDue(deps(NOON));
    expect(await row(a)).toMatchObject({ status: "pending", attempts: 1, scheduledAt: new Date(NOON.getTime() + PROVIDER_RETRY_MS), claimedAt: null });
    fetchImpl = async () => {
      throw new TypeError("fetch failed");
    };
    const b = await queue(DEMO.glow.id, clients.g1!);
    expect(await dialDue(deps(NOON))).toMatchObject({ uncertain: 1 });
    const rb = await row(b);
    expect(rb).toMatchObject({ status: "dialing", attempts: 1 });
    // Final change 9: its call row is left ringing too (no CallSid), for the sweep to settle.
    expect(await admin.call.findUnique({ where: { id: rb.callId! } })).toMatchObject({ status: "ringing", providerCallSid: null });
    await admin.outboundCall.update({ where: { id: b }, data: { status: "completed" } });
    fetchImpl = fakeTwilioCalls((r) => requests.push(r));
    const c = await queue(DEMO.glow.id, clients.g2!);
    await dialDue(deps(NOON, { TWILIO_ACCOUNT_SID: "" }));
    expect(await row(c)).toMatchObject({ status: "failed", statusReason: expect.stringMatching(/^Twilio: Twilio isn't set up/) });
    expect(requests).toHaveLength(0);
  });

  it("a pending row whose attempts already equal max_attempts is not dialled again: failed, max_attempts (review item 16)", async () => {
    const id = await queue(DEMO.glow.id, clients.g0!, "REMINDER", { attempts: 3, maxAttempts: 3 });
    await dialDue(deps(NOON));
    const o = await row(id);
    expect({ status: o.status, attempts: o.attempts, statusReason: o.statusReason }).toEqual({ status: "failed", attempts: 3, statusReason: "max_attempts" });
    expect(requests).toHaveLength(0);
  });
});

describe("consent and DND", () => {
  it("every marketing reason without consent is skipped with its reason saved", async () => {
    const ids: Record<string, string> = {};
    for (const [i, r] of (["REACTIVATION", "REBOOK_DUE", "BIRTHDAY", "CAMPAIGN"] as const).entries()) ids[r] = await queue(DEMO.glow.id, clients[`g${i}`]!, r);
    await dialDue(deps(NOON, { VOICE_TENANT_CONCURRENCY: 5 }));
    for (const id of Object.values(ids)) expect(await row(id)).toMatchObject({ status: "skipped", statusReason: "No consent to marketing: no opt-in, and no purchase in the last two years", callId: null });
    expect(requests).toHaveLength(0);
  });

  it("implied consent: a visit exactly two years back (start of the UTC day) counts; a second earlier doesn't", async () => {
    const now = new Date("2026-12-08T06:30:00Z");
    expect(voiceConsentOf({ optInMarketing: false, marketingUnsubscribedAt: null, lastVisitAt: new Date("2024-12-08T00:00:00Z") }, now.getTime())).toEqual({ ok: true, basis: "implied" });
    expect(voiceConsentOf({ optInMarketing: false, marketingUnsubscribedAt: null, lastVisitAt: new Date("2024-12-07T23:59:59Z") }, now.getTime()).ok).toBe(false);
    const a = await queue(DEMO.glow.id, clients.implied!, "BIRTHDAY");
    const b = await queue(DEMO.glow.id, clients.lapsed!, "BIRTHDAY");
    await dialDue(deps(now, { VOICE_TENANT_CONCURRENCY: 5 }));
    expect(await row(a)).toMatchObject({ status: "dialing" });
    expect(await row(b)).toMatchObject({ status: "skipped" });
  });

  it("DND (review items 1 and 8): promotional calls are skipped, even for an opted-in client; transactional ones go", async () => {
    // Promotional: the marketing reasons, and a workflow's manual / lead follow-up call.
    const promotional: Array<[OutboundReason, string]> = [["REBOOK_DUE", "manual"], ["REACTIVATION", "manual"], ["BIRTHDAY", "manual"], ["CAMPAIGN", "manual"], ["LEAD_FOLLOW_UP", "workflow"], ["MANUAL", "workflow"]];
    for (const [reason, source] of promotional) {
      await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
      const id = await queue(DEMO.glow.id, clients.dndOptin!, reason, { source });
      await dialDue(deps(NOON));
      expect([reason, (await row(id)).status, (await row(id)).statusReason]).toEqual([reason, "skipped", "The number is on the do-not-call registry (DND)"]);
    }
    const transactional: OutboundReason[] = ["REMINDER", "FEEDBACK", "NO_SHOW", "WAITLIST_OFFER", "LEAD_FOLLOW_UP", "STAFF_ABSENCE_RESCHEDULE", "PAYMENT_DUE", "PACKAGE_EXPIRY", "MANUAL"];
    for (const reason of transactional) {
      await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
      const id = await queue(DEMO.glow.id, clients.dndOptin!, reason);
      await dialDue(deps(NOON));
      expect([reason, (await row(id)).status]).toEqual([reason, "dialing"]);
    }
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
    const cb = await queue(DEMO.glow.id, clients.dndOptin!, "MISSED_CALL_CALLBACK");
    await dialDue(deps(NOON));
    expect(await row(cb)).toMatchObject({ status: "dialing" });
  });
});

// ---------------------------------------------------------------- post-call
const SALON = "+15145550979";
let messages: VoiceMessageJob[];
/** A Responses API stand-in: the summary request gets `summary()`'s text, the facts request `facts`. */
function scriptedAi(summary: () => string | null, facts = '{"facts":[]}', seen?: Array<{ instructions: string; size: number }>): AiFetch {
  return async (_url, init) => {
    const req = JSON.parse(init.body) as { instructions: string; input: Array<{ content: string }> };
    seen?.push({ instructions: req.instructions, size: req.input.map((m) => m.content).join("").length });
    const text = req.instructions === SUMMARY_INSTRUCTIONS ? summary() : facts;
    if (text === null) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }] }) };
  };
}
const pdeps = (fetch: AiFetch, message?: PostCallDeps["message"]): PostCallDeps => ({ prisma: app, ai: { fetch, apiKey: "k", model: "m" }, message: message ?? (async (m) => void messages.push(m)) });
const SEG: CallSegment[] = [
  { speaker: "caller", text: "Hi, please call me back about my booking. I prefer mornings.", startMs: 0, endMs: 2000 },
  { speaker: "agent", text: "Sure.", startMs: 2000, endMs: 3000 },
];
async function callFor(clientId: string | null, tenantId = DEMO.glow.id) {
  return (await admin.call.create({ data: { tenantId, direction: "inbound", fromE164: "+919800009700", toE164: SALON, provider: "twilio", status: "completed", clientId, startedAt: NOON, durationS: 30 } })).id;
}

describe("post-call edges", () => {
  beforeEach(() => {
    messages = [];
  });

  it("the AI answers with no JSON at all: an error, so the job retries; nothing saved, no follow-up (review item 10)", async () => {
    const callId = await callFor(clients.g0!);
    const o = await queue(DEMO.glow.id, clients.g0!, "REMINDER", { callId, status: "completed" });
    await expect(postCall(pdeps(scriptedAi(() => "Sorry, I can't help with that.")), { tenantId: DEMO.glow.id, callId, segments: SEG })).rejects.toThrow("The AI's call summary was not JSON");
    expect(await admin.callSummary.findUnique({ where: { callId } })).toBeNull();
    expect(await row(o)).toMatchObject({ outcome: null });
    expect(messages).toEqual([]);
  });

  it("JSON with unknown outcome / sentiment / types: normalised and saved (no enum error)", async () => {
    const callId = await callFor(clients.g0!);
    const ai = scriptedAi(() => JSON.stringify({ summary: 42, intent: ["x"], sentiment: "ecstatic", outcome: "voicemail", nextAction: 7, followUpRequired: "false", confidenceScore: "abc" }));
    await postCall(pdeps(ai), { tenantId: DEMO.glow.id, callId, segments: SEG });
    const s = await admin.callSummary.findUniqueOrThrow({ where: { callId } });
    expect(s).toMatchObject({ summary: "Summary unavailable.", intent: "General Inquiry", sentiment: "neutral", outcome: "no_outcome", nextAction: null, confidence: 0.7 });
    expect(CALL_OUTCOMES).not.toContain("voicemail");
    // Review item 10: only true or "true" is a follow-up; the string "false" is not.
    expect(s.followUpRequired).toBe(false);
  });

  it("a very long transcript: 500 segments of 4 000 characters kept, the summary request cut at 45 000 characters", async () => {
    const callId = await callFor(clients.g1!);
    const long: CallSegment[] = Array.from({ length: 650 }, (_, i) => ({ speaker: i % 2 ? "agent" : "caller", text: `${i} ${"x".repeat(5000)}`, startMs: i * 1000, endMs: i * 1000 + 900 }));
    const seen: Array<{ instructions: string; size: number }> = [];
    const r = await postCall(pdeps(scriptedAi(() => '{"summary":"long","outcome":"info"}', '{"facts":[]}', seen)), { tenantId: DEMO.glow.id, callId, segments: long });
    expect(r.segments).toBe(500);
    expect(await admin.callTranscriptSegment.count({ where: { callId } })).toBe(500);
    const longest = await admin.callTranscriptSegment.findFirstOrThrow({ where: { callId }, orderBy: { startMs: "asc" } });
    expect(longest.text.length).toBe(4000);
    const summaryReq = seen.find((s) => s.instructions === SUMMARY_INSTRUCTIONS)!;
    expect(summaryReq.size).toBeLessThan(45_000 + 500);
    // Review item 13: the facts request is cut at the same 45 000 characters.
    const factsReq = seen.find((s) => s.instructions !== SUMMARY_INSTRUCTIONS)!;
    expect(factsReq.size).toBeLessThan(45_000 + 500);
  });

  it("re-run after the AI failed the first time: one summary, the segments once, one follow-up key", async () => {
    const callId = await callFor(clients.g2!);
    let n = 0;
    const ai = scriptedAi(() => (++n === 1 ? null : JSON.stringify({ summary: "S", outcome: "booked", followUpRequired: true, nextAction: "Call back", confidenceScore: 0.9 })), '{"facts":[{"factType":"PREFERENCE","factKey":"time","factValue":"mornings","confidence":0.9}]}');
    await expect(postCall(pdeps(ai), { tenantId: DEMO.glow.id, callId, segments: SEG })).rejects.toThrow();
    expect(await admin.callSummary.count({ where: { callId } })).toBe(0);
    expect(await admin.callTranscriptSegment.count({ where: { callId } })).toBe(2);
    await postCall(pdeps(ai), { tenantId: DEMO.glow.id, callId, segments: SEG });
    await postCall(pdeps(ai), { tenantId: DEMO.glow.id, callId, segments: SEG });
    expect(await admin.callSummary.count({ where: { callId } })).toBe(1);
    expect(await admin.callTranscriptSegment.count({ where: { callId } })).toBe(2);
    expect(await admin.memoryFact.count({ where: { sourceCallId: callId } })).toBe(1);
    expect(messages.map((m) => m.dedupeKey)).toEqual([`call_follow_up:${callId}`, `call_follow_up:${callId}`]);
  });

  it("re-run after the follow-up message failed: rows saved once, the message retried with the same key", async () => {
    const callId = await callFor(clients.g3!);
    const ai = scriptedAi(() => JSON.stringify({ summary: "S", outcome: "info", followUpRequired: true }));
    let fail = true;
    const msg = async (m: VoiceMessageJob) => {
      if (fail) throw new Error("redis down");
      messages.push(m);
    };
    await expect(postCall(pdeps(ai, msg), { tenantId: DEMO.glow.id, callId, segments: SEG })).rejects.toThrow("redis down");
    expect(await admin.callSummary.count({ where: { callId } })).toBe(1);
    fail = false;
    await postCall(pdeps(ai, msg), { tenantId: DEMO.glow.id, callId, segments: SEG });
    expect(await admin.callSummary.count({ where: { callId } })).toBe(1);
    expect(messages).toEqual([expect.objectContaining({ kind: "call_follow_up", dedupeKey: `call_follow_up:${callId}` })]);
  });

  it("a re-run with a different answer updates the one summary and the outbound outcome, unless that is voicemail (review item 10)", async () => {
    const callId = await callFor(clients.g4!);
    const o = await queue(DEMO.glow.id, clients.g4!, "REMINDER", { callId, status: "completed" });
    await postCall(pdeps(scriptedAi(() => '{"summary":"first","outcome":"booked"}')), { tenantId: DEMO.glow.id, callId, segments: SEG });
    await postCall(pdeps(scriptedAi(() => '{"summary":"second","outcome":"cancelled"}')), { tenantId: DEMO.glow.id, callId, segments: SEG });
    expect(await admin.callSummary.findMany({ where: { callId }, select: { summary: true, outcome: true } })).toEqual([{ summary: "second", outcome: "cancelled" }]);
    expect(await row(o)).toMatchObject({ outcome: "cancelled" });
    // A voicemail outcome is never overwritten.
    const vm = await callFor(clients.g5!);
    const ov = await queue(DEMO.glow.id, clients.g5!, "REMINDER", { callId: vm, status: "completed", outcome: "voicemail" });
    await postCall(pdeps(scriptedAi(() => '{"summary":"x","outcome":"booked"}')), { tenantId: DEMO.glow.id, callId: vm, segments: SEG });
    expect(await row(ov)).toMatchObject({ outcome: "voicemail" });
  });

  it("a WhatsApp follow-up only when needed: not without followUpRequired, not for a client without a number, deleted or with a local number", async () => {
    const no = await callFor(clients.g0!);
    await postCall(pdeps(scriptedAi(() => '{"summary":"s","followUpRequired":false}')), { tenantId: DEMO.glow.id, callId: no, segments: SEG });
    const follow = () => pdeps(scriptedAi(() => '{"summary":"s","followUpRequired":true}'));
    const nophone = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "QA nophone" } });
    const local = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "QA local", phoneE164: "09800009799" } });
    const gone = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "QA gone", phoneE164: "+919800009798", deletedAt: new Date() } });
    made.clients.push(nophone.id, local.id, gone.id);
    for (const c of [nophone.id, local.id, gone.id]) expect((await postCall(follow(), { tenantId: DEMO.glow.id, callId: await callFor(c), segments: SEG })).followUp).toBe(false);
    expect(messages).toEqual([]);
    // A deleted client gets no memory facts either.
    expect(await admin.memoryFact.count({ where: { clientId: gone.id } })).toBe(0);
    const yes = await callFor(clients.g1!);
    expect((await postCall(follow(), { tenantId: DEMO.glow.id, callId: yes, segments: SEG })).followUp).toBe(true);
    expect(messages).toHaveLength(1);
  });

  it("no duplicate timeline rows: the call has one summary row after several runs (the timeline joins one per call)", async () => {
    const callId = await callFor(clients.g6!);
    const ai = { fetch: fakeCallAi(), apiKey: "fake", model: "fake-model" };
    for (let i = 0; i < 3; i++) await postCall({ prisma: app, ai, message: async (m) => void messages.push(m) }, { tenantId: DEMO.glow.id, callId, segments: SEG });
    const rows = await admin.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM calls c LEFT JOIN call_summaries s ON s.call_id = c.id WHERE c.id = $1::uuid`, callId);
    expect(Number(rows[0]!.n)).toBe(1);
    expect(await admin.memoryFact.count({ where: { sourceCallId: callId } })).toBe(1);
  });
});

// ---------------------------------------------------------------- workflow call reasons
describe("workflow call reasons: each of the 14 with an allowed and a disallowed trigger", () => {
  const days = (t: WorkflowTrigger) => (t === "client.no_visit" ? 30 : t === "client.package_expiring" || t === "client.membership_ending" ? 7 : undefined);
  const save = (reason: string, triggerType: WorkflowTrigger) => workflowSaveSchema.safeParse({ name: "x", triggerType, triggerConfig: days(triggerType) ? { days: days(triggerType) } : {}, steps: [{ type: "ai_call", reason }] });
  const expected: Record<string, { ok: WorkflowTrigger | null; bad: WorkflowTrigger | null }> = {
    reactivation: { ok: "client.no_visit", bad: "appointment.completed" },
    feedback: { ok: "appointment.completed", bad: "client.birthday" },
    rebook_due: { ok: "client.rebook_due", bad: "client.no_visit" },
    reminder: { ok: null, bad: "appointment.completed" },
    no_show: { ok: "appointment.no_show", bad: "appointment.completed" }, // the appointment.no_show trigger (coordinator's go-ahead)
    waitlist_offer: { ok: null, bad: "client.birthday" },
    lead_follow_up: { ok: "client.birthday", bad: null },
    missed_call_callback: { ok: null, bad: "appointment.completed" },
    staff_absence_reschedule: { ok: null, bad: "appointment.completed" },
    payment_due: { ok: "appointment.completed", bad: "client.rebook_due" },
    package_expiry: { ok: "client.membership_ending", bad: "appointment.completed" },
    birthday: { ok: "client.birthday", bad: "client.no_visit" },
    campaign: { ok: "client.package_expiring", bad: null },
    manual: { ok: "client.rebook_due", bad: null },
  };

  it.each(WORKFLOW_CALL_REASONS.map((r) => [r]))("%s", (reason) => {
    const e = expected[reason]!;
    if (e.ok) expect([e.ok, save(reason, e.ok).success]).toEqual([e.ok, true]);
    if (e.bad) {
      const r = save(reason, e.bad);
      expect(r.success).toBe(false);
      expect(r.success ? null : r.error.issues.map((i) => [i.path.join("."), i.message])).toEqual([["steps.0.reason", CALL_REASON_TRIGGERS[reason].message]]);
    }
    // The schema and callReasonAllowed agree for every trigger.
    for (const t of WORKFLOW_TRIGGERS) expect([reason, t, save(reason, t).success]).toEqual([reason, t, callReasonAllowed(reason, t)]);
    // Reasons the system queues itself are never allowed from any trigger; "any trigger" reasons always are.
    if (e.ok === null) for (const t of WORKFLOW_TRIGGERS) expect(callReasonAllowed(reason, t)).toBe(false);
    if (e.bad === null) for (const t of WORKFLOW_TRIGGERS) expect(callReasonAllowed(reason, t)).toBe(true);
  });
});
