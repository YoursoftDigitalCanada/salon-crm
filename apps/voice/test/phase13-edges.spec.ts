// QA edge cases for Phase 13 in the voice service: inbound modes at the edges of the salon's hours, every Twilio
// DialCallStatus, forged / unsigned callbacks, forward_only, suspended salons, unknown / other salon / shared-phone
// callers, outbound status callbacks out of order, and the voicemail WhatsApp sent once under duplicate callbacks.
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { twilioSignature } from "@salon/channels";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { OUTBOUND_STATUS_PATH, OUTBOUND_TWIML_PATH, outboundCallbackUrl } from "@salon/shared";
import { Redis } from "ioredis";
import { createApp } from "../src/bootstrap";
import { IncomingCalls, MISSED_MESSAGE, VOICEMAIL_MESSAGE } from "../src/calls/incoming-calls";
import { callFacts } from "../src/calls/receptionist";
import { redisStreamTokens } from "../src/calls/stream-tokens";
import { RecordedVoiceJobs } from "../src/calls/voice-jobs";
import { readEnv } from "../src/env";
import { hangupTwiml, unavailableTwiml } from "../src/telephony/twiml";

const PUBLIC = "https://voice.salon.test";
const TWILIO = "twilio-auth-test";
const N = { after: "+15145550811", overflow: "+15145550812", noAnswer: "+15145550813", fwd: "+15145550814", fwdLocal: "+15145550815", out: "+15145550816", urbanAi: "+15145550817", urbanOver: "+15145550818" };
const DESK = "+15145550899";
const KNOWN = "+14165550811";
const STRANGER = "+14165550812";
const URBAN_CLIENT = "+14165550813";
const SHARED = "+14165550814";
const OUT_CLIENT = "+14165550815";
// Glow (seed): Asia/Kolkata, Mon–Sat 10:00–20:00. Tuesday 2026-12-08.
const KOL = (hhmm: string, day = "2026-12-08") => new Date(`${day}T${hhmm}:00+05:30`);
const NOON = KOL("12:00");

let admin: PrismaClient;
let app: PrismaClient;
let redis: Redis;
let jobs: RecordedVoiceJobs;
let now = NOON;
const ids = { known: "", urbanClient: "", sharedA: "", sharedB: "", household: "", outClient: "", glowAgent: "", urbanAgent: "", outNumber: "" };

const starter = async () => ({ media: () => undefined, stop: async () => undefined });
const calls = (opts: { ai?: boolean } = {}) =>
  new IncomingCalls({ prisma: app, tokens: redisStreamTokens(redis), publicBaseUrl: PUBLIC, twilioAuthToken: TWILIO, exotelSecret: "x", starter: opts.ai === false ? undefined : starter, now: () => now, jobs, routingCacheTtlMs: 0 });

