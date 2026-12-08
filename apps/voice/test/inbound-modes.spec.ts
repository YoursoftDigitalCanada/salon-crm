// Phase 13 inbound modes, on a real Postgres (RLS) and Redis: after_hours (the AI outside the salon's hours and on
// closures, in the branch's zone), overflow and no_answer (the salon's phone first, then the AI on busy / no answer /
// failed), forward_only (never the AI), and missed calls (a callback 5 minutes on for a known client, a WhatsApp
// message once). Exotel numbers keep answering only ai_always. Glow Studio (seed): Asia/Kolkata, Mon–Sat 10:00–20:00.
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { twilioSignature } from "@salon/channels";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { Redis } from "ioredis";
import { createApp } from "../src/bootstrap";
import { IncomingCalls, MISSED_MESSAGE } from "../src/calls/incoming-calls";
import { redisStreamTokens } from "../src/calls/stream-tokens";
import { RecordedVoiceJobs } from "../src/calls/voice-jobs";
import { readEnv } from "../src/env";
import { hangupTwiml, unavailableTwiml } from "../src/telephony/twiml";

const PUBLIC = "https://voice.salon.test";
const TWILIO = "twilio-auth-test";
const N = { after: "+15145550301", overflow: "+15145550302", noAnswer: "+15145550303", fwd: "+15145550304", bare: "+15145550305", exotel: "+918047112301" };
const DESK = "+15145550399";
const KNOWN = "+14165550301";
const STRANGER = "+14165550302";
// Tuesday 2026-12-08 in Kolkata (UTC+5:30): 12:00 is open, 21:00 is closed.
const TUE_NOON = new Date("2026-12-08T06:30:00Z");
const TUE_NIGHT = new Date("2026-12-08T15:30:00Z");

let admin: PrismaClient;
let app: PrismaClient;
let redis: Redis;
let jobs: RecordedVoiceJobs;
let now = TUE_NOON;
let knownClientId: string;
let closureId: string | null = null;

const starter = async () => ({ media: () => undefined, stop: async () => undefined });
function calls(opts: { ai?: boolean } = {}) {
  return new IncomingCalls({ prisma: app, tokens: redisStreamTokens(redis), publicBaseUrl: PUBLIC, twilioAuthToken: TWILIO, exotelSecret: "x", starter: opts.ai === false ? undefined : starter, now: () => now, jobs, routingCacheTtlMs: 0 });
}

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  redis = new Redis(process.env.TEST_REDIS_URL!);
  const agent = await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Modes receptionist", status: "live" } });
  const urbanAgent = await admin.agent.create({ data: { tenantId: DEMO.urban.id, name: "Modes urban", status: "live" } });
  await admin.phoneNumber.createMany({
    data: [
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.after, agentId: agent.id, mode: "after_hours", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.overflow, agentId: agent.id, mode: "overflow", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.noAnswer, agentId: agent.id, mode: "no_answer", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.fwd, mode: "forward_only", forwardTo: DESK },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: N.bare, agentId: agent.id, mode: "overflow" },
      { tenantId: DEMO.urban.id, provider: "exotel", e164: N.exotel, agentId: urbanAgent.id, mode: "overflow", forwardTo: "+918047112399" },
    ],
  });
  knownClientId = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "Mira", phoneE164: KNOWN } })).id;
});
afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id, source: "missed_call" } });
  await admin.call.deleteMany({ where: { toE164: { in: Object.values(N) } } });
  await admin.phoneNumber.deleteMany({ where: { e164: { in: Object.values(N) } } });
  await admin.client.deleteMany({ where: { id: knownClientId } });
  if (closureId) await admin.closure.deleteMany({ where: { id: closureId } });
  await Promise.all([admin.$disconnect(), app.$disconnect(), redis.quit()]);
});
beforeEach(() => {
  jobs = new RecordedVoiceJobs();
  now = TUE_NOON;
});

let n = 0;
const sid = () => `CA${Date.now().toString(16)}m${++n}`.padEnd(34, "0");
const ring = (c: IncomingCalls, to: string, from = STRANGER, CallSid = sid()) => c.answer("twilio", { CallSid, From: from, To: to }).then((xml) => ({ xml, CallSid }));
const row = (CallSid: string) => admin.call.findUnique({ where: { providerCallSid: CallSid } });
const dialAction = (xml: string) => /action="([^"]+)"/.exec(xml)?.[1]?.replaceAll("&amp;", "&");
const isStream = (xml: string) => /<Connect><Stream url="wss:\/\/voice\.salon\.test\/ws\/twilio-media\//.test(xml);
const query = (url: string) => Object.fromEntries(new URL(url).searchParams);

