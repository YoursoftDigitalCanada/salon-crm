// Phase 13 review fixes in voice.dial and the scans (items 1-4, 8, 13, 16 and the waitlist gap), on a real Postgres:
// DND for promotional calls only, the stuck-dialing sweep, a network error left for the sweep, the re-checks before a
// call is claimed, the booking's branch's calling hours, and the unanswered-waitlist-offer scan.
import type { Fetch } from "@salon/channels";
import { createPrisma, DEMO, type OutboundReason, type PrismaClient } from "@salon/db";
import { handleVoiceJob } from "../src/queues";
import { type DialDeps, dialDue, fakeTwilioCalls, IN_PROGRESS_STALE_MS, isPromotionalCall, NO_SID_STALE_MS, STALE_DIALING_MS, waitlistCallKey } from "../src/voice/dial";
import { callUnansweredWaitlistOffers } from "../src/voice/scans";

const NUMBER = "+15145550961";
/** 12:00 in Kolkata (Glow's zone). */
const NOON = new Date("2026-12-08T06:30:00Z");
const HOUR = 3_600_000;

let admin: PrismaClient;
let app: PrismaClient;
let requests: Array<{ url: string; body: string; method?: string }>;
let fetchImpl: Fetch;
const made = { clients: [] as string[], appts: [] as string[], branches: [] as string[], agent: "", number: "" };
const c: Record<string, string> = {};
let fixture: { branchId: string; serviceId: string; staffId: string; otherStaffId: string };

const deps = (now: Date, over: Partial<DialDeps["env"]> = {}): DialDeps => ({
  prisma: app,
  fetch: fetchImpl,
  now: () => now,
  env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "tok", TWILIO_MACHINE_DETECTION: "DetectMessageEnd", TWILIO_MACHINE_DETECTION_TIMEOUT: 30, VOICE_TENANT_CONCURRENCY: 5, ...over },
});
async function queue(clientId: string, reason: OutboundReason, over: Record<string, unknown> = {}) {
  return (await admin.outboundCall.create({ data: { tenantId: DEMO.glow.id, clientId, reason, source: "manual", scheduledAt: new Date("2026-01-01T00:00:00Z"), ...over } })).id;
}
const row = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id }, include: { call: true } });

let refSeq = 0;
async function booking(clientId: string, startsAt: Date, over: { status?: "pending" | "confirmed" | "no_show" | "cancelled"; branchId?: string; staffId?: string } = {}) {
  const endsAt = new Date(startsAt.getTime() + HOUR);
  const a = await admin.appointment.create({
    data: {
      tenantId: DEMO.glow.id,
      branchId: over.branchId ?? fixture.branchId,
      clientId,
      refCode: `RV${Date.now() % 100000}${refSeq++}`,
      status: over.status ?? "confirmed",
      startsAt,
      endsAt,
      appointmentItems: { create: [{ tenantId: DEMO.glow.id, serviceId: fixture.serviceId, staffId: over.staffId ?? fixture.staffId, startsAt, endsAt, durationMin: 60, status: over.status ?? "confirmed" }] },
    },
  });
  made.appts.push(a.id);
  return a.id;
}

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  const agent = await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Review dialler", status: "live" } });
  made.agent = agent.id;
  made.number = (await admin.phoneNumber.create({ data: { tenantId: DEMO.glow.id, provider: "twilio", e164: NUMBER, agentId: agent.id } })).id;
  const mk = async (key: string, phone: string, extra: Record<string, unknown> = {}) => {
    c[key] = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: `RV ${key}`, phoneE164: phone, ...extra } })).id;
    made.clients.push(c[key]!);
  };
  await mk("dnd", "+919800009601");
  await mk("dndOptin", "+919800009602", { optInMarketing: true });
  await mk("plain", "+919800009603");
  await mk("unsub", "+919800009604", { marketingUnsubscribedAt: new Date("2026-06-01T00:00:00Z") });
  await mk("b1", "+919800009605");
  await mk("b2", "+919800009606");
  await mk("w", "+919800009607");
  for (const e164 of ["+919800009601", "+919800009602"]) await admin.dndCache.upsert({ where: { e164 }, create: { e164, isDnd: true, checkedAt: new Date() }, update: { isDnd: true } });
  const branch = await admin.branch.findFirstOrThrow({ where: { tenantId: DEMO.glow.id, isDefault: true } });
  const item = await admin.appointmentItem.findFirstOrThrow({ where: { tenantId: DEMO.glow.id, deletedAt: null } });
  const other = await admin.staff.findFirstOrThrow({ where: { tenantId: DEMO.glow.id, id: { not: item.staffId }, deletedAt: null } });
  fixture = { branchId: branch.id, serviceId: item.serviceId, staffId: item.staffId, otherStaffId: other.id };
});
afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { clientId: { in: made.clients } } });
  await admin.call.deleteMany({ where: { fromE164: NUMBER } });
  await admin.waitlist.deleteMany({ where: { clientId: { in: made.clients } } });
  await admin.appointmentItem.deleteMany({ where: { appointmentId: { in: made.appts } } });
  await admin.appointment.deleteMany({ where: { id: { in: made.appts } } });
  await admin.staffTimeOff.deleteMany({ where: { tenantId: DEMO.glow.id, reason: "review absence" } });
  await admin.dndCache.deleteMany({ where: { e164: { in: ["+919800009601", "+919800009602"] } } });
  await admin.phoneNumber.deleteMany({ where: { id: made.number } });
  await admin.agent.deleteMany({ where: { id: made.agent } });
  await admin.client.deleteMany({ where: { id: { in: made.clients } } });
  await admin.branch.deleteMany({ where: { id: { in: made.branches } } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});
