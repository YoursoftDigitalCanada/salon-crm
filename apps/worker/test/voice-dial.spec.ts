// Phase 13 voice.dial on a real Postgres (RLS): calling hours in the salon's zone (Glow: Asia/Kolkata; Urban:
// America/Toronto, with its daylight-saving days), per-salon concurrency (N+1 due, N dialled; another salon not held
// up), one claim per row even with two workers at once, DND / consent / "called again" skips with the reason, Twilio
// errors, and the request Twilio gets.
import { createPrisma, DEMO, type OutboundReason, type PrismaClient } from "@salon/db";
import { CALL_FROM_MIN, inCallingWindow, nextCallingStart } from "../src/voice/calling-window";
import { type DialDeps, dialDue, fakeTwilioCalls, PROVIDER_RETRY_MS, STALE_DIALING_MS } from "../src/voice/dial";
import { voiceConsentOf } from "../src/voice/consent";

const GLOW_NUMBER = "+15145550901";
const URBAN_NUMBER = "+15145550902";
// Kolkata is UTC+5:30 all year: 09:00 there is 03:30Z.
const KOL = (hhmm: string, day = "2026-12-08") => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(Date.parse(`${day}T00:00:00Z`) + ((h! * 60 + m!) - 330) * 60_000);
};

let admin: PrismaClient;
let app: PrismaClient;
let requests: Array<{ url: string; body: string }>;
let fetchImpl: DialDeps["fetch"];
const clients: Record<string, string> = {};

const deps = (now: Date, over: Partial<DialDeps["env"]> = {}): DialDeps => ({
  prisma: app,
  fetch: fetchImpl,
  now: () => now,
  env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "tok", TWILIO_MACHINE_DETECTION: "Enable", TWILIO_MACHINE_DETECTION_TIMEOUT: 3, VOICE_TENANT_CONCURRENCY: 2, ...over },
});

async function queue(tenantId: string, clientId: string, reason: OutboundReason = "REMINDER", scheduledAt = new Date("2026-01-01T00:00:00Z"), over: { refType?: string; refId?: string } = {}) {
  return (await admin.outboundCall.create({ data: { tenantId, clientId, reason, source: "manual", scheduledAt, ...over } })).id;
}
const row = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id }, include: { call: true } });

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  for (const [tenantId, e164, name] of [
    [DEMO.glow.id, GLOW_NUMBER, "glow"],
    [DEMO.urban.id, URBAN_NUMBER, "urban"],
  ] as const) {
    const agent = await admin.agent.create({ data: { tenantId, name: `Dialler ${name}`, status: "live" } });
    await admin.phoneNumber.create({ data: { tenantId, provider: "twilio", e164, agentId: agent.id } });
  }
  const mk = async (key: string, tenantId: string, phone: string | null, extra: Record<string, unknown> = {}) => {
    clients[key] = (await admin.client.create({ data: { tenantId, firstName: key, phoneE164: phone, ...extra } })).id;
  };
  await mk("a", DEMO.glow.id, "+919800000901");
  await mk("b", DEMO.glow.id, "+919800000902");
  await mk("c", DEMO.glow.id, "+919800000903");
  await mk("dnd", DEMO.glow.id, "+919800000904");
  await mk("optin", DEMO.glow.id, "+919800000905", { optInMarketing: true });
  await mk("unsub", DEMO.glow.id, "+919800000906", { marketingUnsubscribedAt: new Date("2026-06-01T00:00:00Z"), lastVisitAt: new Date("2026-11-01T00:00:00Z") });
  await mk("nophone", DEMO.glow.id, null);
  await mk("u", DEMO.urban.id, "+14165550901");
  await admin.dndCache.create({ data: { e164: "+919800000904", isDnd: true, checkedAt: new Date() } });
});
afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { clientId: { in: Object.values(clients) } } });
  await admin.call.deleteMany({ where: { fromE164: { in: [GLOW_NUMBER, URBAN_NUMBER] } } });
  await admin.call.deleteMany({ where: { toE164: { in: [GLOW_NUMBER] } } });
  await admin.dndCache.deleteMany({ where: { e164: "+919800000904" } });
  // Its numbers and agents go too: another file's salon line (the oldest number is used) must not be one of these.
  const numbers = await admin.phoneNumber.findMany({ where: { e164: { in: [GLOW_NUMBER, URBAN_NUMBER] } }, select: { id: true, agentId: true } });
  await admin.call.deleteMany({ where: { phoneNumberId: { in: numbers.map((n) => n.id) } } });
  await admin.phoneNumber.deleteMany({ where: { id: { in: numbers.map((n) => n.id) } } });
  await admin.agent.deleteMany({ where: { id: { in: numbers.map((n) => n.agentId).filter((x): x is string => !!x) } } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});