describe("after_hours", () => {
  it("rings the salon while it is open, and answers with the AI after hours, in the branch's zone", async () => {
    const c = calls();
    const open = await ring(c, N.after);
    expect(open.xml).toContain(`<Dial timeout="20" action="${PUBLIC}/api/v1/twilio/dial-result?tenant=${DEMO.glow.id}&amp;call=`);
    expect(open.xml).toContain(`>${DESK}</Dial>`);
    expect(await row(open.CallSid)).toMatchObject({ status: "ringing", answeredBy: null });
    now = TUE_NIGHT;
    expect(isStream((await ring(c, N.after)).xml)).toBe(true);
    // 09:59 and 10:00 local: closed, then open.
    now = new Date("2026-12-08T04:29:00Z");
    expect(isStream((await ring(c, N.after)).xml)).toBe(true);
    now = new Date("2026-12-08T04:30:00Z");
    expect((await ring(c, N.after)).xml).toContain("<Dial");
    // Sunday: closed all day.
    now = new Date("2026-12-13T06:30:00Z");
    expect(isStream((await ring(c, N.after)).xml)).toBe(true);
  });

  it("answers with the AI on a closure day, even inside the usual hours", async () => {
    closureId = (await admin.closure.create({ data: { tenantId: DEMO.glow.id, startsOn: new Date("2026-12-08"), endsOn: new Date("2026-12-08"), reason: "Staff training" } })).id;
    try {
      expect(isStream((await ring(calls(), N.after)).xml)).toBe(true);
    } finally {
      await admin.closure.deleteMany({ where: { id: closureId } });
      closureId = null;
    }
  });

  it("is a missed call when the salon doesn't answer during its hours: no AI, a callback for a known client, one WhatsApp", async () => {
    const c = calls();
    const r = await ring(c, N.after, KNOWN);
    const q = query(dialAction(r.xml)!);
    const xml = await c.dialResult(q.tenant!, q.call!, { CallSid: r.CallSid, DialCallStatus: "no-answer" });
    expect(xml).toBe(unavailableTwiml(MISSED_MESSAGE));
    expect(await row(r.CallSid)).toMatchObject({ status: "no_answer", endReason: "missed: no-answer", clientId: knownClientId });
    const cb = await admin.outboundCall.findMany({ where: { tenantId: DEMO.glow.id, refId: q.call } });
    expect(cb).toHaveLength(1);
    expect(cb[0]).toMatchObject({ reason: "MISSED_CALL_CALLBACK", clientId: knownClientId, source: "missed_call", dedupeKey: `missed_call:${q.call}`, status: "pending" });
    expect(cb[0]!.scheduledAt.getTime()).toBe(TUE_NOON.getTime() + 5 * 60_000);
    expect(jobs.messages).toEqual([{ tenantId: DEMO.glow.id, kind: "missed_call", phone: KNOWN, clientId: knownClientId, callId: q.call, dedupeKey: `missed_call:${q.call}` }]);
    // Twilio sends the callback again: nothing more.
    expect(await c.dialResult(q.tenant!, q.call!, { CallSid: r.CallSid, DialCallStatus: "no-answer" })).toBe(hangupTwiml());
    expect(await admin.outboundCall.count({ where: { tenantId: DEMO.glow.id, refId: q.call } })).toBe(1);
    expect(jobs.messages).toHaveLength(1);
  });
});