beforeEach(async () => {
  requests = [];
  fetchImpl = fakeTwilioCalls((r) => requests.push(r));
  await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
});

describe("DND and consent (items 1 and 8)", () => {
  it("promotional: the marketing reasons and a workflow's manual / lead follow-up call; nothing else", () => {
    expect(isPromotionalCall({ reason: "CAMPAIGN", source: "manual" })).toBe(true);
    expect(isPromotionalCall({ reason: "MANUAL", source: "workflow" })).toBe(true);
    expect(isPromotionalCall({ reason: "LEAD_FOLLOW_UP", source: "workflow" })).toBe(true);
    expect(isPromotionalCall({ reason: "MANUAL", source: "manual" })).toBe(false);
    expect(isPromotionalCall({ reason: "PAYMENT_DUE", source: "workflow" })).toBe(false);
    expect(isPromotionalCall({ reason: "PACKAGE_EXPIRY", source: "workflow" })).toBe(false);
  });

  it("a transactional call to a DND number goes; a workflow's manual call needs consent and respects DND", async () => {
    const fb = await queue(c.dnd!, "FEEDBACK");
    const wfDnd = await queue(c.dndOptin!, "MANUAL", { source: "workflow" });
    const wfNoConsent = await queue(c.plain!, "LEAD_FOLLOW_UP", { source: "workflow" });
    const desk = await queue(c.plain!, "MANUAL");
    await dialDue(deps(NOON));
    expect(await row(fb)).toMatchObject({ status: "dialing" });
    expect(await row(wfDnd)).toMatchObject({ status: "skipped", statusReason: "The number is on the do-not-call registry (DND)" });
    expect(await row(wfNoConsent)).toMatchObject({ status: "skipped", statusReason: "No consent to marketing: no opt-in, and no purchase in the last two years" });
    expect(await row(desk)).toMatchObject({ status: "dialing" });
  });

  it("a package-ending call respects an unsubscribe (review log #67), and needs no other consent", async () => {
    const unsub = await queue(c.unsub!, "PACKAGE_EXPIRY");
    const plain = await queue(c.plain!, "PACKAGE_EXPIRY");
    await dialDue(deps(NOON));
    expect(await row(unsub)).toMatchObject({ status: "skipped", statusReason: "The client unsubscribed" });
    expect(await row(plain)).toMatchObject({ status: "dialing" });
  });
});