beforeEach(async () => {
  requests = [];
  fetchImpl = fakeTwilioCalls((r) => requests.push(r));
  await admin.outboundCall.deleteMany({ where: { tenantId: { in: [DEMO.glow.id, DEMO.urban.id] } } });
});

describe("calling hours", () => {
  it("knows 08:59 / 09:00 and 20:59 / 21:00 on the salon's clock", () => {
    expect(inCallingWindow(KOL("08:59"), "Asia/Kolkata")).toBe(false);
    expect(inCallingWindow(KOL("09:00"), "Asia/Kolkata")).toBe(true);
    expect(inCallingWindow(KOL("20:59"), "Asia/Kolkata")).toBe(true);
    expect(inCallingWindow(KOL("21:00"), "Asia/Kolkata")).toBe(false);
    expect(nextCallingStart(KOL("08:59"), "Asia/Kolkata")).toEqual(KOL("09:00"));
    expect(nextCallingStart(KOL("21:00"), "Asia/Kolkata")).toEqual(KOL("09:00", "2026-12-09"));
    expect(nextCallingStart(KOL("00:10"), "Asia/Kolkata")).toEqual(KOL("09:00"));
    expect(CALL_FROM_MIN).toBe(540);
  });

  it("counts daylight-saving days: the next 09:00 in Toronto across both changes", () => {
    // 2026-03-08: clocks go forward (EST -5 → EDT -4). 22:00 EST on the 7th → 09:00 EDT on the 8th = 13:00Z.
    expect(nextCallingStart(new Date("2026-03-08T03:00:00Z"), "America/Toronto")).toEqual(new Date("2026-03-08T13:00:00Z"));
    // 2026-11-01: clocks go back (EDT → EST). 21:30 EDT on Oct 31 → 09:00 EST on Nov 1 = 14:00Z.
    expect(nextCallingStart(new Date("2026-11-01T01:30:00Z"), "America/Toronto")).toEqual(new Date("2026-11-01T14:00:00Z"));
    // 08:59 EDT on the spring-forward day is outside; 09:00 is inside.
    expect(inCallingWindow(new Date("2026-03-08T12:59:00Z"), "America/Toronto")).toBe(false);
    expect(inCallingWindow(new Date("2026-03-08T13:00:00Z"), "America/Toronto")).toBe(true);
  });

  it("dials at 09:00 and 20:59, and moves a call due at 08:59 or 21:00 to the next 09:00", async () => {
    for (const [at, dialled, next] of [
      ["08:59", false, KOL("09:00")],
      ["09:00", true, null],
      ["20:59", true, null],
      ["21:00", false, KOL("09:00", "2026-12-09")],
    ] as const) {
      await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
      const id = await queue(DEMO.glow.id, clients.a!);
      const r = await dialDue(deps(KOL(at)));
      const o = await row(id);
      if (dialled) {
        expect(r).toMatchObject({ dialled: 1, rescheduled: 0 });
        expect(o).toMatchObject({ status: "dialing", attempts: 1 });
      } else {
        expect(r).toMatchObject({ dialled: 0, rescheduled: 1 });
        expect(o).toMatchObject({ status: "pending", attempts: 0, scheduledAt: next, statusReason: "Outside calling hours (09:00–21:00)" });
      }
    }
  });

  it("uses the salon's own zone: a Toronto salon on a spring-forward night waits for 09:00 EDT", async () => {
    const id = await queue(DEMO.urban.id, clients.u!);
    await dialDue(deps(new Date("2026-03-08T03:00:00Z")));
    expect(await row(id)).toMatchObject({ status: "pending", scheduledAt: new Date("2026-03-08T13:00:00Z") });
    expect((await dialDue(deps(new Date("2026-03-08T13:00:00Z")))).dialled).toBe(1);
  });
});

