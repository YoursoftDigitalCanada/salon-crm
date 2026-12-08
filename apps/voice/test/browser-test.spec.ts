// The dashboard's browser test call (telephony/browser-test.ts, IncomingCalls.browserSession; review log #74, step 6),
// on a real Postgres (RLS) and the local OpenAI stand-in: the API's signed ticket lets the dashboard's page in once,
// the call is answered by the receptionist (which can't put a browser through), the audio goes both ways in Twilio's
// frames, and the call is saved as ended when the browser hangs up, closes the tab, or the time limit is reached.
// Anything else (an old, used, edited or another salon's ticket, another page's origin) is refused before anything
// starts.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { signBrowserTestTicket } from "@salon/server-kit";
import { Redis } from "ioredis";
import { WebSocket } from "ws";
import { createApp } from "../src/bootstrap";
import { IncomingCalls } from "../src/calls/incoming-calls";
import { receptionistStarter } from "../src/calls/receptionist";
import { callToolDefinitions } from "../src/calls/remote-tools";
import { redisStreamTokens } from "../src/calls/stream-tokens";
import { readEnv } from "../src/env";
import { FAKE_AUDIO_FRAME, FakeRealtime } from "../src/realtime/fake-realtime";
import { attachBrowserTestCalls, dashboardOrigin } from "../src/telephony/browser-test";
import { attachMediaStreams } from "../src/telephony/media-streams";
import { exotelStreamToken } from "../src/telephony/twiml";

const TOKEN = "voice-internal-token-for-tests-0123456789";
const DASHBOARD = "http://localhost:5173";

const env = readEnv({
  DATABASE_URL: process.env.TEST_DATABASE_URL!,
  REDIS_URL: process.env.TEST_REDIS_URL!,
  CORS_ORIGINS: `${DASHBOARD},http://localhost:4173`,
  VOICE_PUBLIC_URL: "https://voice.salon.test",
  VOICE_INTERNAL_TOKEN: TOKEN,
  AI_MODE: "fake",
});

let admin: PrismaClient;
let prisma: PrismaClient;
let app: NestFastifyApplication;
let short: NestFastifyApplication;
let base: string;
let shortBase: string;
let ai: FakeRealtime;
let glowAgent: string;
let urbanAgent: string;
const ran: string[] = [];
const transfers: string[] = [];
/** How long the realtime session takes to open (OpenAI's takes a few hundred ms; the stand-in's none). */
let connectDelayMs = 0;

const starter = () =>
  receptionistStarter({
    prisma,
    connector: () =>
      connectDelayMs
        ? async (h, id) => {
            await new Promise((r) => setTimeout(r, connectDelayMs));
            return ai.connector(h, id);
          }
        : ai.connector,
    // The tools the model sees; a run is only recorded (the API's side is tested there).
    tools: () => ({ forModel: () => callToolDefinitions(), run: async (name) => (ran.push(name), { success: true, message: "Done." }) }),
    transfer: { twilio: async (sid) => void transfers.push(sid) },
  });

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  prisma = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 2 });
  glowAgent = (await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Glow test receptionist", greeting: "Thanks for calling Glow Studio!", transferNumber: "+15145550000", status: "live" } })).id;
  urbanAgent = (await admin.agent.create({ data: { tenantId: DEMO.urban.id, name: "Urban test receptionist", status: "live" } })).id;
  app = await createApp(env, { logger: false, starter: starter() });
  await app.listen(0, "127.0.0.1");
  base = `ws://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  short = await createApp(env, { logger: false, starter: starter(), browserTestMaxMs: 400 });
  await short.listen(0, "127.0.0.1");
  shortBase = `ws://127.0.0.1:${(short.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => {
  await app.close();
  await short.close();
  await admin.call.deleteMany({ where: { agentId: { in: [glowAgent, urbanAgent] } } });
  await admin.agent.deleteMany({ where: { id: { in: [glowAgent, urbanAgent] } } });
  await admin.$disconnect();
  await prisma.$disconnect();
});
beforeEach(() => {
  ai = new FakeRealtime([{ say: "Thanks for calling Glow Studio!", hold: true }]);
  ran.length = 0;
  transfers.length = 0;
  connectDelayMs = 0;
});

