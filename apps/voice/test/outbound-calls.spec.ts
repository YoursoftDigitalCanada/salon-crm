// Phase 13: calls the AI places, on a real Postgres (RLS) and Redis: the call's Url (answered by a person: the AI on
// the media stream; by a machine: the agent's voicemail message and one WhatsApp follow-up) and Twilio's status
// callback (busy / no answer tried again 2 hours on, then failed; failed / canceled failed; completed ends it), each
// idempotent, never for another salon's or another call's ids, and refused without a good signature.
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { twilioSignature } from "@salon/channels";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { OUTBOUND_RETRY_AFTER_MS, OUTBOUND_STATUS_PATH, OUTBOUND_TWIML_PATH, outboundCallbackUrl } from "@salon/shared";
import { Redis } from "ioredis";
import { createApp } from "../src/bootstrap";
import { IncomingCalls, isMachineAnswer, VOICEMAIL_MESSAGE } from "../src/calls/incoming-calls";
import { redisStreamTokens } from "../src/calls/stream-tokens";
import { RecordedVoiceJobs } from "../src/calls/voice-jobs";
import { readEnv } from "../src/env";
import { hangupTwiml, unavailableTwiml } from "../src/telephony/twiml";

const PUBLIC = "https://voice.salon.test";
const TWILIO = "twilio-auth-test";
const SALON = "+15145550601";
const CLIENT_PHONE = "+14165550601";
const NOW = new Date("2026-12-08T06:30:00Z");

let admin: PrismaClient;
let app: PrismaClient;
let redis: Redis;
let jobs: RecordedVoiceJobs;
let agentId: string;
let numberId: string;
let clientId: string;

const starter = async () => ({ media: () => undefined, stop: async () => undefined });
const calls = () => new IncomingCalls({ prisma: app, tokens: redisStreamTokens(redis), publicBaseUrl: PUBLIC, twilioAuthToken: TWILIO, exotelSecret: "x", starter, now: () => NOW, jobs });

let n = 0;
const sid = () => `CA${Date.now().toString(16)}o${++n}`.padEnd(34, "0");

/** What the worker's voice.dial leaves behind: a claimed outbound call and its ringing call row with Twilio's CallSid. */
async function placed(over: { attempts?: number; maxAttempts?: number; callSid?: string | null } = {}) {
  const callSid = over.callSid === undefined ? sid() : over.callSid;
  const call = await admin.call.create({
    data: { tenantId: DEMO.glow.id, agentId, phoneNumberId: numberId, direction: "outbound", fromE164: SALON, toE164: CLIENT_PHONE, clientId, provider: "twilio", providerCallSid: callSid, status: "ringing", startedAt: NOW },
  });
  const o = await admin.outboundCall.create({
    data: { tenantId: DEMO.glow.id, clientId, callId: call.id, reason: "REMINDER", source: "manual", scheduledAt: NOW, attempts: over.attempts ?? 1, maxAttempts: over.maxAttempts ?? 3, status: "dialing", claimedAt: NOW },
  });
  return { callId: call.id, outboundId: o.id, callSid: callSid ?? sid() };
}
const outbound = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id } });
const callRow = (id: string) => admin.call.findUniqueOrThrow({ where: { id } });
const isStream = (xml: string) => /<Connect><Stream url="wss:\/\/voice\.salon\.test\/ws\/twilio-media\//.test(xml);

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  redis = new Redis(process.env.TEST_REDIS_URL!);
  agentId = (await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Outbound caller", status: "live" } })).id;
  numberId = (await admin.phoneNumber.create({ data: { tenantId: DEMO.glow.id, provider: "twilio", e164: SALON, agentId } })).id;
  clientId = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "Out", phoneE164: CLIENT_PHONE } })).id;
});
afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { clientId } });
  await admin.call.deleteMany({ where: { fromE164: SALON } });
  await admin.phoneNumber.deleteMany({ where: { id: numberId } });
  await admin.agent.deleteMany({ where: { id: agentId } });
  await admin.client.deleteMany({ where: { id: clientId } });
  await Promise.all([admin.$disconnect(), app.$disconnect(), redis.quit()]);
});
beforeEach(() => {
  jobs = new RecordedVoiceJobs();
});