let n = 0;
const sid = () => `CA${Date.now().toString(16)}q${++n}`.padEnd(34, "0");
const ring = (c: IncomingCalls, to: string, from = STRANGER, CallSid = sid()) => c.answer("twilio", { CallSid, From: from, To: to }).then((xml) => ({ xml, CallSid }));
const callBySid = (CallSid: string) => admin.call.findUnique({ where: { providerCallSid: CallSid } });
const dialAction = (xml: string) => /action="([^"]+)"/.exec(xml)?.[1]?.replaceAll("&amp;", "&");
const isStream = (xml: string) => /<Connect><Stream url="wss:\/\/voice\.salon\.test\/ws\/twilio-media\//.test(xml);
const query = (url: string) => Object.fromEntries(new URL(url).searchParams) as { tenant: string; call: string };

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  redis = new Redis(process.env.TEST_REDIS_URL!);
  ids.glowAgent = (await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "QA modes", status: "live" } })).id;
  ids.urbanAgent = (await admin.agent.create({ data: { tenantId: DEMO.urban.id, name: "QA urban", status: "live" } })).id;
  await admin.phoneNumber.createMany({
    data: [
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.after, agentId: ids.glowAgent, mode: "after_hours", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.overflow, agentId: ids.glowAgent, mode: "overflow", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.noAnswer, agentId: ids.glowAgent, mode: "no_answer", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.fwd, agentId: ids.glowAgent, mode: "forward_only", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.fwdLocal, mode: "forward_only", forwardTo: "(514) 555-0899" },
      { tenantId: DEMO.urban.id, provider: "twilio", e164: N.urbanAi, agentId: ids.urbanAgent, mode: "ai_always" },
      { tenantId: DEMO.urban.id, provider: "twilio", e164: N.urbanOver, agentId: ids.urbanAgent, mode: "overflow", forwardTo: DESK },
    ],
  });
  ids.outNumber = (await admin.phoneNumber.create({ data: { tenantId: DEMO.glow.id, provider: "twilio", e164: N.out, agentId: ids.glowAgent } })).id;
  ids.known = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "QA Known", phoneE164: KNOWN } })).id;
  ids.urbanClient = (await admin.client.create({ data: { tenantId: DEMO.urban.id, firstName: "QA UrbanOnly", phoneE164: URBAN_CLIENT } })).id;
  ids.household = (await admin.household.create({ data: { tenantId: DEMO.glow.id, name: "QA family" } })).id;
  ids.sharedA = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "QA Asha", phoneE164: SHARED, householdId: ids.household } })).id;
  ids.sharedB = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "QA Bela", householdId: ids.household, isPrimaryContact: false } })).id;
  ids.outClient = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "QA Out", phoneE164: OUT_CLIENT } })).id;
  // The Urban client has history in Urban: a call with a summary that must never reach Glow's AI.
  const uc = await admin.call.create({ data: { tenantId: DEMO.urban.id, direction: "inbound", fromE164: URBAN_CLIENT, toE164: N.urbanAi, provider: "twilio", providerCallSid: sid(), status: "completed", clientId: ids.urbanClient, createdAt: new Date("2026-11-01T10:00:00Z") } });
  await admin.callSummary.create({ data: { tenantId: DEMO.urban.id, callId: uc.id, summary: "URBAN SECRET balayage", intent: "Urban intent", outcome: "booked", confidence: 0.9 } });
});

afterAll(async () => {
  const clientIds = [ids.known, ids.urbanClient, ids.sharedA, ids.sharedB, ids.outClient];
  await admin.outboundCall.deleteMany({ where: { clientId: { in: clientIds } } });
  await admin.call.deleteMany({ where: { OR: [{ toE164: { in: Object.values(N) } }, { fromE164: { in: Object.values(N) } }] } });
  await admin.phoneNumber.deleteMany({ where: { e164: { in: Object.values(N) } } });
  await admin.agent.deleteMany({ where: { id: { in: [ids.glowAgent, ids.urbanAgent] } } });
  await admin.client.deleteMany({ where: { id: { in: clientIds } } });
  await admin.household.deleteMany({ where: { id: ids.household } });
  await admin.tenant.updateMany({ where: { id: { in: [DEMO.glow.id, DEMO.urban.id] } }, data: { status: "active" } });
  await Promise.all([admin.$disconnect(), app.$disconnect(), redis.quit()]);
});

beforeEach(async () => {
  jobs = new RecordedVoiceJobs();
  now = NOON;
  // Review item 6: a client has one missed-call callback at a time, so each test starts with none open for this
  // file's own callers (final change 9: only the rows this file's tests make, not every demo salon row).
  const own = [ids.known, ids.urbanClient, ids.sharedA, ids.sharedB, ids.outClient].filter(Boolean);
  await admin.outboundCall.deleteMany({ where: { clientId: { in: own }, source: "missed_call" } });
});