describe("placing calls", () => {
  const noon = KOL("12:00");

  it("asks Twilio with the salon's number, the client's, our signed callback URLs and machine detection", async () => {
    const id = await queue(DEMO.glow.id, clients.a!);
    await dialDue(deps(noon));
    const o = await row(id);
    expect(o.call).toMatchObject({ direction: "outbound", status: "ringing", fromE164: GLOW_NUMBER, toE164: "+919800000901", clientId: clients.a, provider: "twilio", tenantId: DEMO.glow.id });
    expect(o.call!.providerCallSid).toMatch(/^CA[0-9a-f]{32}$/);
    expect(o.claimedAt).toEqual(noon);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACtest/Calls.json");
    const p = Object.fromEntries(new URLSearchParams(requests[0]!.body));
    expect(p).toEqual({
      To: "+919800000901",
      From: GLOW_NUMBER,
      Url: `https://voice.salon.test/api/v1/twilio/outbound?tenant=${DEMO.glow.id}&call=${o.callId}`,
      Method: "POST",
      StatusCallback: `https://voice.salon.test/api/v1/twilio/outbound-status?tenant=${DEMO.glow.id}&call=${o.callId}`,
      StatusCallbackMethod: "POST",
      StatusCallbackEvent: "initiated ringing answered completed",
      MachineDetection: "Enable",
      MachineDetectionTimeout: "3",
    });
  });

  it("N+1 due with N lines: N dialled, one left for later; another salon is not held up", async () => {
    // Oldest due first.
    const ids = [
      await queue(DEMO.glow.id, clients.a!, "REMINDER", new Date("2026-01-01T00:00:00Z")),
      await queue(DEMO.glow.id, clients.b!, "REMINDER", new Date("2026-01-01T00:01:00Z")),
      await queue(DEMO.glow.id, clients.c!, "REMINDER", new Date("2026-01-01T00:02:00Z")),
    ];
    // 12:00 in Kolkata is 01:30 in Toronto (outside its hours), so Urban's call is due at a Toronto-daytime run.
    const urban = await queue(DEMO.urban.id, clients.u!, "REMINDER", new Date("2026-01-01T00:00:00Z"));
    const at = new Date("2026-12-08T14:30:00Z"); // 20:00 Kolkata, 09:30 Toronto
    const r = await dialDue(deps(at));
    expect(r.dialled).toBe(3);
    const rows = await Promise.all(ids.map(row));
    expect(rows.map((o) => o.status)).toEqual(["dialing", "dialing", "pending"]);
    expect(await row(urban)).toMatchObject({ status: "dialing" });
    // The lines are still busy: the third waits. One frees up: it goes.
    expect((await dialDue(deps(at))).dialled).toBe(0);
    await admin.outboundCall.update({ where: { id: ids[0]! }, data: { status: "completed" } });
    expect((await dialDue(deps(at))).dialled).toBe(1);
    expect(await row(ids[2]!)).toMatchObject({ status: "dialing" });
  });

  it("two workers at once: each row is claimed and dialled once, and the salon's limit holds", async () => {
    const ids = await Promise.all([clients.a!, clients.b!, clients.c!].map((c) => queue(DEMO.glow.id, c)));
    const [x, y] = await Promise.all([dialDue(deps(noon)), dialDue(deps(noon))]);
    expect(x.dialled + y.dialled).toBe(2);
    const rows = await Promise.all(ids.map(row));
    expect(rows.filter((o) => o.status === "dialing")).toHaveLength(2);
    expect(rows.every((o) => o.attempts <= 1)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(await admin.call.count({ where: { fromE164: GLOW_NUMBER, outboundCalls: { some: { id: { in: ids } } } } })).toBe(2);
  });

  it("follows VOICE_TENANT_CONCURRENCY, and a call stuck dialing for an hour no longer holds a line (the sweep reads it back)", async () => {
    const ids = await Promise.all([clients.a!, clients.b!, clients.c!].map((c) => queue(DEMO.glow.id, c)));
    expect((await dialDue(deps(noon, { VOICE_TENANT_CONCURRENCY: 1 }))).dialled).toBe(1);
    expect((await dialDue(deps(new Date(noon.getTime() + STALE_DIALING_MS - 1000), { VOICE_TENANT_CONCURRENCY: 1 }))).dialled).toBe(0);
    expect((await dialDue(deps(new Date(noon.getTime() + STALE_DIALING_MS + 1000), { VOICE_TENANT_CONCURRENCY: 1 }))).dialled).toBe(1);
    // Review item 2: the stuck one was read back from Twilio (the stand-in says completed) and settled.
    expect((await Promise.all(ids.map(row))).map((o) => o.status).sort()).toEqual(["completed", "dialing", "pending"]);
  });

  it("a retry (busy 2 hours ago) is a new attempt with its own call row", async () => {
    const id = await queue(DEMO.glow.id, clients.a!);
    await dialDue(deps(noon));
    const first = await row(id);
    await admin.outboundCall.update({ where: { id }, data: { status: "pending", scheduledAt: new Date(noon.getTime() + 2 * 3_600_000), claimedAt: null } });
    expect((await dialDue(deps(new Date(noon.getTime() + 2 * 3_600_000)))).dialled).toBe(1);
    const second = await row(id);
    expect(second).toMatchObject({ status: "dialing", attempts: 2 });
    expect(second.callId).not.toBe(first.callId);
  });

  it("Twilio refusing the call fails it with Twilio's words; Twilio down tries again in 5 minutes", async () => {
    const id = await queue(DEMO.glow.id, clients.a!);
    fetchImpl = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ code: 21211, message: "The 'To' number is not a valid phone number." }) });
    expect(await dialDue(deps(noon))).toMatchObject({ dialled: 0, failed: 1 });
    const o = await row(id);
    expect(o).toMatchObject({ status: "failed", statusReason: "Twilio: The 'To' number is not a valid phone number. (Twilio 21211)" });
    expect(o.call).toMatchObject({ status: "failed" });
    const id2 = await queue(DEMO.glow.id, clients.b!);
    fetchImpl = async () => ({ ok: false, status: 503, text: async () => "" });
    await dialDue(deps(noon));
    expect(await row(id2)).toMatchObject({ status: "pending", attempts: 1, scheduledAt: new Date(noon.getTime() + PROVIDER_RETRY_MS) });
  });
});