describe("the call is answered", () => {
  it("by a person: the AI on the media stream, the outbound call in progress; asked again, it hangs up", async () => {
    const p = await placed();
    const c = calls();
    expect(isStream(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" }))).toBe(true);
    expect(await outbound(p.outboundId)).toMatchObject({ status: "in_progress" });
    expect(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" })).toBe(hangupTwiml());
    expect(jobs.messages).toEqual([]);
  });

  it("'unknown' (machine detection couldn't tell) is treated as a person, as the agent does", async () => {
    const p = await placed();
    expect(isStream(await calls().outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "unknown" }))).toBe(true);
  });

  it("by a machine: the agent's voicemail message, voicemail saved, done without a retry, and one WhatsApp follow-up", async () => {
    for (const answeredBy of ["machine_start", "machine_end_beep", "fax"]) expect(isMachineAnswer(answeredBy)).toBe(true);
    expect(isMachineAnswer("human")).toBe(false);
    const p = await placed();
    const c = calls();
    expect(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "machine_end_beep" })).toBe(unavailableTwiml(VOICEMAIL_MESSAGE));
    expect(await outbound(p.outboundId)).toMatchObject({ status: "completed", outcome: "voicemail" });
    expect(await callRow(p.callId)).toMatchObject({ status: "voicemail", answeredBy: "machine" });
    // Asked again, and the status callbacks that follow: no second message, nothing reopened.
    expect(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "machine_end_beep" })).toBe(hangupTwiml());
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "14" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "14" });
    expect(jobs.messages).toEqual([{ tenantId: DEMO.glow.id, kind: "call_voicemail", phone: CLIENT_PHONE, clientId, callId: p.callId, dedupeKey: `call_voicemail:${p.outboundId}` }]);
    expect(await callRow(p.callId)).toMatchObject({ status: "voicemail", durationS: 14 });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "completed", outcome: "voicemail" });
  });

  it("review item 4: answered but the AI can't take it: the outbound call failed, with why, then a hang-up", async () => {
    // No receptionist in this voice service.
    let p = await placed();
    const none = new IncomingCalls({ prisma: app, tokens: redisStreamTokens(redis), publicBaseUrl: PUBLIC, twilioAuthToken: TWILIO, exotelSecret: "x", now: () => NOW, jobs });
    expect(await none.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" })).toBe(hangupTwiml());
    expect(await outbound(p.outboundId)).toMatchObject({ status: "failed", statusReason: "The AI couldn't take the call (no receptionist)" });
    // The salon no longer takes calls.
    p = await placed();
    await admin.tenant.update({ where: { id: DEMO.glow.id }, data: { status: "suspended" } });
    try {
      expect(await calls().outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" })).toBe(hangupTwiml());
    } finally {
      await admin.tenant.update({ where: { id: DEMO.glow.id }, data: { status: "active" } });
    }
    expect(await outbound(p.outboundId)).toMatchObject({ status: "failed", statusReason: "The salon doesn't take calls now" });
    // Its agent deleted since it was dialled.
    const gone = await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Gone", status: "live" } });
    p = await placed();
    await admin.call.update({ where: { id: p.callId }, data: { agentId: gone.id } });
    await admin.agent.update({ where: { id: gone.id }, data: { deletedAt: NOW } });
    expect(await calls().outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" })).toBe(hangupTwiml());
    expect(await outbound(p.outboundId)).toMatchObject({ status: "failed", statusReason: "The AI agent was deleted" });
    expect(jobs.messages).toEqual([]);
    await admin.call.deleteMany({ where: { agentId: gone.id } });
    await admin.agent.deleteMany({ where: { id: gone.id } });
  });

  it("takes Twilio's CallSid when Twilio asks before the worker saved it", async () => {
    const p = await placed({ callSid: null });
    expect(isStream(await calls().outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" }))).toBe(true);
    expect((await callRow(p.callId)).providerCallSid).toBe(p.callSid);
  });

  it("hangs up for another call's CallSid, another salon, a cancelled outbound call or made-up ids", async () => {
    const p = await placed();
    const c = calls();
    expect(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: sid(), AnsweredBy: "human" })).toBe(hangupTwiml());
    expect(await c.outboundAnswer(DEMO.urban.id, p.callId, { CallSid: p.callSid, AnsweredBy: "machine_start" })).toBe(hangupTwiml());
    expect(await c.outboundAnswer("not-a-uuid", p.callId, { CallSid: p.callSid })).toBe(hangupTwiml());
    expect(await outbound(p.outboundId)).toMatchObject({ status: "dialing" });
    await admin.outboundCall.update({ where: { id: p.outboundId }, data: { status: "cancelled" } });
    expect(await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" })).toBe(hangupTwiml());
    expect(jobs.messages).toEqual([]);
  });
});

describe("status callbacks", () => {
  it.each(["busy", "no-answer"])("%s: tried again 2 hours on while attempts remain; a repeated callback changes nothing", async (status) => {
    const p = await placed({ attempts: 1 });
    const c = calls();
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "ringing" });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "dialing" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: status });
    const after = await outbound(p.outboundId);
    expect(after).toMatchObject({ status: "pending", statusReason: status, attempts: 1, claimedAt: null });
    expect(after.scheduledAt.getTime()).toBe(NOW.getTime() + OUTBOUND_RETRY_AFTER_MS);
    expect(await callRow(p.callId)).toMatchObject({ status: status === "busy" ? "busy" : "no_answer" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: status });
    expect(await outbound(p.outboundId)).toEqual(after);
  });

  it("busy on the last attempt: failed, no retry", async () => {
    const p = await placed({ attempts: 3, maxAttempts: 3 });
    await calls().outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "busy" });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "failed", statusReason: "busy (attempt 3 of 3)" });
  });

  it.each([
    ["failed", "failed"],
    ["canceled", "cancelled"],
  ])("%s: the outbound call failed", async (status, callStatus) => {
    const p = await placed();
    await calls().outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: status });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "failed", statusReason: status });
    expect(await callRow(p.callId)).toMatchObject({ status: callStatus });
  });

  it("completed after the AI spoke: the outbound call is done; a late busy can't reopen it", async () => {
    const p = await placed();
    const c = calls();
    await c.outboundAnswer(DEMO.glow.id, p.callId, { CallSid: p.callSid, AnsweredBy: "human" });
    await admin.call.update({ where: { id: p.callId }, data: { status: "completed", endedAt: NOW, durationS: 60 } });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "in-progress" });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "in_progress" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "completed", CallDuration: "61" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: p.callSid, CallStatus: "busy" });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "completed", outcome: null });
    expect(await callRow(p.callId)).toMatchObject({ status: "completed", durationS: 60 });
  });

  it("ignores another salon's ids and another call's CallSid", async () => {
    const p = await placed();
    const c = calls();
    await c.outboundStatus(DEMO.urban.id, p.callId, { CallSid: p.callSid, CallStatus: "failed" });
    await c.outboundStatus(DEMO.glow.id, p.callId, { CallSid: sid(), CallStatus: "failed" });
    expect(await outbound(p.outboundId)).toMatchObject({ status: "dialing" });
    expect(await callRow(p.callId)).toMatchObject({ status: "ringing" });
  });
});