describe("after_hours at the edges", () => {
  it("opening 10:00 rings the salon, 09:59 is the AI; closing 19:59 rings the salon, 20:00 is the AI", async () => {
    const c = calls();
    for (const [hhmm, ai] of [
      ["09:59", true],
      ["10:00", false],
      ["19:59", false],
      ["20:00", true],
    ] as const) {
      now = KOL(hhmm);
      const xml = (await ring(c, N.after)).xml;
      expect([hhmm, isStream(xml), xml.includes("<Dial")]).toEqual([hhmm, ai, !ai]);
    }
  });

  it("a branch closure (not salon-wide) and a multi-day closure ending today are closed days", async () => {
    const branch = await admin.branch.findFirstOrThrow({ where: { tenantId: DEMO.glow.id, deletedAt: null, isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] });
    const a = await admin.closure.create({ data: { tenantId: DEMO.glow.id, branchId: branch.id, startsOn: new Date("2026-12-08"), endsOn: new Date("2026-12-08"), reason: "QA branch closure" } });
    try {
      expect(isStream((await ring(calls(), N.after)).xml)).toBe(true);
    } finally {
      await admin.closure.deleteMany({ where: { id: a.id } });
    }
    const b = await admin.closure.create({ data: { tenantId: DEMO.glow.id, startsOn: new Date("2026-12-05"), endsOn: new Date("2026-12-08"), reason: "QA long closure" } });
    try {
      expect(isStream((await ring(calls(), N.after)).xml)).toBe(true);
      now = KOL("12:00", "2026-12-09");
      expect((await ring(calls(), N.after)).xml).toContain("<Dial");
    } finally {
      await admin.closure.deleteMany({ where: { id: b.id } });
    }
  });

  it.each(["busy", "no-answer", "failed", "canceled"])("after_hours in open hours, salon %s: a missed call, never the AI", async (status) => {
    const c = calls();
    const r = await ring(c, N.after, KNOWN);
    const q = query(dialAction(r.xml)!);
    expect(await c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: status })).toBe(unavailableTwiml(MISSED_MESSAGE));
    expect(await callBySid(r.CallSid)).toMatchObject({ status: status === "busy" ? "busy" : status === "failed" ? "failed" : "no_answer", endReason: `missed: ${status}` });
    expect(await admin.outboundCall.count({ where: { refId: q.call, reason: "MISSED_CALL_CALLBACK" } })).toBe(1);
    expect(jobs.messages).toHaveLength(1);
  });
});

describe("overflow / no_answer: every DialCallStatus", () => {
  const cases: Array<[string, "salon" | "ai" | "missed"]> = [
    ["completed", "salon"],
    ["answered", "salon"],
    ["busy", "ai"],
    ["no-answer", "ai"],
    ["failed", "ai"],
    ["canceled", "missed"],
    // No DialCallStatus at all (Twilio always sends one): treated like busy / no-answer (observed, not specified).
    ["", "ai"],
  ];
  for (const mode of ["overflow", "no_answer"] as const) {
    it.each(cases)(`${mode}: DialCallStatus=%s -> %s`, async (status, expected) => {
      const c = calls();
      const r = await ring(c, mode === "overflow" ? N.overflow : N.noAnswer, KNOWN);
      const q = query(dialAction(r.xml)!);
      const xml = await c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: status, DialCallDuration: "7" });
      const saved = await callBySid(r.CallSid);
      if (expected === "salon") {
        expect(xml).toBe(hangupTwiml());
        expect(saved).toMatchObject({ status: "completed", answeredBy: "salon", endReason: "forwarded", durationS: 7 });
      } else if (expected === "ai") {
        expect(isStream(xml)).toBe(true);
        expect(saved).toMatchObject({ status: "ringing" });
      } else {
        expect(xml).toBe(unavailableTwiml(MISSED_MESSAGE));
        expect(saved).toMatchObject({ status: "no_answer", endReason: `missed: ${status || "unknown"}` });
      }
      const cb = await admin.outboundCall.count({ where: { refId: q.call } });
      expect(cb).toBe(expected === "missed" ? 1 : 0);
      expect(jobs.messages).toHaveLength(expected === "missed" ? 1 : 0);
    });
  }

  it("two identical missed dial-results at once: one callback, one WhatsApp", async () => {
    const c = calls();
    const r = await ring(c, N.after, KNOWN);
    const q = query(dialAction(r.xml)!);
    const both = await Promise.all([c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: "no-answer" }), c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: "no-answer" })]);
    expect(both.filter((x) => x === unavailableTwiml(MISSED_MESSAGE))).toHaveLength(1);
    expect(await admin.outboundCall.count({ where: { refId: q.call } })).toBe(1);
    expect(jobs.messages).toHaveLength(1);
  });
});

