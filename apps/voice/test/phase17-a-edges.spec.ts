// Phase 17 QA (Dev A's security pass), voice side: the incoming-call flood cap (600 a minute per address and provider,
// IPv6 per /64, counted before the signature check). Edges: the exact boundary, concurrency, IPv4-mapped spellings
// (the API's rateLimitIp collapses all of them to the IPv4 address: review finding 15), Redis down, X-Forwarded-For.
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Redis } from "ioredis";
import { createApp } from "../src/bootstrap";
import { floodKey, INCOMING_FLOOD } from "../src/calls/incoming-call.controller";
import { readEnv } from "../src/env";

const probe = (msg: string, data?: unknown) => console.log(`PROBE ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);

const env = readEnv({
  DATABASE_URL: process.env.TEST_DATABASE_URL!,
  REDIS_URL: process.env.TEST_REDIS_URL!,
  CORS_ORIGINS: "http://localhost:5173",
  VOICE_PUBLIC_URL: "https://voice.salon.test",
  TWILIO_AUTH_TOKEN: "twilio-auth-qa",
  EXOTEL_WEBHOOK_SECRET: "exotel-secret-qa",
});

let app: NestFastifyApplication | undefined;
let redis: Redis | undefined;
beforeAll(async () => {
  app = await createApp(env, { logger: false });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  redis = new Redis(env.REDIS_URL);
});
afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  app = undefined;
  redis = undefined;
});

const ring = (provider: "twilio" | "exotel", ip: string, headers: Record<string, string> = {}) =>
  app!.inject({ method: "POST", url: `/api/v1/${provider}/incoming`, remoteAddress: ip, headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, payload: "CallSid=CA1&From=%2B15145550100&To=%2B15145550190" });

let n = 0;
const freshV4 = () => `198.51.100.${(++n * 37 + (process.pid % 200)) % 250 + 1}`;
const freshNet = () => `2001:db8:${((process.pid + ++n * 131) % 0xffff).toString(16)}:${(Date.now() % 0xffff).toString(16)}`;

describe("incoming-call flood cap: edges", () => {
  it("IPv4-mapped IPv6 in every spelling counts as the IPv4 address (as the API's rate limits do)", () => {
    const want = "voice-flood:twilio:203.0.113.9";
    const spellings = ["::ffff:203.0.113.9", "::FFFF:203.0.113.9", "::ffff:cb00:7109", "::FFFF:CB00:7109", "0:0:0:0:0:ffff:cb00:7109", "0:0:0:0:0:ffff:203.0.113.9"];
    const got = spellings.map((ip) => [ip, floodKey("twilio", ip)]);
    probe("voice floodKey for IPv4-mapped spellings", got);
    expect(got).toEqual(spellings.map((ip) => [ip, want]));
  });

  it("different IPv4-mapped addresses never share one bucket", () => {
    expect(floodKey("twilio", "::ffff:cb00:7109")).not.toBe(floodKey("twilio", "::ffff:c633:6401"));
  });

  it("the 600th call in the minute passes (to the signature check), the 601st is 429 with Retry-After", async () => {
    const ip = freshV4();
    const key = floodKey("twilio", ip);
    await redis!.set(key, String(INCOMING_FLOOD.max - 1), "EX", 60);
    expect((await ring("twilio", ip)).statusCode).toBe(403);
    const over = await ring("twilio", ip);
    expect(over.statusCode).toBe(429);
    const ra = Number(over.headers["retry-after"]);
    expect(ra).toBeGreaterThan(0);
    expect(ra).toBeLessThanOrEqual(60);
  });

  it("concurrent calls at the edge: exactly the remaining 10 get through", async () => {
    const ip = freshV4();
    const key = floodKey("exotel", ip);
    await redis!.set(key, String(INCOMING_FLOOD.max - 10), "EX", 60);
    const all = await Promise.all(Array.from({ length: 30 }, () => ring("exotel", ip)));
    expect(all.filter((r) => r.statusCode !== 429).length).toBe(10);
    expect(await redis!.ttl(key)).toBeGreaterThan(0);
  });

  it("IPv6 neighbours in one /64 share the bucket; the next /64 has its own", async () => {
    const net = freshNet();
    await redis!.set(floodKey("twilio", `${net}::1`), String(INCOMING_FLOOD.max), "EX", 60);
    expect((await ring("twilio", `${net}:dead:beef:1:2`)).statusCode).toBe(429);
    const parts = net.split(":");
    const other = [...parts.slice(0, 3), (parseInt(parts[3]!, 16) ^ 1).toString(16)].join(":");
    expect((await ring("twilio", `${other}::1`)).statusCode).toBe(403);
  });

  it("Redis down: refused (5xx), never answered with call XML", async () => {
    const clients = app!.get<{ redis: Redis }>("VOICE_CLIENTS");
    clients.redis.disconnect(false);
    let status: number;
    let type: unknown;
    try {
      const r = await ring("twilio", freshV4());
      status = r.statusCode;
      type = r.headers["content-type"];
    } finally {
      await clients.redis.connect().catch(() => undefined);
    }
    probe("voice flood cap with Redis down", { status, type });
    expect(status).toBeGreaterThanOrEqual(500);
    expect(String(type)).not.toMatch(/xml/);
  });

  it("PROBE: X-Forwarded-For picks the counted address (trustProxy: true)", async () => {
    const real = freshV4();
    const spoof = freshV4();
    await ring("twilio", real, { "x-forwarded-for": spoof });
    const counted = { real: await redis!.get(floodKey("twilio", real)), spoof: await redis!.get(floodKey("twilio", spoof)) };
    probe("voice X-Forwarded-For", counted);
    expect(counted.real ?? counted.spoof).toBe("1");
  });
});