describe("over HTTP", () => {
  let http: NestFastifyApplication;
  beforeAll(async () => {
    const env = readEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL!, REDIS_URL: process.env.TEST_REDIS_URL!, VOICE_PUBLIC_URL: PUBLIC, TWILIO_AUTH_TOKEN: TWILIO });
    http = await createApp(env, { logger: false, starter, jobs: new RecordedVoiceJobs() });
    await http.init();
    await http.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => {
    await http.close();
  });

  it("refuses a bad or another URL's signature (403) and takes a good one", async () => {
    const p = await placed();
    const post = (url: string, params: Record<string, string>, signature: string) =>
      http.inject({ method: "POST", url: url.slice(PUBLIC.length), headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, payload: new URLSearchParams(params).toString() });
    const statusUrl = outboundCallbackUrl(PUBLIC, OUTBOUND_STATUS_PATH, DEMO.glow.id, p.callId);
    const twimlUrl = outboundCallbackUrl(PUBLIC, OUTBOUND_TWIML_PATH, DEMO.glow.id, p.callId);
    const busy = { CallSid: p.callSid, CallStatus: "busy" };
    expect((await post(statusUrl, busy, "bad")).statusCode).toBe(403);
    expect((await post(statusUrl, busy, twilioSignature(TWILIO, twimlUrl, busy))).statusCode).toBe(403);
    expect((await post(twimlUrl, { CallSid: p.callSid, AnsweredBy: "human" }, "bad")).statusCode).toBe(403);
    expect(await outbound(p.outboundId)).toMatchObject({ status: "dialing" });
    const human = { CallSid: p.callSid, AnsweredBy: "human" };
    const answered = await post(twimlUrl, human, twilioSignature(TWILIO, twimlUrl, human));
    expect(answered.statusCode).toBe(200);
    expect(isStream(answered.body)).toBe(true);
    const done = { CallSid: p.callSid, CallStatus: "completed", CallDuration: "5" };
    expect((await post(statusUrl, done, twilioSignature(TWILIO, statusUrl, done))).statusCode).toBe(204);
    expect(await outbound(p.outboundId)).toMatchObject({ status: "completed" });
  });
});
