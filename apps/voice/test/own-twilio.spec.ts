// Phase 18A: a salon's own Twilio account for calls, voice side, on a real Postgres (RLS) and Redis. Each webhook is
// checked with the Auth Token of the account the called number is in (routed by `To` first): the salon's own for a
// number it added from its account, the platform's for every other number (and an unknown one). Another salon's token,
// the platform's token on a salon's own number, or a bad signature is refused (403) as before. The callbacks whose URL
// names the salon and call use that call's account; the media stream is signed with it too, and the call is handed to
// the AI with that account's keys (for transfers).
import type { AddressInfo } from "node:net";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { twilioSignature } from "@salon/channels";
import { createPrisma, type PrismaClient } from "@salon/db";
import { encrypt } from "@salon/server-kit";
import { Redis } from "ioredis";
import { WebSocket } from "ws";
import { createApp } from "../src/bootstrap";
import { type CallContext, IncomingCalls } from "../src/calls/incoming-calls";
import { redisStreamTokens } from "../src/calls/stream-tokens";
import { TwilioAccounts } from "../src/calls/twilio-accounts";
import { readEnv } from "../src/env";
import { unavailableTwiml } from "../src/telephony/twiml";

const PUBLIC = "https://voice.salon.test";
const KEY = Buffer.alloc(32, 3).toString("base64");
const PLATFORM = { accountSid: `AC${"0".repeat(31)}1`, authToken: "platform-token-0123456789abcdef0" };
const hex = (c: string) => c.repeat(32);
const A = { accountSid: `AC${hex("a")}`, authToken: hex("1") };
const B = { accountSid: `AC${hex("b")}`, authToken: hex("2") };
const INCOMING = `${PUBLIC}/api/v1/twilio/incoming`;
const base = 1_000_000 + (Date.now() % 8_000_000);
const num = (i: number) => `+1438${String(base + i).padStart(7, "0")}`;
const N = { aOwn: num(1), aPlatform: num(2), bOwn: num(3), cOwn: num(4), unknown: num(5) };

const env = readEnv({
  DATABASE_URL: process.env.TEST_DATABASE_URL!,
  REDIS_URL: process.env.TEST_REDIS_URL!,
  CORS_ORIGINS: "http://localhost:5173",
  VOICE_PUBLIC_URL: PUBLIC,
  TWILIO_AUTH_TOKEN: PLATFORM.authToken,
  TWILIO_ACCOUNT_SID: PLATFORM.accountSid,
  ENCRYPTION_KEY: KEY,
});

let admin: PrismaClient;
let app: NestFastifyApplication;
let ws: string;
const t = { a: "", b: "", c: "" };
const numberIds: Record<string, string> = {};
const started: CallContext[] = [];