describe("overflow and no_answer", () => {
  it.each([
    ["overflow", "busy"],
    ["overflow", "no-answer"],
    ["no_answer", "no-answer"],
    ["no_answer", "failed"],
  ])("%s: the AI takes the call when the salon's phone is %s", async (mode, status) => {
    const c = calls();
    const r = await ring(c, mode === "overflow" ? N.overflow : N.noAnswer);
    const q = query(dialAction(r.xml)!);
    const xml = await c.dialResult(q.tenant!, q.call!, { CallSid: r.CallSid, DialCallStatus: status });
    expect(isStream(xml)).toBe(true);
    expect(await row(r.CallSid)).toMatchObject({ status: "ringing" });
    expect(jobs.messages).toEqual([]);
  });

  it("saves a call the salon answered, with its length, and never starts the AI", async () => {
    const c = calls();
    const r = await ring(c, N.overflow);
    const q = query(dialAction(r.xml)!);
    expect(await c.dialResult(q.tenant!, q.call!, { CallSid: r.CallSid, DialCallStatus: "completed", DialCallDuration: "42" })).toBe(hangupTwiml());
    expect(await row(r.CallSid)).toMatchObject({ status: "completed", answeredBy: "salon", endReason: "forwarded", durationS: 42 });
    expect(isStream(await c.dialResult(q.tenant!, q.call!, { CallSid: r.CallSid, DialCallStatus: "no-answer" }))).toBe(false);
  });

  it("is a missed call when the AI can't take it either (no receptionist running), and a stranger gets nothing (review item 11)", async () => {
    const c = calls({ ai: false });
    const r = await ring(c, N.overflow);
    const q = query(dialAction(r.xml)!);
    expect(await c.dialResult(q.tenant!, q.call!, { CallSid: r.CallSid, DialCallStatus: "busy" })).toBe(unavailableTwiml(MISSED_MESSAGE));
    expect(await row(r.CallSid)).toMatchObject({ status: "busy", clientId: null });
    expect(await admin.outboundCall.count({ where: { refId: q.call } })).toBe(0);
    expect(jobs.messages).toEqual([]);
  });

  it("answers with the AI at once when there is no salon phone to ring", async () => {
    expect(isStream((await ring(calls(), N.bare)).xml)).toBe(true);
  });

  it("ignores a callback for another call, another salon or with a bad id", async () => {
    const c = calls();
    const r = await ring(c, N.overflow);
    const q = query(dialAction(r.xml)!);
    expect(await c.dialResult(q.tenant!, q.call!, { CallSid: "CAother", DialCallStatus: "busy" })).toBe(hangupTwiml());
    expect(await c.dialResult(DEMO.urban.id, q.call!, { CallSid: r.CallSid, DialCallStatus: "busy" })).toBe(hangupTwiml());
    expect(await c.dialResult("nope", q.call!, { CallSid: r.CallSid, DialCallStatus: "busy" })).toBe(hangupTwiml());
    expect(await row(r.CallSid)).toMatchObject({ status: "ringing" });
  });
});

describe("forward_only", () => {
  it("rings the salon and is never answered by the AI; a missed call gets the WhatsApp but no AI callback", async () => {
    const c = calls();
    const r = await ring(c, N.fwd, KNOWN);
    expect(r.xml).toContain(`>${DESK}</Dial>`);
    const q = query(dialAction(r.xml)!);
    expect(await c.dialResult(q.tenant!, q.call!, { CallSid: r.CallSid, DialCallStatus: "no-answer" })).toBe(unavailableTwiml(MISSED_MESSAGE));
    expect(await admin.outboundCall.count({ where: { refId: q.call } })).toBe(0);
    expect(jobs.messages.map((m) => [m.kind, m.clientId])).toEqual([["missed_call", knownClientId]]);
  });
});

describe("Exotel", () => {
  it("answers only ai_always numbers for now; other modes are refused politely", async () => {
    const xml = await calls().answer("exotel", { CallSid: sid(), CallFrom: "09876543210", CallTo: "08047112301" });
    expect(xml).toBe(unavailableTwiml());
  });
});

describe("the dial-result webhook", () => {
  let http: NestFastifyApplication;
  beforeAll(async () => {
    const env = readEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL!, REDIS_URL: process.env.TEST_REDIS_URL!, VOICE_PUBLIC_URL: PUBLIC, TWILIO_AUTH_TOKEN: TWILIO });
    http = await createApp(env, { logger: false, starter, jobs: new RecordedVoiceJobs() });
    await http.init();
    await http.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => http.close());

  it("is refused without Twilio's signature over its URL and query, and answered with it", async () => {
    const r = await ring(calls(), N.overflow);
    const url = dialAction(r.xml)!;
    const path = url.slice(PUBLIC.length);
    const params = { CallSid: r.CallSid, DialCallStatus: "completed", DialCallDuration: "5" };
    const post = (signature: string) =>
      http.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, payload: new URLSearchParams(params).toString() });
    expect((await post("bad")).statusCode).toBe(403);
    // Signed for another call's URL: refused too.
    expect((await post(twilioSignature(TWILIO, url.replace(/call=[^&]+/, "call=00000000-0000-0000-0000-000000000000"), params))).statusCode).toBe(403);
    const ok = await post(twilioSignature(TWILIO, url, params));
    expect([ok.statusCode, ok.body]).toEqual([200, hangupTwiml()]);
    expect(await row(r.CallSid)).toMatchObject({ status: "completed", answeredBy: "salon" });
  });
});