describe("forward_only", () => {
  it("answered by the salon is saved as forwarded; busy is a missed call with WhatsApp and no AI callback", async () => {
    const c = calls();
    const a = await ring(c, N.fwd, KNOWN);
    const qa = query(dialAction(a.xml)!);
    expect(await c.dialResult(qa.tenant, qa.call, { CallSid: a.CallSid, DialCallStatus: "completed", DialCallDuration: "3" })).toBe(hangupTwiml());
    expect(await callBySid(a.CallSid)).toMatchObject({ status: "completed", answeredBy: "salon" });
    const b = await ring(c, N.fwd, KNOWN);
    const qb = query(dialAction(b.xml)!);
    for (const status of ["busy", "failed"]) {
      const xml = await c.dialResult(qb.tenant, qb.call, { CallSid: b.CallSid, DialCallStatus: status });
      expect(isStream(xml)).toBe(false);
    }
    expect(await callBySid(b.CallSid)).toMatchObject({ status: "busy" });
    expect(await admin.outboundCall.count({ where: { refId: qb.call } })).toBe(0);
    expect(jobs.messages.map((m) => [m.kind, m.clientId])).toEqual([["missed_call", ids.known]]);
  });

  it("forward_to in local format is dialled as E.164; never dialled when it is the caller", async () => {
    const c = calls();
    expect((await ring(c, N.fwdLocal)).xml).toContain(`>${DESK}</Dial>`);
    const self = await ring(c, N.fwdLocal, DESK);
    expect(self.xml).toBe(unavailableTwiml());
    expect(await callBySid(self.CallSid)).toBeNull();
  });
});