async function salon(name: string, own: string[], platform: string[], acct: typeof A | null) {
  const tenant = await admin.tenant.create({ data: { name, slug: `own-twilio-${name}-${Date.now().toString(36)}`, country: "CA", timezone: "America/Toronto", currency: "CAD", status: "active" } });
  const agent = await admin.agent.create({ data: { tenantId: tenant.id, name: `${name} receptionist`, status: "live" } });
  for (const [e164, ownAccount] of [...own.map((e) => [e, true] as const), ...platform.map((e) => [e, false] as const)]) {
    const n = await admin.phoneNumber.create({ data: { tenantId: tenant.id, provider: "twilio", e164, agentId: agent.id, ownAccount, providerSid: ownAccount ? "PN1" : null } });
    numberIds[e164] = n.id;
  }
  if (acct)
    await admin.channelAccount.create({
      data: { tenantId: tenant.id, channel: "voice", status: "connected", configEnc: encrypt(KEY, JSON.stringify({ channel: "voice", provider: "twilio", ...acct, friendlyName: name })) },
    });
  return tenant.id;
}

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  t.a = await salon("a", [N.aOwn], [N.aPlatform], A);
  t.b = await salon("b", [N.bOwn], [], B);
  // A number marked as the salon's own, but no account connected (it can't be checked): refused.
  t.c = await salon("c", [N.cOwn], [], null);
  app = await createApp(env, {
    logger: false,
    starter: async (ctx) => {
      started.push(ctx);
      return { media: () => undefined, stop: async () => void (await ctx.finish("caller_hung_up")) };
    },
  });
  await app.listen(0, "127.0.0.1");
  ws = `ws://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => {
  await app.close();
  await admin.$disconnect();
});

let n = 0;
const sid = () => `CA${Date.now().toString(16)}o${++n}`.padEnd(34, "0");
const ring = (to: string, token: string, extra: Record<string, string> = {}) => {
  const params = { CallSid: sid(), From: "+14165550123", To: to, Direction: "inbound", ...extra };
  return app.inject({
    method: "POST",
    url: "/api/v1/twilio/incoming",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(token, INCOMING, params) },
    payload: new URLSearchParams(params).toString(),
  });
};
const streamUrl = (xml: string) => /<Stream url="([^"]+)"/.exec(xml)?.[1]?.replaceAll("&amp;", "&");

describe("incoming calls: whose token signs", () => {
  it("a salon's own number: its own token, never the platform's or another salon's", async () => {
    const ok = await ring(N.aOwn, A.authToken);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("<Connect><Stream");
    expect((await ring(N.aOwn, PLATFORM.authToken)).statusCode).toBe(403);
    // Salon A's token can't stand in for salon B's number (nor B's for A's).
    expect((await ring(N.bOwn, A.authToken)).statusCode).toBe(403);
    expect((await ring(N.aOwn, B.authToken)).statusCode).toBe(403);
    expect((await ring(N.bOwn, B.authToken)).statusCode).toBe(200);
  });

  it("a number on the platform's account: the platform's token, also for a salon that has its own account", async () => {
    const ok = await ring(N.aPlatform, PLATFORM.authToken);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("<Connect><Stream");
    expect((await ring(N.aPlatform, A.authToken)).statusCode).toBe(403);
  });

  it("an unknown number or a bad signature is refused exactly as before; nothing is saved", async () => {
    const unknown = await ring(N.unknown, PLATFORM.authToken);
    expect(unknown.statusCode).toBe(200);
    expect(unknown.body).toBe(unavailableTwiml());
    expect((await ring(N.unknown, A.authToken)).statusCode).toBe(403);
    const params = { CallSid: sid(), From: "+14165550123", To: N.aOwn };
    const bad = await app.inject({ method: "POST", url: "/api/v1/twilio/incoming", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "nope" }, payload: new URLSearchParams(params).toString() });
    expect(bad.statusCode).toBe(403);
    // No To: the platform's token, as before (then 400 for the missing field once signed).
    const noTo = { CallSid: sid(), From: "+14165550123" };
    const unsigned = await app.inject({ method: "POST", url: "/api/v1/twilio/incoming", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(A.authToken, INCOMING, noTo) }, payload: new URLSearchParams(noTo).toString() });
    expect(unsigned.statusCode).toBe(403);
    expect(await admin.call.count({ where: { providerCallSid: params.CallSid } })).toBe(0);
  });

  it("an own number whose salon has no account connected can't be checked: refused, with any token", async () => {
    for (const token of [PLATFORM.authToken, A.authToken]) expect((await ring(N.cOwn, token)).statusCode).toBe(403);
  });
});

describe("the call's stream and callbacks use the call's account", () => {
  function stream(url: string, token: string) {
    const local = url.replace(/^wss:\/\/voice\.salon\.test/, ws);
    const s = new WebSocket(local, { headers: { "x-twilio-signature": twilioSignature(token, url, {}) } });
    const opened = new Promise<"open" | number>((r) => {
      s.on("open", () => r("open"));
      s.on("unexpected-response", (_q, res) => r(res.statusCode ?? 0));
      s.on("error", () => undefined);
    });
    return { s, opened };
  }
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(ok()).toBe(true);
  };

  it("an own number's stream opens only with the salon's signature, and the AI gets the salon's keys", async () => {
    const CallSid = sid();
    const params = { CallSid, From: "+14165550124", To: N.aOwn, Direction: "inbound" };
    const res = await app.inject({ method: "POST", url: "/api/v1/twilio/incoming", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(A.authToken, INCOMING, params) }, payload: new URLSearchParams(params).toString() });
    const url = streamUrl(res.body)!;
    expect(await stream(url, PLATFORM.authToken).opened).toBe(403);
    const ok = stream(url, A.authToken);
    expect(await ok.opened).toBe("open");
    ok.s.send(JSON.stringify({ event: "start", start: { streamSid: "MZ18", callSid: CallSid } }));
    await until(() => started.some((c) => c.providerCallSid === CallSid));
    expect(started.find((c) => c.providerCallSid === CallSid)!.twilioAccount).toEqual(A);
    ok.s.close();
  });

  it("Phase 18 review: the number removed mid-call, the call keeps the salon's account (its callbacks, stream and transfers)", async () => {
    const D = { accountSid: `AC${hex("d")}`, authToken: hex("4") };
    const e164 = num(6);
    const td = await salon("d", [e164], [], D);
    const CallSid = sid();
    const params = { CallSid, From: "+14165550126", To: e164, Direction: "inbound" };
    const res = await app.inject({ method: "POST", url: "/api/v1/twilio/incoming", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(D.authToken, INCOMING, params) }, payload: new URLSearchParams(params).toString() });
    const url = streamUrl(res.body)!;
    const c = await admin.call.findFirstOrThrow({ where: { providerCallSid: CallSid } });
    // Kept on the call when it came in.
    expect(c).toMatchObject({ tenantId: td, phoneNumberId: numberIds[e164], ownAccount: true });
    // The owner removes the number (the row is deleted; the call's phone_number_id goes NULL).
    await admin.phoneNumber.delete({ where: { id: numberIds[e164]! } });
    expect(await admin.call.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ phoneNumberId: null, ownAccount: true });
    // The stream: signed with the salon's token; the AI gets the salon's keys (for a transfer).
    expect(await stream(url, PLATFORM.authToken).opened).toBe(403);
    const ok = stream(url, D.authToken);
    expect(await ok.opened).toBe("open");
    ok.s.send(JSON.stringify({ event: "start", start: { streamSid: "MZ20", callSid: CallSid } }));
    await until(() => started.some((x) => x.providerCallSid === CallSid));
    expect(started.find((x) => x.providerCallSid === CallSid)!.twilioAccount).toEqual(D);
    ok.s.close();
    // A callback naming the call is still checked with the salon's token, never the platform's.
    const path = `/api/v1/twilio/dial-result?tenant=${td}&call=${c.id}`;
    const cb = { CallSid, DialCallStatus: "busy" };
    const post = (token: string) =>
      app.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(token, `${PUBLIC}${path}`, cb) }, payload: new URLSearchParams(cb).toString() });
    expect((await post(PLATFORM.authToken)).statusCode).toBe(403);
    expect((await post(D.authToken)).statusCode).not.toBe(403);
  });

  it("Phase 18 review: a call to a platform number is kept on the platform's account", async () => {
    const CallSid = sid();
    expect((await ring(N.aPlatform, PLATFORM.authToken, { CallSid })).statusCode).toBe(200);
    expect(await admin.call.findFirstOrThrow({ where: { providerCallSid: CallSid } })).toMatchObject({ ownAccount: false });
  });

  it("a platform number's call is put through with the platform's keys", async () => {
    const CallSid = sid();
    const params = { CallSid, From: "+14165550125", To: N.aPlatform, Direction: "inbound" };
    const res = await app.inject({ method: "POST", url: "/api/v1/twilio/incoming", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(PLATFORM.authToken, INCOMING, params) }, payload: new URLSearchParams(params).toString() });
    const url = streamUrl(res.body)!;
    expect(await stream(url, A.authToken).opened).toBe(403);
    const ok = stream(url, PLATFORM.authToken);
    expect(await ok.opened).toBe("open");
    ok.s.send(JSON.stringify({ event: "start", start: { streamSid: "MZ19", callSid: CallSid } }));
    await until(() => started.some((c) => c.providerCallSid === CallSid));
    expect(started.find((c) => c.providerCallSid === CallSid)!.twilioAccount).toEqual(PLATFORM);
    ok.s.close();
  });

  it("status callbacks of an outbound call: the account of the call's number, named by the URL's salon and call", async () => {
    const mk = async (tenantId: string, e164: string) =>
      // The account is kept on the call when it is made (calls.own_account, Phase 18 review), as the dialler does.
      (await admin.call.create({ data: { tenantId, phoneNumberId: numberIds[e164]!, ownAccount: (await admin.phoneNumber.findUniqueOrThrow({ where: { id: numberIds[e164]! } })).ownAccount, direction: "outbound", fromE164: e164, toE164: "+14165550199", provider: "twilio", status: "ringing" } })).id;
    const post = (tenantId: string, callId: string, token: string) => {
      const path = `/api/v1/twilio/outbound-status?tenant=${tenantId}&call=${callId}`;
      const params = { CallSid: sid(), CallStatus: "ringing" };
      return app.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(token, `${PUBLIC}${path}`, params) }, payload: new URLSearchParams(params).toString() });
    };
    const own = await mk(t.a, N.aOwn);
    expect((await post(t.a, own, A.authToken)).statusCode).toBe(204);
    expect((await post(t.a, own, PLATFORM.authToken)).statusCode).toBe(403);
    expect((await post(t.a, own, B.authToken)).statusCode).toBe(403);
    // Salon B can't sign a callback for salon A's call by naming its own salon in the URL: B can't see A's call, so
    // the platform's token is asked for.
    expect((await post(t.b, own, B.authToken)).statusCode).toBe(403);
    const plat = await mk(t.a, N.aPlatform);
    expect((await post(t.a, plat, PLATFORM.authToken)).statusCode).toBe(204);
    expect((await post(t.a, plat, A.authToken)).statusCode).toBe(403);
    // dial-result and outbound (the call's TwiML) are checked the same way.
    const path = `/api/v1/twilio/outbound?tenant=${t.a}&call=${own}`;
    const params = { CallSid: sid(), AnsweredBy: "human" };
    const signed = (token: string) =>
      app.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(token, `${PUBLIC}${path}`, params) }, payload: new URLSearchParams(params).toString() });
    expect((await signed(PLATFORM.authToken)).statusCode).toBe(403);
    expect((await signed(A.authToken)).statusCode).toBe(200);
  });
});

describe("the owner's test call (placed by the API from the salon's own number)", () => {
  const signedPost = (path: string, params: Record<string, string>, token: string) =>
    app.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(token, `${PUBLIC}${path}`, params) }, payload: new URLSearchParams(params).toString() });

  it("answered: the AI receptionist starts on a stream signed by the salon's account; never with another account's signature", async () => {
    const callId = (await admin.call.create({ data: { tenantId: t.a, agentId: (await admin.phoneNumber.findUniqueOrThrow({ where: { id: numberIds[N.aOwn]! } })).agentId, phoneNumberId: numberIds[N.aOwn]!, ownAccount: true, direction: "outbound", fromE164: N.aOwn, toE164: "+14165550142", provider: "twilio", status: "ringing" } })).id;
    const path = `/api/v1/twilio/test-call?tenant=${t.a}&call=${callId}`;
    const CallSid = sid();
    expect((await signedPost(path, { CallSid }, PLATFORM.authToken)).statusCode).toBe(403);
    expect((await signedPost(path, { CallSid }, B.authToken)).statusCode).toBe(403);
    const ok = await signedPost(path, { CallSid }, A.authToken);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("<Connect><Stream");
    // The CallSid Twilio gave is taken when the API hadn't saved it yet; another CallSid for the call just hangs up.
    expect((await admin.call.findUniqueOrThrow({ where: { id: callId } })).providerCallSid).toBe(CallSid);
    expect((await signedPost(path, { CallSid: sid() }, A.authToken)).body).not.toContain("<Stream");
    // Not answered: its status callback ends it.
    const status = `/api/v1/twilio/test-call-status?tenant=${t.a}&call=${callId}`;
    expect((await signedPost(status, { CallSid, CallStatus: "no-answer" }, PLATFORM.authToken)).statusCode).toBe(403);
    expect((await signedPost(status, { CallSid, CallStatus: "no-answer" }, A.authToken)).statusCode).toBe(204);
    expect(await admin.call.findUniqueOrThrow({ where: { id: callId } })).toMatchObject({ status: "no_answer", endReason: "no-answer" });
  });

  it("a call with an outbound row (a client's) is not a test call: hung up", async () => {
    const client = await admin.client.create({ data: { tenantId: t.a, firstName: "Test", phoneE164: "+14165550143" } });
    const c = await admin.call.create({ data: { tenantId: t.a, phoneNumberId: numberIds[N.aOwn]!, ownAccount: true, direction: "outbound", fromE164: N.aOwn, toE164: "+14165550143", provider: "twilio", status: "ringing" } });
    await admin.outboundCall.create({ data: { tenantId: t.a, clientId: client.id, reason: "REMINDER", scheduledAt: new Date(), status: "dialing", callId: c.id } });
    const r = await signedPost(`/api/v1/twilio/test-call?tenant=${t.a}&call=${c.id}`, { CallSid: sid() }, A.authToken);
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain("<Stream");
  });
});

describe("the salon's keys are kept briefly and read again when they change", () => {
  it("a replaced Auth Token works at once (the kept one fails, so the keys are read again); the old one stops", async () => {
    const prisma = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 2 });
    const redis = new Redis(process.env.TEST_REDIS_URL!);
    try {
      const accounts = new TwilioAccounts({ prisma, encryptionKey: KEY, platform: PLATFORM, ttlMs: 60_000, refreshEveryMs: 0 });
      const calls = new IncomingCalls({ prisma, tokens: redisStreamTokens(redis), publicBaseUrl: PUBLIC, twilioAuthToken: PLATFORM.authToken, exotelSecret: "", accounts });
      const req = (token: string) => {
        const params = { CallSid: sid(), From: "+14165550126", To: N.bOwn };
        return calls.verify("twilio", { params, headers: { "x-twilio-signature": twilioSignature(token, INCOMING, params) } });
      };
      expect(await req(B.authToken)).toBe(true);
      const rotated = hex("9");
      await admin.channelAccount.updateMany({ where: { tenantId: t.b, channel: "voice", deletedAt: null }, data: { configEnc: encrypt(KEY, JSON.stringify({ channel: "voice", provider: "twilio", accountSid: B.accountSid, authToken: rotated })) } });
      expect(await req(rotated)).toBe(true);
      expect(await req(B.authToken)).toBe(false);
      // Without ENCRYPTION_KEY the salon's keys can't be read: its numbers are refused, the platform's still work.
      const keyless = new IncomingCalls({ prisma, tokens: redisStreamTokens(redis), publicBaseUrl: PUBLIC, twilioAuthToken: PLATFORM.authToken, exotelSecret: "", routingCacheTtlMs: 0 });
      const p1 = { CallSid: sid(), From: "+14165550126", To: N.bOwn };
      expect(await keyless.verify("twilio", { params: p1, headers: { "x-twilio-signature": twilioSignature(rotated, INCOMING, p1) } })).toBe(false);
      const p2 = { CallSid: sid(), From: "+14165550126", To: N.aPlatform };
      expect(await keyless.verify("twilio", { params: p2, headers: { "x-twilio-signature": twilioSignature(PLATFORM.authToken, INCOMING, p2) } })).toBe(true);
    } finally {
      await admin.channelAccount.updateMany({ where: { tenantId: t.b, channel: "voice", deletedAt: null }, data: { configEnc: encrypt(KEY, JSON.stringify({ channel: "voice", provider: "twilio", ...B })) } });
      await prisma.$disconnect();
      redis.disconnect();
    }
  });

  it("ENCRYPTION_KEY is optional for the voice service, and must be 32 bytes when set", () => {
    const e = { DATABASE_URL: "postgresql://localhost:5432/x", REDIS_URL: "redis://localhost:6379", CORS_ORIGINS: "http://localhost:5173" };
    expect(readEnv(e).ENCRYPTION_KEY).toBeUndefined();
    expect(readEnv({ ...e, ENCRYPTION_KEY: "" }).ENCRYPTION_KEY).toBeUndefined();
    expect(readEnv({ ...e, ENCRYPTION_KEY: KEY }).ENCRYPTION_KEY).toBe(KEY);
    expect(() => readEnv({ ...e, ENCRYPTION_KEY: "short" })).toThrow(/32 bytes/);
  });
});