describe("the stuck-dialing sweep (item 2)", () => {
  it("no CallSid 10 minutes after the claim: back to pending, or failed at the cap; the ringing call row is closed", async () => {
    fetchImpl = async () => {
      throw new TypeError("fetch failed");
    };
    const a = await queue(c.plain!, "REMINDER");
    const b = await queue(c.b1!, "REMINDER", { maxAttempts: 1 });
    await dialDue(deps(NOON));
    expect(await row(a)).toMatchObject({ status: "dialing", attempts: 1 });
    // 9 minutes on: still left alone.
    fetchImpl = fakeTwilioCalls((r) => requests.push(r));
    await dialDue(deps(new Date(NOON.getTime() + NO_SID_STALE_MS - 60_000)));
    expect(await row(a)).toMatchObject({ status: "dialing" });
    const later = new Date(NOON.getTime() + NO_SID_STALE_MS + 1000);
    const r = await dialDue(deps(later, { VOICE_TENANT_CONCURRENCY: 1 }));
    expect(r.swept).toBeGreaterThanOrEqual(2); // other salons' leftovers from earlier suites may be swept too
    const ra = await row(a);
    // Pending again, and (due now, a line free) dialled again in the same run as attempt 2 with a new call row.
    expect(ra).toMatchObject({ status: "dialing", attempts: 2 });
    const rb = await row(b);
    expect(rb).toMatchObject({ status: "failed", statusReason: "No answer from Twilio" });
    expect(rb.call).toMatchObject({ status: "failed", endReason: "failed: no answer from Twilio" });
    expect(await admin.call.count({ where: { fromE164: NUMBER, outboundCalls: { some: { id: a } }, status: "ringing" } })).toBe(1);
    // Final change 3: before it was tried again, Twilio was asked for calls to the client from our number since the
    // claim (a list GET; none found); no single call was read back.
    const gets = requests.filter((q) => q.method === "GET");
    expect(gets.every((q) => q.url.startsWith("https://api.twilio.com/2010-04-01/Accounts/ACtest/Calls.json?"))).toBe(true);
    const asked = gets.map((q) => new URL(q.url).searchParams).find((q) => q.get("To") === "+919800009603");
    expect(asked && Object.fromEntries(asked)).toEqual({ To: "+919800009603", From: NUMBER, "StartTime>": "2026-12-08", PageSize: "20" });
  });

  it("no CallSid, but Twilio did place it (final change 3): its CallSid is kept and the row settled, not dialled again", async () => {
    let posts = 0;
    fetchImpl = async () => {
      posts++;
      throw new TypeError("fetch failed");
    };
    const done = await queue(c.plain!, "REMINDER");
    const live = await queue(c.b1!, "REMINDER");
    await dialDue(deps(NOON));
    expect(posts).toBe(2);
    const later = new Date(NOON.getTime() + NO_SID_STALE_MS + 1000);
    const sidOf = (k: string) => `CA${k.padEnd(32, "0")}`;
    const at = new Date(NOON.getTime() + 2000);
    // An older call to the same number (before the claim) is not this one.
    const old = new Date(NOON.getTime() - 3 * HOUR);
    const listFor = (q: URLSearchParams) =>
      q.get("To") === "+919800009603"
        ? [{ sid: sidOf("aa1"), status: "completed", createdAt: at }, { sid: sidOf("aa0"), status: "completed", createdAt: old }]
        : q.get("To") === "+919800009605"
          ? [{ sid: sidOf("bb1"), status: "in-progress", createdAt: at }]
          : [];
    fetchImpl = async (url, init) => fakeTwilioCalls((r) => requests.push(r), "completed", listFor(new URL(url).searchParams))(url, init);
    await dialDue(deps(later, { VOICE_TENANT_CONCURRENCY: 0 }));
    expect(await row(done)).toMatchObject({ status: "completed", attempts: 1, call: expect.objectContaining({ providerCallSid: sidOf("aa1"), status: "completed", durationS: 0 }) });
    // Still live on Twilio: kept dialing with its CallSid, its line held again; read back by CallSid later.
    expect(await row(live)).toMatchObject({ status: "dialing", attempts: 1, claimedAt: later, call: expect.objectContaining({ providerCallSid: sidOf("bb1"), status: "ringing" }) });
    expect(requests.filter((q) => q.method !== "GET")).toHaveLength(0);
  });

  it("no CallSid and Twilio can't be asked (final change 3): left dialing for the next run, not dialled again", async () => {
    fetchImpl = async () => {
      throw new TypeError("fetch failed");
    };
    const id = await queue(c.plain!, "REMINDER");
    await dialDue(deps(NOON));
    fetchImpl = async () => ({ ok: false, status: 503, text: async () => "" });
    await dialDue(deps(new Date(NOON.getTime() + NO_SID_STALE_MS + 1000), { VOICE_TENANT_CONCURRENCY: 0 }));
    expect(await row(id)).toMatchObject({ status: "dialing", attempts: 1, call: expect.objectContaining({ status: "ringing", providerCallSid: null }) });
  });

  it("answered (in_progress) with no word for over 4 hours (final change 6): read back from Twilio and closed", async () => {
    const id = await queue(c.plain!, "REMINDER");
    await dialDue(deps(NOON));
    const o = await row(id);
    await admin.call.update({ where: { id: o.callId! }, data: { status: "in_progress" } });
    // updated_at is the database's clock (set on every write): the 4 hours count from it.
    const { updatedAt } = await admin.outboundCall.update({ where: { id }, data: { status: "in_progress" } });
    // Just under 4 hours on: not yet.
    await dialDue(deps(new Date(updatedAt.getTime() + IN_PROGRESS_STALE_MS - 60_000), { VOICE_TENANT_CONCURRENCY: 0 }));
    expect(requests.filter((q) => q.method === "GET" && q.url.includes(o.call!.providerCallSid!))).toHaveLength(0);
    await dialDue(deps(new Date(updatedAt.getTime() + IN_PROGRESS_STALE_MS + 1000), { VOICE_TENANT_CONCURRENCY: 0 }));
    expect(requests.filter((q) => q.method === "GET" && q.url.endsWith(`/Calls/${o.call!.providerCallSid}.json`))).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "completed", call: expect.objectContaining({ status: "completed", durationS: 0 }) });
  });

  it("a CallSid and no word for an hour: read back from Twilio and settled as the status callback would", async () => {
    const ids: Record<string, string> = {};
    for (const [k, status] of [["completed", "completed"], ["busy", "busy"], ["failed", "failed"], ["live", "in-progress"]] as const) {
      fetchImpl = fakeTwilioCalls((r) => requests.push(r), status);
      ids[k] = await queue(c[k === "completed" ? "plain" : k === "busy" ? "b1" : k === "failed" ? "b2" : "w"]!, "REMINDER");
      await dialDue(deps(NOON));
      const later = new Date(NOON.getTime() + STALE_DIALING_MS + 1000);
      await dialDue(deps(later, { VOICE_TENANT_CONCURRENCY: 0 }));
      const get = requests.filter((q) => q.method === "GET").at(-1)!;
      expect(get.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/ACtest/Calls/${(await row(ids[k]!)).call!.providerCallSid}.json`);
    }
    const later = new Date(NOON.getTime() + STALE_DIALING_MS + 1000);
    expect(await row(ids.completed!)).toMatchObject({ status: "completed", call: expect.objectContaining({ status: "completed", durationS: 0 }) });
    expect(await row(ids.busy!)).toMatchObject({ status: "pending", statusReason: "busy", scheduledAt: new Date(later.getTime() + 2 * HOUR), call: expect.objectContaining({ status: "busy" }) });
    expect(await row(ids.failed!)).toMatchObject({ status: "failed", statusReason: "failed", call: expect.objectContaining({ status: "failed" }) });
    // Still live on Twilio: holds its line again, read back in another hour.
    expect(await row(ids.live!)).toMatchObject({ status: "dialing", claimedAt: later, call: expect.objectContaining({ status: "ringing" }) });
  });

  it("Twilio has no such call (404): failed, the call row closed", async () => {
    const id = await queue(c.plain!, "REMINDER");
    await dialDue(deps(NOON));
    fetchImpl = async () => ({ ok: false, status: 404, text: async () => JSON.stringify({ code: 20404, message: "The requested resource was not found" }) });
    await dialDue(deps(new Date(NOON.getTime() + STALE_DIALING_MS + 1000), { VOICE_TENANT_CONCURRENCY: 0 }));
    expect(await row(id)).toMatchObject({ status: "failed", call: expect.objectContaining({ status: "failed" }) });
  });
});

describe("Twilio never answering the create (item 3)", () => {
  it("a timeout leaves the row dialing (no requeue, no second request); a refusal still fails it", async () => {
    let posts = 0;
    fetchImpl = async () => {
      posts++;
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    };
    const id = await queue(c.plain!, "REMINDER");
    const r = await dialDue(deps(NOON));
    expect(r).toMatchObject({ dialled: 0, failed: 0, uncertain: 1 });
    expect(await row(id)).toMatchObject({ status: "dialing", attempts: 1, call: expect.objectContaining({ status: "ringing" }) });
    await dialDue(deps(new Date(NOON.getTime() + 5 * 60_000)));
    expect(posts).toBe(1);
  });

  it("a body that never fully arrives, or a non-ChannelError, is uncertain too (final change 1)", async () => {
    // The create's answer starts but its body read times out: unreachable, the row left dialing.
    fetchImpl = async () => ({ ok: true, status: 201, text: async () => Promise.reject(Object.assign(new Error("body timeout"), { name: "TimeoutError" })) });
    const a = await queue(c.plain!, "REMINDER");
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 0, failed: 0, uncertain: 1 });
    expect(await row(a)).toMatchObject({ status: "dialing", attempts: 1, call: expect.objectContaining({ status: "ringing", providerCallSid: null }) });
    // Anything else thrown while placing it (here a broken response object, a TypeError): not Twilio's answer, so the
    // outcome is unknown and the row is left for the sweep, not failed.
    fetchImpl = async () => ({
      ok: true,
      get status(): number {
        throw new TypeError("broken response");
      },
      text: async () => "{}",
    });
    const b = await queue(c.b1!, "REMINDER");
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 0, failed: 0, uncertain: 1 });
    expect(await row(b)).toMatchObject({ status: "dialing", attempts: 1, call: expect.objectContaining({ status: "ringing", providerCallSid: null }) });
  });

  it("502 and 504 from Twilio's create are unreachable: left dialing (final change 2); 503 is still retried", async () => {
    for (const [i, code] of [502, 504].entries()) {
      fetchImpl = async () => ({ ok: false, status: code, text: async () => "" });
      const id = await queue(c[i ? "b1" : "plain"]!, "REMINDER");
      expect(await dialDue(deps(NOON))).toMatchObject({ uncertain: 1, failed: 0 });
      expect(await row(id)).toMatchObject({ status: "dialing", attempts: 1, call: expect.objectContaining({ status: "ringing" }) });
    }
    fetchImpl = async () => ({ ok: false, status: 503, text: async () => "" });
    const id = await queue(c.b2!, "REMINDER");
    await dialDue(deps(NOON));
    expect(await row(id)).toMatchObject({ status: "pending", attempts: 1, statusReason: "Twilio: Twilio answered 503" });
  });
});

describe("re-checks before a call is claimed (item 4) and the attempt cap (item 16)", () => {
  it("REMINDER: a cancelled or already started booking is skipped; a booking ahead is called", async () => {
    const ahead = await booking(c.b1!, new Date("2030-01-10T05:00:00Z"));
    const gone = await booking(c.b2!, new Date("2030-01-10T07:00:00Z"), { status: "cancelled" });
    const started = await booking(c.plain!, new Date(NOON.getTime() - HOUR));
    const a = await queue(c.b1!, "REMINDER", { refType: "appointment", refId: ahead });
    const b = await queue(c.b2!, "REMINDER", { refType: "appointment", refId: gone });
    const s = await queue(c.plain!, "REMINDER", { refType: "appointment", refId: started });
    await dialDue(deps(NOON));
    expect(await row(a)).toMatchObject({ status: "dialing" });
    expect(await row(b)).toMatchObject({ status: "skipped", statusReason: "The booking is no longer on" });
    expect(await row(s)).toMatchObject({ status: "skipped", statusReason: "The booking has already started" });
  });

  it("NO_SHOW: only while the booking is still marked a no-show", async () => {
    const ns = await booking(c.b1!, new Date("2026-12-07T05:00:00Z"), { status: "no_show" });
    const fixed = await booking(c.b2!, new Date("2026-12-07T07:00:00Z"));
    const a = await queue(c.b1!, "NO_SHOW", { refType: "appointment", refId: ns });
    const b = await queue(c.b2!, "NO_SHOW", { refType: "appointment", refId: fixed });
    await dialDue(deps(NOON));
    expect(await row(a)).toMatchObject({ status: "dialing" });
    expect(await row(b)).toMatchObject({ status: "skipped", statusReason: "The booking is no longer marked as a no-show" });
  });

  it("STAFF_ABSENCE_RESCHEDULE: the time off still there, the booking still with that stylist and overlapping it", async () => {
    const at = new Date("2030-02-10T05:00:00Z");
    const off = await admin.staffTimeOff.create({ data: { tenantId: DEMO.glow.id, staffId: fixture.staffId, startsAt: new Date(at.getTime() - HOUR), endsAt: new Date(at.getTime() + 2 * HOUR), reason: "review absence" } });
    const still = await booking(c.b1!, at);
    const moved = await booking(c.b2!, new Date(at.getTime() + 30 * 60_000), { staffId: fixture.otherStaffId });
    const key = (client: string, offId = off.id) => `staff_absence:${offId}:${client}`;
    const a = await queue(c.b1!, "STAFF_ABSENCE_RESCHEDULE", { source: "staff_absence", refType: "appointment", refId: still, dedupeKey: key(c.b1!) });
    const b = await queue(c.b2!, "STAFF_ABSENCE_RESCHEDULE", { source: "staff_absence", refType: "appointment", refId: moved, dedupeKey: key(c.b2!) });
    await dialDue(deps(NOON));
    expect(await row(a)).toMatchObject({ status: "dialing" });
    expect(await row(b)).toMatchObject({ status: "skipped", statusReason: "The booking no longer clashes with the time off" });
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
    await admin.staffTimeOff.update({ where: { id: off.id }, data: { deletedAt: new Date() } });
    const again = await queue(c.b1!, "STAFF_ABSENCE_RESCHEDULE", { source: "staff_absence", refType: "appointment", refId: still, dedupeKey: key(c.b1!) });
    await dialDue(deps(NOON));
    expect(await row(again)).toMatchObject({ status: "skipped", statusReason: "The time off was removed" });
  });

  it("a workflow call whose reason its trigger no longer allows is skipped with the rule's words", async () => {
    const wf = await admin.workflow.create({ data: { tenantId: DEMO.glow.id, name: "Review wf", triggerType: "client.birthday", steps: [] } });
    try {
      const run = await admin.workflowRun.create({ data: { tenantId: DEMO.glow.id, workflowId: wf.id, subjectType: "client", subjectId: c.plain!, runKey: "rv" } });
      const id = await queue(c.plain!, "FEEDBACK", { source: "workflow", refType: "workflow_run", refId: run.id, workflowRunId: run.id });
      await dialDue(deps(NOON));
      expect(await row(id)).toMatchObject({ status: "skipped", statusReason: "A feedback call can only follow a finished visit" });
    } finally {
      await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
      await admin.workflow.delete({ where: { id: wf.id } });
    }
  });

  it("a workflow's REMINDER call on a live booking is still held to its trigger's rule (final change 5)", async () => {
    const wf = await admin.workflow.create({ data: { tenantId: DEMO.glow.id, name: "Review wf reminder", triggerType: "appointment.completed", steps: [] } });
    try {
      const appt = await booking(c.plain!, new Date("2030-02-14T05:00:00Z"));
      const run = await admin.workflowRun.create({ data: { tenantId: DEMO.glow.id, workflowId: wf.id, subjectType: "appointment", subjectId: appt, runKey: "rv-rem" } });
      const id = await queue(c.plain!, "REMINDER", { source: "workflow", refType: "workflow_run", refId: run.id, workflowRunId: run.id });
      await dialDue(deps(NOON));
      expect(await row(id)).toMatchObject({ status: "skipped", statusReason: "Reminder calls go out by themselves when a WhatsApp reminder isn't answered" });
      expect(requests).toHaveLength(0);
    } finally {
      await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
      await admin.workflow.delete({ where: { id: wf.id } });
    }
  });

  it("a row already at its cap fails with max_attempts and is not dialled", async () => {
    const id = await queue(c.plain!, "REMINDER", { attempts: 2, maxAttempts: 2 });
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 0, failed: 1 });
    expect(await row(id)).toMatchObject({ status: "failed", statusReason: "max_attempts", callId: null });
    expect(requests).toHaveLength(0);
  });
});

describe("calling hours of the booking's branch (item 13)", () => {
  it("a call about a booking at a Toronto branch waits for 09:00 Toronto, though the salon's own zone is Kolkata", async () => {
    const tor = await admin.branch.create({ data: { tenantId: DEMO.glow.id, name: "Review Toronto", timezone: "America/Toronto" } });
    made.branches.push(tor.id);
    const appt = await booking(c.b1!, new Date("2030-03-10T15:00:00Z"), { branchId: tor.id });
    const id = await queue(c.b1!, "REMINDER", { refType: "appointment", refId: appt });
    const plain = await queue(c.plain!, "MANUAL");
    // NOON Kolkata = 01:30 Toronto.
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 1, rescheduled: 1 });
    expect(await row(id)).toMatchObject({ status: "pending", scheduledAt: new Date("2026-12-08T14:00:00Z") });
    expect(await row(plain)).toMatchObject({ status: "dialing" });
  });
});

describe("unanswered waitlist offers (gap)", () => {
  it("30 minutes into the hold, unanswered: one WAITLIST_OFFER call per entry and time; none once the hold has ended", async () => {
    const offerStartsAt = new Date("2030-04-10T05:00:00Z");
    const w = await admin.waitlist.create({
      data: { tenantId: DEMO.glow.id, clientId: c.w!, serviceId: fixture.serviceId, dateFrom: new Date("2030-04-01"), dateTo: new Date("2030-04-30"), status: "offered", offeredAt: new Date(NOON.getTime() - 31 * 60_000), offerStartsAt, offerStaffId: fixture.staffId, offerExpiresAt: new Date(NOON.getTime() + HOUR) },
    });
    // 29 minutes in: nothing yet.
    await admin.waitlist.update({ where: { id: w.id }, data: { offeredAt: new Date(NOON.getTime() - 29 * 60_000) } });
    expect(await callUnansweredWaitlistOffers(app, NOON)).toEqual({ found: 0, queued: 0 });
    await admin.waitlist.update({ where: { id: w.id }, data: { offeredAt: new Date(NOON.getTime() - 31 * 60_000) } });
    expect(await handleVoiceJob({ prisma: app, fetch: fetchImpl, now: () => NOON, env: deps(NOON).env, ai: { fetch: fetchImpl as never, apiKey: "k", model: "m" }, message: async () => undefined }, { data: { kind: "waitlist_call" } })).toEqual({ found: 1, queued: 1 });
    expect(await callUnansweredWaitlistOffers(app, NOON)).toEqual({ found: 0, queued: 0 });
    const [o] = await admin.outboundCall.findMany({ where: { tenantId: DEMO.glow.id, reason: "WAITLIST_OFFER" } });
    expect(o).toMatchObject({ clientId: c.w, source: "waitlist", refType: "waitlist", refId: w.id, dedupeKey: waitlistCallKey(w.id, offerStartsAt) });
    expect(o!.dedupeKey).toBe(`waitlist_call:${w.id}:2030-04-10T05:00:00.000Z`);
    // The client answered (booked) before the call went: skipped.
    await admin.waitlist.update({ where: { id: w.id }, data: { status: "booked" } });
    await dialDue(deps(NOON));
    expect(await row(o!.id)).toMatchObject({ status: "skipped", statusReason: "The waitlist offer is no longer held" });
    // A hold that has ended queues nothing.
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
    await admin.waitlist.update({ where: { id: w.id }, data: { status: "offered", offerExpiresAt: NOON } });
    expect(await callUnansweredWaitlistOffers(app, NOON)).toEqual({ found: 0, queued: 0 });
  });

  it("voice.dial skips a waitlist call whose hold ran out, or whose entry was offered another time since", async () => {
    const t1 = new Date("2030-05-10T05:00:00Z");
    const w = await admin.waitlist.create({
      data: { tenantId: DEMO.glow.id, clientId: c.w!, serviceId: fixture.serviceId, dateFrom: new Date("2030-05-01"), dateTo: new Date("2030-05-30"), status: "offered", offeredAt: NOON, offerStartsAt: t1, offerStaffId: fixture.staffId, offerExpiresAt: new Date(NOON.getTime() + HOUR) },
    });
    const ok = await queue(c.w!, "WAITLIST_OFFER", { source: "waitlist", refType: "waitlist", refId: w.id, dedupeKey: waitlistCallKey(w.id, t1) });
    const old = await queue(c.w!, "WAITLIST_OFFER", { source: "waitlist", refType: "waitlist", refId: w.id, dedupeKey: waitlistCallKey(w.id, new Date("2030-05-09T05:00:00Z")) });
    await dialDue(deps(NOON));
    expect(await row(ok)).toMatchObject({ status: "dialing" });
    expect(await row(old)).toMatchObject({ status: "skipped", statusReason: "The waitlist offer is no longer held" });
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
    const late = await queue(c.w!, "WAITLIST_OFFER", { source: "waitlist", refType: "waitlist", refId: w.id, dedupeKey: waitlistCallKey(w.id, t1) });
    await dialDue(deps(new Date(NOON.getTime() + HOUR)));
    expect(await row(late)).toMatchObject({ status: "skipped", statusReason: "The waitlist offer is no longer held" });
  });
});