describe("the dial-result webhook, forged", () => {
  let http: NestFastifyApplication;
  beforeAll(async () => {
    const env = readEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL!, REDIS_URL: process.env.TEST_REDIS_URL!, VOICE_PUBLIC_URL: PUBLIC, TWILIO_AUTH_TOKEN: TWILIO });
    http = await createApp(env, { logger: false, starter, jobs: new RecordedVoiceJobs() });
    await http.init();
    await http.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => http.close());
  const post = (url: string, params: Record<string, string>, signature?: string) =>
    http.inject({
      method: "POST",
      url: url.slice(PUBLIC.length),
      headers: { "content-type": "application/x-www-form-urlencoded", ...(signature === undefined ? {} : { "x-twilio-signature": signature }) },
      payload: new URLSearchParams(params).toString(),
    });

  it("no signature header, a signature with another token, or signed over other params: 403, the call untouched", async () => {
    const r = await ring(calls(), N.overflow, KNOWN);
    const url = dialAction(r.xml)!;
    const q = query(url);
    const params = { CallSid: r.CallSid, DialCallStatus: "busy" };
    expect((await post(url, params)).statusCode).toBe(403);
    expect((await post(url, params, "")).statusCode).toBe(403);
    expect((await post(url, params, twilioSignature("another-token", url, params))).statusCode).toBe(403);
    expect((await post(url, params, twilioSignature(TWILIO, url, { ...params, DialCallStatus: "completed" }))).statusCode).toBe(403);
    expect(await callBySid(r.CallSid)).toMatchObject({ status: "ringing" });
    expect(await admin.outboundCall.count({ where: { refId: q.call } })).toBe(0);
  });

  it("outbound status / answer: missing or bad signature 403; an unknown CallSid or unknown call, signed, is 204 / hang-up and changes nothing", async () => {
    const p = await placed();
    const statusUrl = outboundCallbackUrl(PUBLIC, OUTBOUND_STATUS_PATH, DEMO.glow.id, p.callId);
    const twimlUrl = outboundCallbackUrl(PUBLIC, OUTBOUND_TWIML_PATH, DEMO.glow.id, p.callId);
    const failed = { CallSid: p.callSid, CallStatus: "failed" };
    expect((await post(statusUrl, failed)).statusCode).toBe(403);
    expect((await post(statusUrl, failed, "nope")).statusCode).toBe(403);
    expect((await post(twimlUrl, { CallSid: p.callSid, AnsweredBy: "machine_start" })).statusCode).toBe(403);
    const unknown = { CallSid: sid(), CallStatus: "failed" };
    expect((await post(statusUrl, unknown, twilioSignature(TWILIO, statusUrl, unknown))).statusCode).toBe(204);
    const ghostUrl = outboundCallbackUrl(PUBLIC, OUTBOUND_STATUS_PATH, DEMO.glow.id, "00000000-0000-4000-8000-000000000000");
    expect((await post(ghostUrl, failed, twilioSignature(TWILIO, ghostUrl, failed))).statusCode).toBe(204);
    const machine = { CallSid: sid(), AnsweredBy: "machine_start" };
    const ans = await post(twimlUrl, machine, twilioSignature(TWILIO, twimlUrl, machine));
    expect([ans.statusCode, ans.body]).toEqual([200, hangupTwiml()]);
    expect(await admin.outboundCall.findUniqueOrThrow({ where: { id: p.outboundId } })).toMatchObject({ status: "dialing", outcome: null });
    expect(await admin.call.findUniqueOrThrow({ where: { id: p.callId } })).toMatchObject({ status: "ringing" });
  });
});

describe("suspended salon", () => {
  it("an incoming call to a suspended / cancelled salon is refused and not saved", async () => {
    for (const status of ["suspended", "cancelled"] as const) {
      await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status } });
      try {
        const r = await ring(calls(), N.urbanAi);
        expect(r.xml).toBe(unavailableTwiml());
        expect(await callBySid(r.CallSid)).toBeNull();
      } finally {
        await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status: "active" } });
      }
    }
  });

  it("suspended between the ring and the dial result: no AI, a missed call", async () => {
    now = new Date("2026-12-08T16:00:00Z"); // 11:00 Toronto
    const c = calls();
    const r = await ring(c, N.urbanOver, STRANGER);
    const q = query(dialAction(r.xml)!);
    await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status: "suspended" } });
    try {
      const xml = await c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: "busy" });
      expect(isStream(xml)).toBe(false);
      expect(xml).toBe(unavailableTwiml(MISSED_MESSAGE));
    } finally {
      await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status: "active" } });
    }
  });

  // Phase 16 review item 12: was "OBSERVED: a read_only salon is still answered by the AI"; a read-only salon's calls
  // now take its no-AI path (the line still answers; the AI doesn't).
  it("a read_only salon is not answered by the AI (phase 16, review item 12)", async () => {
    await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status: "read_only" } });
    try {
      expect(isStream((await ring(calls(), N.urbanAi)).xml)).toBe(false);
    } finally {
      await admin.tenant.update({ where: { id: DEMO.urban.id }, data: { status: "active" } });
    }
  });
});