describe("skips, with the reason", () => {
  const noon = KOL("12:00");

  it("DND numbers for promotional calls (review item 1), never the client's own missed call; a client with no number", async () => {
    const dnd = await queue(DEMO.glow.id, clients.dnd!, "CAMPAIGN");
    const nophone = await queue(DEMO.glow.id, clients.nophone!, "REMINDER");
    expect(await dialDue(deps(noon))).toMatchObject({ dialled: 0, skipped: 2 });
    expect(await row(dnd)).toMatchObject({ status: "skipped", statusReason: "The number is on the do-not-call registry (DND)", callId: null });
    expect(await row(nophone)).toMatchObject({ status: "skipped", statusReason: "The client has no phone number" });
    const back = await queue(DEMO.glow.id, clients.dnd!, "MISSED_CALL_CALLBACK");
    await dialDue(deps(noon));
    expect(await row(back)).toMatchObject({ status: "dialing" });
    expect(requests).toHaveLength(1);
  });

  it("marketing reasons need consent (opt-in or a visit in two years, not unsubscribed); service calls don't", async () => {
    const none = await queue(DEMO.glow.id, clients.a!, "REACTIVATION");
    const unsub = await queue(DEMO.glow.id, clients.unsub!, "BIRTHDAY");
    const optin = await queue(DEMO.glow.id, clients.optin!, "CAMPAIGN");
    await dialDue(deps(noon, { VOICE_TENANT_CONCURRENCY: 5 }));
    expect(await row(none)).toMatchObject({ status: "skipped", statusReason: "No consent to marketing: no opt-in, and no purchase in the last two years" });
    expect(await row(unsub)).toMatchObject({ status: "skipped", statusReason: "The client unsubscribed" });
    expect(await row(optin)).toMatchObject({ status: "dialing" });
    const service = await queue(DEMO.glow.id, clients.unsub!, "NO_SHOW");
    await dialDue(deps(noon, { VOICE_TENANT_CONCURRENCY: 5 }));
    expect(await row(service)).toMatchObject({ status: "dialing" });
    expect(voiceConsentOf({ optInMarketing: false, marketingUnsubscribedAt: null, lastVisitAt: new Date("2025-01-01T00:00:00Z") }, Date.parse("2026-12-08T00:00:00Z"))).toEqual({ ok: true, basis: "implied" });
  });

  it("a missed-call callback when the client already called again and got through", async () => {
    const missed = await admin.call.create({ data: { tenantId: DEMO.glow.id, direction: "inbound", fromE164: "+919800000902", toE164: GLOW_NUMBER, provider: "twilio", status: "no_answer", createdAt: new Date(noon.getTime() - 600_000) } });
    const cb = await queue(DEMO.glow.id, clients.b!, "MISSED_CALL_CALLBACK", noon, { refType: "call", refId: missed.id });
    await admin.call.create({ data: { tenantId: DEMO.glow.id, direction: "inbound", fromE164: "+919800000902", toE164: GLOW_NUMBER, provider: "twilio", status: "completed", createdAt: new Date(noon.getTime() - 60_000) } });
    await dialDue(deps(noon));
    expect(await row(cb)).toMatchObject({ status: "skipped", statusReason: "The client called again" });
  });

  it("a salon without a Twilio number with a live agent: the call waits an hour at a time, skipped 24 hours after it was first due (review item 3)", async () => {
    await admin.agent.updateMany({ where: { tenantId: DEMO.urban.id, name: "Dialler urban" }, data: { status: "paused" } });
    try {
      // Due long ago (over 24 hours): skipped at once, as before.
      const old = await queue(DEMO.urban.id, clients.u!);
      const at = new Date("2026-12-08T15:00:00Z");
      await dialDue(deps(at));
      expect(await row(old)).toMatchObject({ status: "skipped", statusReason: "No Twilio number with a live AI agent" });
      // Due now: pending, an hour later, until 24 hours after it was first due.
      const id = await queue(DEMO.urban.id, clients.u!, "REMINDER", at);
      expect(await dialDue(deps(at))).toMatchObject({ rescheduled: 1, skipped: 0 });
      expect(await row(id)).toMatchObject({ status: "pending", scheduledAt: new Date(at.getTime() + 3_600_000), noLineSince: at, statusReason: "No Twilio number with a live AI agent" });
      await dialDue(deps(new Date(at.getTime() + 3_600_000)));
      expect(await row(id)).toMatchObject({ status: "pending", scheduledAt: new Date(at.getTime() + 2 * 3_600_000), noLineSince: at });
      await dialDue(deps(new Date(at.getTime() + 24 * 3_600_000)));
      expect(await row(id)).toMatchObject({ status: "skipped", statusReason: "No Twilio number with a live AI agent" });
    } finally {
      await admin.agent.updateMany({ where: { tenantId: DEMO.urban.id, name: "Dialler urban" }, data: { status: "live" } });
    }
  });
});