/** A test call as the API saves it (apps/api agents test-call). */
async function testCall(tenantId: string = DEMO.glow.id, agentId = glowAgent, provider: "browser" | "twilio" = "browser") {
  const c = await admin.call.create({ data: { tenantId, agentId, direction: "inbound", fromE164: "browser", toE164: "browser", provider, status: "ringing", startedAt: new Date() } });
  return c.id;
}
const ticket = (callId: string, o: { tenantId?: string; expiresAt?: number; secret?: string } = {}) =>
  signBrowserTestTicket(o.secret ?? TOKEN, { tenantId: o.tenantId ?? DEMO.glow.id, callId, expiresAt: o.expiresAt ?? Date.now() + 60_000 });
const row = (id: string) => admin.call.findUniqueOrThrow({ where: { id } });

function browser(token: string, o: { origin?: string | null; at?: string } = {}) {
  const origin = o.origin === undefined ? DASHBOARD : o.origin;
  const ws = new WebSocket(`${o.at ?? base}/ws/browser-test/${encodeURIComponent(token)}`, origin ? { origin } : {});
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

describe("a browser test call", () => {
  it("is answered by the receptionist, carries audio both ways, can't be put through, and is saved when the browser hangs up", async () => {
    const callId = await testCall();
    const b = browser(ticket(callId));
    expect(await b.opened).toBe("open");
    expect((await row(callId)).status).toBe("ringing");
    b.send({ event: "start", start: { streamSid: "BT1", callSid: callId } });
    await until(() => b.got.some((e) => e.event === "media"));
    expect(b.got[0]).toEqual({ event: "started", streamSid: "BT1" });
    expect(b.got.find((e) => e.event === "media")).toEqual({ event: "media", streamSid: "BT1", media: { payload: FAKE_AUDIO_FRAME } });
    expect(await row(callId)).toMatchObject({ status: "in_progress", answeredBy: "ai", provider: "browser" });

    // The browser's microphone reaches the AI.
    const mic = Buffer.alloc(160, 0x7f).toString("base64");
    b.send({ event: "media", media: { payload: mic } });
    await until(() => ai.audioIn.includes(mic));

    // Asked to put the caller through, the browser line refuses (no phone to dial), so the AI offers a message.
    ai.then({ tool: "transfer_call", args: {} });
    await ai.caller("Can you put me through to the salon?");
    const out = ai.of("conversation.item.create").map((e) => JSON.stringify(e));
    expect(out.some((e) => e.includes("Transfers aren't available on this line"))).toBe(true);
    expect(ran).not.toContain("transfer_call");
    expect(transfers).toEqual([]);
    // The caller talking over the AI clears what the browser is playing.
    expect(b.got.some((e) => e.event === "clear" && e.streamSid === "BT1")).toBe(true);

    b.send({ event: "stop" });
    expect(await b.closed).toBe(1000);
    expect(b.got.at(-1)).toEqual({ event: "stop", reason: "caller_hung_up" });
    await until(async () => (await row(callId)).status === "completed");
    const done = await row(callId);
    expect(done.endReason).toBe("caller_hung_up");
    expect(done.endedAt).toBeInstanceOf(Date);
    expect(done.durationS).toBeGreaterThanOrEqual(0);
    // Used: the same ticket can't open the call again.
    expect(await browser(ticket(callId)).opened).toBe(403);
  });

  it("is saved as ended when the browser tab closes", async () => {
    const callId = await testCall();
    const b = browser(ticket(callId));
    expect(await b.opened).toBe("open");
    b.send({ event: "start", start: { streamSid: "BT2", callSid: callId } });
    await until(() => b.got.some((e) => e.event === "started"));
    b.ws.terminate();
    await until(async () => (await row(callId)).status === "completed");
    expect((await row(callId)).endReason).toBe("stream_closed");
  });

  it("is cut off at the time limit, saved with why", async () => {
    const callId = await testCall();
    const b = browser(ticket(callId), { at: shortBase });
    expect(await b.opened).toBe("open");
    b.send({ event: "start", start: { streamSid: "BT3", callSid: callId } });
    expect(await b.closed).toBe(1000);
    expect(b.got.at(-1)).toEqual({ event: "stop", reason: "max_duration" });
    await until(async () => (await row(callId)).status === "completed");
    expect((await row(callId)).endReason).toBe("max_duration");
  });

  it("starts once: of two sockets on one ticket, the second never starts the AI", async () => {
    const callId = await testCall();
    const token = ticket(callId);
    const one = browser(token);
    const two = browser(token);
    expect([await one.opened, await two.opened]).toEqual(["open", "open"]);
    one.send({ event: "start", start: { streamSid: "BT4", callSid: callId } });
    await until(() => one.got.some((e) => e.event === "started"));
    two.send({ event: "start", start: { streamSid: "BT5", callSid: callId } });
    expect(await two.closed).toBe(1011);
    expect(two.got.some((e) => e.event === "started")).toBe(false);
    expect(ai.of("session.update")).toHaveLength(1);
    one.ws.close();
    await until(async () => (await row(callId)).status === "completed");
  });

  it("must name the call it was made for", async () => {
    const callId = await testCall();
    const b = browser(ticket(callId));
    expect(await b.opened).toBe("open");
    b.send({ event: "start", start: { streamSid: "BT6", callSid: await testCall() } });
    expect(await b.closed).toBe(1011);
    expect(await row(callId)).toMatchObject({ status: "ringing", answeredAt: null });
  });

  it("refuses expired, edited, unknown, wrong-salon and phone-call tickets, without starting anything", async () => {
    const callId = await testCall();
    const urbanCall = await testCall(DEMO.urban.id, urbanAgent);
    const phoneCall = await testCall(DEMO.glow.id, glowAgent, "twilio");
    const token = ticket(callId);
    const [body, sig] = token.split(".") as [string, string];
    const refused = [
      ticket(callId, { expiresAt: Date.now() - 1 }),
      ticket(callId, { secret: "someone-elses-secret-0123456789abcdef" }),
      `${body}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`,
      "not-a-ticket",
      // Signed, but for a salon the call isn't in (RLS hides it), and the other way round.
      ticket(callId, { tenantId: DEMO.urban.id }),
      ticket(urbanCall),
      // Signed, but not a browser call.
      ticket(phoneCall),
      // A call that doesn't exist.
      ticket("00000000-0000-4000-8000-000000000000"),
    ];
    for (const t of refused) expect([t, await browser(t).opened]).toEqual([t, 403]);
    expect(ai.sent).toEqual([]);
    for (const id of [callId, urbanCall, phoneCall]) expect(await row(id)).toMatchObject({ status: "ringing", answeredAt: null });
    // The genuine ticket still works afterwards: refusals don't use it up.
    const ok = browser(token);
    expect(await ok.opened).toBe("open");
    ok.ws.close();
  });

  it("refuses a page that isn't the dashboard's, without using the ticket up", async () => {
    const callId = await testCall();
    const token = ticket(callId);
    expect(await browser(token, { origin: "https://evil.example" }).opened).toBe(403);
    expect(await browser(token, { origin: null }).opened).toBe(403);
    expect(dashboardOrigin("http://localhost:4173/", ["http://localhost:4173"])).toBe(true);
    expect(dashboardOrigin("http://localhost:41730", ["http://localhost:4173"])).toBe(false);
    const ok = browser(token, { origin: "http://localhost:4173" });
    expect(await ok.opened).toBe("open");
    ok.ws.close();
  });

  it("hears the caller's audio from while the AI connects, and still greets (lines send silence frames from the start)", async () => {
    connectDelayMs = 300;
    const callId = await testCall();
    const b = browser(ticket(callId));
    expect(await b.opened).toBe("open");
    const hello = Buffer.alloc(160, 0x55).toString("base64");
    b.send({ event: "start", start: { streamSid: "BT7", callSid: callId } });
    // Silence frames every 20 ms, as phone lines and the browser send them, then a word, all before the AI is ready.
    for (let i = 0; i < 5; i++) b.send({ event: "media", media: { payload: FAKE_AUDIO_FRAME } });
    b.send({ event: "media", media: { payload: hello } });
    await until(() => ai.audioIn.includes(hello));
    await ai.idle();
    // The buffered audio reached the AI, and the caller is greeted anyway (talking over it would stop it).
    expect(ai.of("session.update")).toHaveLength(1);
    expect(ai.of("response.create")).toHaveLength(1);
    b.ws.close();
    await until(async () => (await row(callId)).status === "completed");
  });

  it("refuses a suspended or deleted salon's test call", async () => {
    const callId = await testCall();
    const before = await admin.tenant.findUniqueOrThrow({ where: { id: DEMO.glow.id }, select: { status: true } });
    try {
      await admin.tenant.update({ where: { id: DEMO.glow.id }, data: { status: "suspended" } });
      expect(await browser(ticket(callId)).opened).toBe(403);
      await admin.tenant.update({ where: { id: DEMO.glow.id }, data: { status: before.status, deletedAt: new Date() } });
      expect(await browser(ticket(callId)).opened).toBe(403);
    } finally {
      await admin.tenant.update({ where: { id: DEMO.glow.id }, data: { status: before.status, deletedAt: null } });
    }
    expect(await row(callId)).toMatchObject({ status: "ringing" });
  });

  it("refuses a call whose receptionist was deleted", async () => {
    const agent = await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Gone", status: "live" } });
    const callId = await testCall(DEMO.glow.id, agent.id);
    await admin.agent.update({ where: { id: agent.id }, data: { deletedAt: new Date() } });
    expect(await browser(ticket(callId)).opened).toBe(403);
    await admin.call.delete({ where: { id: callId } });
    await admin.agent.delete({ where: { id: agent.id } });
  });
});

describe("browser test call pieces", () => {
  it("lets no ticket in without the shared secret", async () => {
    const redis = new Redis(process.env.TEST_REDIS_URL!);
    try {
      const callId = await testCall();
      const calls = new IncomingCalls({ prisma, tokens: redisStreamTokens(redis), publicBaseUrl: "https://voice.salon.test", twilioAuthToken: "", exotelSecret: "", starter: async () => ({ media: () => undefined, stop: () => undefined }) });
      expect(await calls.browserSession(ticket(callId))).toBeNull();
      const withSecret = new IncomingCalls({ prisma, tokens: redisStreamTokens(redis), publicBaseUrl: "https://voice.salon.test", twilioAuthToken: "", exotelSecret: "", internalToken: TOKEN, starter: async () => ({ media: () => undefined, stop: () => undefined }) });
      expect(await withSecret.browserSession(ticket(callId))).not.toBeNull();
    } finally {
      redis.disconnect();
    }
  });

  it("closes a phone media stream that never sends start", async () => {
    const server = createServer();
    const detach = attachMediaStreams(server, { publicBaseUrl: "https://voice.salon.test", startWithinMs: 100, session: async () => ({ secret: "s3cret", begin: async () => ({ media: () => undefined, stop: () => undefined }) }) });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/exotel-media/tok123?token=${exotelStreamToken("s3cret", "tok123")}`);
      ws.on("error", () => undefined);
      expect(await new Promise((r) => ws.on("close", (code) => r(code)))).toBe(1008);
    } finally {
      detach();
      await new Promise((r) => server.close(r));
    }
  });

  it("doesn't time a call whose browser left while the AI was starting", async () => {
    const server = createServer();
    const stops: string[] = [];
    const detach = attachBrowserTestCalls(server, {
      allowedOrigins: [DASHBOARD],
      maxDurationMs: 150,
      session: async () => ({
        secret: "",
        begin: async () => {
          await new Promise((r) => setTimeout(r, 200));
          return { media: () => undefined, stop: (r: string) => void stops.push(r) };
        },
      }),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const b = browser("anything-goes-here", { at: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` });
      expect(await b.opened).toBe("open");
      b.send({ event: "start", start: { streamSid: "BT8", callSid: "c" } });
      await new Promise((r) => setTimeout(r, 50));
      b.ws.close();
      await new Promise((r) => setTimeout(r, 600));
      expect(stops).toEqual(["stream_closed"]);
    } finally {
      detach();
      await new Promise((r) => server.close(r));
    }
  });

  it("closes a socket that never starts the call", async () => {
    const server = createServer();
    const detach = attachBrowserTestCalls(server, { allowedOrigins: [DASHBOARD], startWithinMs: 100, session: async () => ({ secret: "", begin: async () => ({ media: () => undefined, stop: () => undefined }) }) });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const b = browser("anything-goes-here", { at: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` });
      expect(await b.opened).toBe("open");
      expect(await b.closed).toBe(1008);
    } finally {
      detach();
      await new Promise((r) => server.close(r));
    }
  });
});