describe("who is calling", () => {
  it("an unknown caller: no client, no memory; missed -> no WhatsApp and no callback (review item 11: strangers get nothing)", async () => {
    const c = calls({ ai: false });
    const r = await ring(c, N.overflow, STRANGER);
    const q = query(dialAction(r.xml)!);
    expect(await callBySid(r.CallSid)).toMatchObject({ clientId: null });
    await c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: "no-answer" });
    expect(await admin.outboundCall.count({ where: { refId: q.call } })).toBe(0);
    expect(jobs.messages).toEqual([]);
  });

  it("a hidden caller (anonymous): missed -> no WhatsApp and no callback", async () => {
    const c = calls({ ai: false });
    const r = await ring(c, N.overflow, "anonymous");
    const q = query(dialAction(r.xml)!);
    expect(await c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: "busy" })).toBe(unavailableTwiml(MISSED_MESSAGE));
    expect(jobs.messages).toEqual([]);
    expect(await admin.outboundCall.count({ where: { refId: q.call } })).toBe(0);
  });

  it("another salon's client calling this salon: not linked, no memory from the other salon, no callback, no WhatsApp (review item 11)", async () => {
    const c = calls({ ai: false });
    const r = await ring(c, N.overflow, URBAN_CLIENT);
    const q = query(dialAction(r.xml)!);
    expect(await callBySid(r.CallSid)).toMatchObject({ tenantId: DEMO.glow.id, clientId: null });
    const facts = await callFacts(app, { tenantId: DEMO.glow.id, callId: q.call, provider: "twilio", callerE164: URBAN_CLIENT, calledE164: N.overflow, providerCallSid: r.CallSid, agent: { id: "a", name: "A", voice: null, language: "en", persona: null, greeting: null, enabledTools: [], transferNumber: null, vadConfig: {} }, finish: async () => undefined }, NOON);
    expect([facts.caller, facts.memory, facts.sharedPhone]).toEqual([null, null, null]);
    expect(JSON.stringify(facts)).not.toContain("URBAN SECRET");
    await c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: "no-answer" });
    expect(await admin.outboundCall.count({ where: { refId: q.call } })).toBe(0);
    expect(jobs.messages).toEqual([]);
  });

  it("a shared family phone: the call is no one's (review item 5), no memory or name for the AI, the household listed; a missed call is called back for the owner", async () => {
    const c = calls({ ai: false });
    const r = await ring(c, N.overflow, SHARED);
    const q = query(dialAction(r.xml)!);
    expect(await callBySid(r.CallSid)).toMatchObject({ clientId: null });
    const facts = await callFacts(app, { tenantId: DEMO.glow.id, callId: q.call, provider: "twilio", callerE164: SHARED, calledE164: N.overflow, providerCallSid: r.CallSid, agent: { id: "a", name: "A", voice: null, language: "en", persona: null, greeting: null, enabledTools: [], transferNumber: null, vadConfig: {} }, finish: async () => undefined }, NOON);
    expect(facts.caller).toBeNull();
    expect(facts.memory).toBeNull();
    expect(facts.sharedPhone).toContain("QA Asha");
    expect(facts.sharedPhone).toContain("QA Bela");
    await c.dialResult(q.tenant, q.call, { CallSid: r.CallSid, DialCallStatus: "no-answer" });
    expect(await admin.outboundCall.findMany({ where: { refId: q.call }, select: { clientId: true } })).toEqual([{ clientId: ids.sharedA }]);
  });
});

// ---------------------------------------------------------------- outbound
async function placed(over: { attempts?: number; maxAttempts?: number } = {}) {
  const callSid = sid();
  const call = await admin.call.create({
    data: { tenantId: DEMO.glow.id, agentId: ids.glowAgent, phoneNumberId: ids.outNumber, direction: "outbound", fromE164: N.out, toE164: OUT_CLIENT, clientId: ids.outClient, provider: "twilio", providerCallSid: callSid, status: "ringing", startedAt: NOON },
  });
  const o = await admin.outboundCall.create({
    data: { tenantId: DEMO.glow.id, clientId: ids.outClient, callId: call.id, reason: "REMINDER", source: "manual", scheduledAt: NOON, attempts: over.attempts ?? 1, maxAttempts: over.maxAttempts ?? 3, status: "dialing", claimedAt: NOON },
  });
  return { callId: call.id, outboundId: o.id, callSid };
}
const outbound = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id } });
const callRow = (id: string) => admin.call.findUniqueOrThrow({ where: { id } });

