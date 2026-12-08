// Incoming calls end to end inside the voice service (review log #74, step 3), on a real Postgres (RLS) and Redis:
// the provider's signed webhook finds the salon from the dialled number, saves the call and answers with a one-time
// stream URL; the provider's stream on that URL starts the AI (the local OpenAI stand-in) and the call is saved as
// answered, then ended with its length. Anything that isn't a salon's AI number is answered "unable to take your
// call" and nothing is saved.
import { createHash, createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { callTools, type CallPort, ToolRegistry } from "@salon/ai-tools";
import { twilioSignature } from "@salon/channels";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { Redis } from "ioredis";
import { WebSocket } from "ws";
import { createApp } from "../src/bootstrap";
import { IncomingCalls, parseIncoming } from "../src/calls/incoming-calls";
import { redisStreamTokens } from "../src/calls/stream-tokens";
import { readEnv } from "../src/env";
import { RealtimeCall } from "../src/realtime/call";
import { FAKE_AUDIO_FRAME, FakeRealtime } from "../src/realtime/fake-realtime";
import { unavailableTwiml } from "../src/telephony/twiml";

const PUBLIC = "https://voice.salon.test";
const TWILIO = "twilio-auth-test";
const EXOTEL = "exotel-secret-test";
const GLOW_NUMBER = "+15145550190";
const GLOW_FWD = "+15145550191";
const GLOW_NO_AGENT = "+15145550192";
const URBAN_EXOTEL = "+918047112233";
const UNAVAILABLE = unavailableTwiml();

const env = readEnv({
  DATABASE_URL: process.env.TEST_DATABASE_URL!,
  REDIS_URL: process.env.TEST_REDIS_URL!,
  CORS_ORIGINS: "http://localhost:5173",
  VOICE_PUBLIC_URL: PUBLIC,
  TWILIO_AUTH_TOKEN: TWILIO,
  EXOTEL_WEBHOOK_SECRET: EXOTEL,
});

const nothing = async () => ({ result: "not_found" as const });
const port = {
  services: async () => ({ currency: "CAD", allowAnyStaff: true, services: [] }),
  times: async (d: { date: string }) => ({ date: d.date, times: [] }),
  book: async () => ({ ref: "X", status: "confirmed", when: "", services: "", staff: null, manageUrl: "" }),
  bookings: async () => [],
  cancel: nothing,
  info: async () => ({ name: "Salon" }),
  caller: async () => null,
  reschedule: nothing,
  confirm: nothing,
  waitlist: async () => ({ ref: "W" }),
  feedback: async () => ({ saved: true, followUp: false }),
  sendLink: async () => ({ sent: true, channel: "whatsapp" }),
  takeMessage: async () => ({ taskId: "t" }),
  transfer: async () => ({ result: "no_number" }),
  end: async () => undefined,
} as unknown as CallPort;

let admin: PrismaClient;
let app: NestFastifyApplication;
let base: string;
let ai: FakeRealtime;
const started: Array<{ tenantId: string; callId: string; provider: string; callerE164: string; calledE164: string; agentName: string; greeting: string | null }> = [];

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  const glowAgent = await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Glow receptionist", greeting: "Thanks for calling Glow Studio!", status: "live" } });
  const urbanAgent = await admin.agent.create({ data: { tenantId: DEMO.urban.id, name: "Urban receptionist", language: "hi", status: "live" } });
  await admin.phoneNumber.createMany({
    data: [
      { tenantId: DEMO.glow.id, provider: "twilio", e164: GLOW_NUMBER, agentId: glowAgent.id },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: GLOW_FWD, agentId: glowAgent.id, mode: "forward_only", forwardTo: "+15145550000" },
      { tenantId: DEMO.glow.id, provider: "twilio", e164: GLOW_NO_AGENT },
      { tenantId: DEMO.urban.id, provider: "exotel", e164: URBAN_EXOTEL, agentId: urbanAgent.id },
    ],
  });
  app = await createApp(env, {
    logger: false,
    starter: async (ctx, leg) => {
      started.push({ tenantId: ctx.tenantId, callId: ctx.callId, provider: ctx.provider, callerE164: ctx.callerE164, calledE164: ctx.calledE164, agentName: ctx.agent.name, greeting: ctx.agent.greeting });
      const call = new RealtimeCall(
        { tenantId: ctx.tenantId, callId: ctx.callId, instructions: "You are the receptionist.", greeting: ctx.agent.greeting ?? "Greet.", language: ctx.agent.language, voice: "coral", tools: new ToolRegistry<unknown>(callTools(port)) },
        leg,
        ai.connector,
        { onTranscript: () => undefined, onEnd: (r) => void ctx.finish(r) },
      );
      await call.start();
      return call;
    },
  });
  await app.listen(0, "127.0.0.1");
  base = `ws://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => {
  await app.close();
  await admin.phoneNumber.deleteMany({ where: { e164: { in: [GLOW_NUMBER, GLOW_FWD, GLOW_NO_AGENT, URBAN_EXOTEL] } } });
  await admin.$disconnect();
});
beforeEach(() => {
  ai = new FakeRealtime([{ say: "Thanks for calling!", hold: true }]);
  started.length = 0;
});

let sid = 0;
const nextSid = (p = "CA") => `${p}${Date.now().toString(16)}${++sid}`.padEnd(34, "0");

function twilioHook(params: Record<string, string>, signature = twilioSignature(TWILIO, `${PUBLIC}/api/v1/twilio/incoming`, params)) {
  return app.inject({ method: "POST", url: "/api/v1/twilio/incoming", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, payload: new URLSearchParams(params).toString() });
}
function exotelHook(params: Record<string, string>, secret = EXOTEL) {
  const payload = new URLSearchParams(params).toString();
  const signature = createHmac("sha256", secret).update(payload).digest("hex");
  return app.inject({ method: "POST", url: "/api/v1/exotel/incoming", headers: { "content-type": "application/x-www-form-urlencoded", "x-exotel-signature": signature }, payload });
}
const streamUrl = (xml: string) => /<Stream url="([^"]+)"/.exec(xml)?.[1]?.replaceAll("&amp;", "&");
const callRow = (providerCallSid: string) => admin.call.findUnique({ where: { providerCallSid } });

function stream(url: string, headers: Record<string, string> = {}) {
  const local = url.replace(/^wss:\/\/voice\.salon\.test/, base);
  const ws = new WebSocket(local, { headers });
  const got: Array<Record<string, any>> = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  ws.on("message", (d) => got.push(JSON.parse(d.toString())));
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  const opened = new Promise<"open" | number>((r) => {
    ws.on("open", () => r("open"));
    ws.on("unexpected-response", (_q, res) => r(res.statusCode ?? 0));
    ws.on("error", () => undefined);
  });
  return { ws, got, closed, opened, send: (e: unknown) => ws.send(JSON.stringify(e)) };
}
const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 10));
  expect(await ok()).toBe(true);
};

describe("a call to a salon's Twilio number", () => {
  it("refuses an unsigned or wrongly signed webhook, and one without its call fields", async () => {
    const params = { CallSid: nextSid(), From: "+14165550101", To: GLOW_NUMBER, Direction: "inbound" };
    expect((await twilioHook(params, "nope")).statusCode).toBe(403);
    expect((await twilioHook(params, twilioSignature("someone-else", `${PUBLIC}/api/v1/twilio/incoming`, params))).statusCode).toBe(403);
    expect((await twilioHook({ CallSid: nextSid(), From: "+14165550101" })).statusCode).toBe(400);
    expect(await callRow(params.CallSid)).toBeNull();
  });

  it("is saved, streamed to the AI receptionist, and saved again when answered and when it ends", async () => {
    const CallSid = nextSid();
    const res = await twilioHook({ CallSid, From: "+14165550101", To: GLOW_NUMBER, Direction: "inbound", AccountSid: "AC1" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/xml");
    const url = streamUrl(res.body)!;
    expect(url).toMatch(/^wss:\/\/voice\.salon\.test\/ws\/twilio-media\/[A-Za-z0-9_-]{32}$/);
    const saved = await callRow(CallSid);
    expect(saved).toMatchObject({ tenantId: DEMO.glow.id, direction: "inbound", provider: "twilio", fromE164: "+14165550101", toE164: GLOW_NUMBER, status: "ringing", answeredAt: null });

    const t = stream(url, { "x-twilio-signature": twilioSignature(TWILIO, url, {}) });
    expect(await t.opened).toBe("open");
    t.send({ event: "connected" });
    t.send({ event: "start", start: { streamSid: "MZ1", callSid: CallSid } });
    await until(() => t.got.some((e) => e.event === "media"));
    expect(t.got.find((e) => e.event === "media")).toEqual({ event: "media", streamSid: "MZ1", media: { payload: FAKE_AUDIO_FRAME } });
    expect(started).toEqual([{ tenantId: DEMO.glow.id, callId: saved!.id, provider: "twilio", callerE164: "+14165550101", calledE164: GLOW_NUMBER, agentName: "Glow receptionist", greeting: "Thanks for calling Glow Studio!" }]);
    expect(await callRow(CallSid)).toMatchObject({ status: "in_progress", answeredBy: "ai" });
    expect((await callRow(CallSid))!.answeredAt).toBeInstanceOf(Date);

    t.send({ event: "stop", streamSid: "MZ1", stop: { callSid: CallSid } });
    expect(await t.closed).toBe(1000);
    await until(async () => (await callRow(CallSid))?.status === "completed");
    const done = (await callRow(CallSid))!;
    expect(done.endReason).toBe("caller_hung_up");
    expect(done.endedAt).toBeInstanceOf(Date);
    expect(done.durationS).toBeGreaterThanOrEqual(0);
  });

  it("a stream URL works once, only with Twilio's signature over it, and only for the call it was made for", async () => {
    const CallSid = nextSid();
    const url = streamUrl((await twilioHook({ CallSid, From: "+14165550102", To: GLOW_NUMBER })).body)!;
    // Twilio asking again about the same call (a retry) gets a new URL for the same call.
    const again = streamUrl((await twilioHook({ CallSid, From: "+14165550102", To: GLOW_NUMBER })).body)!;
    expect(again).not.toBe(url);
    expect(await admin.call.count({ where: { providerCallSid: CallSid } })).toBe(1);

    // Unsigned or signed for another URL: refused, without using the token up.
    expect(await stream(url).opened).toBe(403);
    expect(await stream(url, { "x-twilio-signature": twilioSignature(TWILIO, again, {}) }).opened).toBe(403);
    // Signed, but naming another call: the AI never starts, the call stays ringing, and the URL is used up.
    const t = stream(url, { "x-twilio-signature": twilioSignature(TWILIO, url, {}) });
    expect(await t.opened).toBe("open");
    t.send({ event: "start", start: { streamSid: "MZ2", callSid: nextSid() } });
    expect(await t.closed).toBe(1011);
    expect(started).toEqual([]);
    expect(await callRow(CallSid)).toMatchObject({ status: "ringing" });
    expect(await stream(url, { "x-twilio-signature": twilioSignature(TWILIO, url, {}) }).opened).toBe(403);
    // The retry's URL still starts the call; once.
    const ok = stream(again, { "x-twilio-signature": twilioSignature(TWILIO, again, {}) });
    const twice = stream(again, { "x-twilio-signature": twilioSignature(TWILIO, again, {}) });
    expect([await ok.opened, await twice.opened]).toEqual(["open", "open"]);
    ok.send({ event: "start", start: { streamSid: "MZ3", callSid: CallSid } });
    await until(() => ok.got.some((e) => e.event === "media"));
    twice.send({ event: "start", start: { streamSid: "MZ4", callSid: CallSid } });
    expect(await twice.closed).toBe(1011);
    expect(started).toHaveLength(1);
    ok.ws.close();
    await until(async () => (await callRow(CallSid))?.status === "completed");
  });

  it("is not answered by the AI on a forward-only number, a number without an agent, an unknown number, from the salon's own number, or for a call the AI makes", async () => {
    const cases: Array<Record<string, string>> = [
      { From: "+14165550103", To: GLOW_FWD },
      { From: "+14165550103", To: GLOW_NO_AGENT },
      { From: "+14165550103", To: "+15145559999" },
      { From: GLOW_NUMBER, To: GLOW_NUMBER },
      { From: GLOW_FWD, To: GLOW_NUMBER },
      { From: GLOW_NUMBER, To: "+14165550103", Direction: "outbound-api" },
      // An Exotel number's call arriving on the Twilio webhook.
      { From: "+14165550103", To: URBAN_EXOTEL },
    ];
    for (const c of cases) {
      const CallSid = nextSid();
      const res = await twilioHook({ CallSid, ...c });
      expect([c, res.statusCode, res.body]).toEqual([c, 200, UNAVAILABLE]);
      expect(await callRow(CallSid)).toBeNull();
    }
  });

  it("never answers for a CallSid that is already another salon's call", async () => {
    const CallSid = nextSid();
    await twilioHook({ CallSid, From: "+14165550104", To: GLOW_NUMBER });
    const res = await exotelHook({ CallSid, CallFrom: "09876543210", CallTo: "08047112233" });
    expect(res.body).toBe(UNAVAILABLE);
    expect(await callRow(CallSid)).toMatchObject({ tenantId: DEMO.glow.id });
  });
});

describe("a call to a salon's Exotel number", () => {
  it("is routed from Exotel's local-format numbers, streamed with the URL token, and saved", async () => {
    expect((await exotelHook({ CallSid: nextSid("ex"), CallFrom: "09876543210", CallTo: "08047112233" }, "wrong")).statusCode).toBe(403);

    const CallSid = nextSid("ex");
    const res = await exotelHook({ CallSid, CallFrom: "09876543210", CallTo: "08047112233", Direction: "incoming" });
    expect(res.statusCode).toBe(200);
    const url = streamUrl(res.body)!;
    expect(url).toMatch(/^wss:\/\/voice\.salon\.test\/ws\/exotel-media\/[A-Za-z0-9_-]{32}\?token=[0-9a-f]{64}$/);
    expect(await callRow(CallSid)).toMatchObject({ tenantId: DEMO.urban.id, provider: "exotel", fromE164: "+919876543210", toE164: URBAN_EXOTEL, status: "ringing" });

    // Without the token, or with another call's, the stream is refused.
    expect(await stream(url.split("?")[0]!).opened).toBe(403);
    const t = stream(url);
    expect(await t.opened).toBe("open");
    t.send({ event: "start", stream_sid: "ES1", start: { stream_sid: "ES1", call_sid: CallSid } });
    await until(() => t.got.some((e) => e.event === "media"));
    expect(started[0]).toMatchObject({ tenantId: DEMO.urban.id, provider: "exotel", callerE164: "+919876543210", agentName: "Urban receptionist" });
    t.ws.terminate();
    await until(async () => (await callRow(CallSid))?.status === "completed");
    expect((await callRow(CallSid))!.endReason).toBe("stream_closed");
  });
});

describe("incoming call pieces", () => {
  it("answers 'unable to take your call' until the receptionist is wired in", async () => {
    const redis = new Redis(process.env.TEST_REDIS_URL!);
    const app2 = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 1 });
    try {
      const calls = new IncomingCalls({ prisma: app2, tokens: redisStreamTokens(redis), publicBaseUrl: PUBLIC, twilioAuthToken: TWILIO, exotelSecret: EXOTEL });
      const CallSid = nextSid();
      expect(await calls.answer("twilio", { CallSid, From: "+14165550105", To: GLOW_NUMBER })).toBe(UNAVAILABLE);
      expect(await callRow(CallSid)).toBeNull();
      expect(await calls.session("twilio", "anything-at-all-123")).toBeNull();
    } finally {
      redis.disconnect();
      await app2.$disconnect();
    }
  });

  it("keeps stream tokens hashed, for two minutes, and gives each one out once (looking doesn't use it up)", async () => {
    const redis = new Redis(process.env.TEST_REDIS_URL!);
    try {
      const tokens = redisStreamTokens(redis);
      const token = await tokens.issue({ tenantId: DEMO.glow.id, callId: "c1", provider: "twilio" });
      const k = `voice:stream:${createHash("sha256").update(token).digest("hex")}`;
      expect(await redis.exists(`voice:stream:${token}`)).toBe(0);
      expect(await redis.ttl(k)).toBeGreaterThan(100);
      expect(await tokens.peek(token)).toEqual({ tenantId: DEMO.glow.id, callId: "c1", provider: "twilio" });
      expect(await tokens.take(token)).toEqual({ tenantId: DEMO.glow.id, callId: "c1", provider: "twilio" });
      expect(await tokens.take(token)).toBeNull();
      expect(await tokens.take("../../etc")).toBeNull();
    } finally {
      redis.disconnect();
    }
  });

  it("reads Exotel's field names as the agent did", () => {
    expect(parseIncoming("exotel", { call_sid: "x", Caller: "0987", DialWhomNumber: "0804", direction: "incoming" })).toEqual({ callSid: "x", from: "0987", to: "0804", direction: "incoming" });
    expect(() => parseIncoming("twilio", { CallSid: "x", CallFrom: "a", CallTo: "b" })).toThrow("From is required.");
  });
});