describe("outbound status callbacks out of order", () => {
  it("completed, then ringing: stays completed", async () => {
    const p = await placed();
    const c = calls();
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "0" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "ringing" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "in-progress" });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "completed" });
    expect(await callRow(p.callId)).toMatchObject({ status: "completed", endReason: "completed", durationS: 0 });
  });

  it("completed twice: the same rows, endedAt not moved", async () => {
    const p = await placed();
    const c = calls();
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "12" });
    const first = [await outbound(p.outboundId), await callRow(p.callId)];
    now = new Date(NOON.getTime() + 60_000);
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "99" });
    expect([await outbound(p.outboundId), await callRow(p.callId)]).toEqual(first);
  });

  it("no-answer / busy / failed after completed: nothing reopened, no retry", async () => {
    const p = await placed();
    const c = calls();
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "4" });
    for (const s of ["no-answer", "busy", "failed", "canceled"]) await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: s });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "completed", attempts: 1, statusReason: null });
    expect(await callRow(p.callId)).toMatchObject({ status: "completed" });
  });

  it("no-answer on attempt 2 of 2 (max_attempts reached exactly): failed with the count", async () => {
    const p = await placed({ attempts: 2, maxAttempts: 2 });
    await calls().outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "no-answer" });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "failed", statusReason: "no-answer (attempt 2 of 2)" });
  });

  it("an unknown CallSid or call id: ignored, no throw", async () => {
    const p = await placed();
    const c = calls();
    await expect(c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: sid(), CallStatus: "busy" })).resolves.toBeUndefined();
    await expect(c.outboundStatus(DEMO.glow.id, "00000000-0000-4000-8000-000000000000", { CallSid: p.callSid, CallStatus: "busy" })).resolves.toBeUndefined();
    await expect(c.outboundStatus(DEMO.glow.id, p.callId, { CallStatus: "busy" })).resolves.toBeUndefined();
    expect(await outbound(p.outboundId)).toMatchObject({ status: "dialing" });
  });
});

describe("machine answer: the voicemail WhatsApp exactly once", () => {
  it("two machine callbacks at once, then a different AnsweredBy, then completed twice: one message", async () => {
    const p = await placed();
    const c = calls();
    const xs = await Promise.all([
      c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "machine_start" }),
      c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "machine_start" }),
    ]);
    expect(xs.filter((x) => x === unavailableTwiml(VOICEMAIL_MESSAGE))).toHaveLength(1);
    expect(xs.filter((x) => x === hangupTwiml())).toHaveLength(1);
    expect(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "machine_end_beep" })).toBe(hangupTwiml());
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "9" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "9" });
    expect(jobs.messages).toEqual([expect.objectContaining({ kind: "call_voicemail", dedupeKey: `call_voicemail:${p.outboundId}` })]);
    expect(await outbound(p.outboundId)).toMatchObject({ status: "completed", outcome: "voicemail" });
  });

  it("a person first, then a late machine callback: no voicemail message", async () => {
    const p = await placed();
    const c = calls();
    expect(isStream(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" }))).toBe(true);
    // in_progress: the machine branch's conditional update matches (dialing or in_progress) -- check what happens.
    const xml = await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "machine_end_beep" });
    expect(xml).toBe(hangupTwiml());
    expect(jobs.messages).toEqual([]);
    expect(await outbound(p.outboundId)).toMatchObject({ status: "in_progress", outcome: null });
  });
});
