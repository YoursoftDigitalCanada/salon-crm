// Phase 17 review (finding 8): the "a call is ringing" webhooks (Twilio, Exotel) have a flood cap per address and
// provider, counted before the signature is checked: over 600 a minute from one address (IPv6: one /64) is 429 with
// Retry-After; another address, or the other provider, is unaffected. The counter always has a TTL (atomic).
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Redis } from "ioredis";
import { createApp } from "../src/bootstrap";
import { floodKey, INCOMING_FLOOD } from "../src/calls/incoming-call.controller";
import { readEnv } from "../src/env";

const env = readEnv({
  DATABASE_URL: process.env.TEST_DATABASE_URL!,
  REDIS_URL: process.env.TEST_REDIS_URL!,
  CORS_ORIGINS: "http://localhost:5173",
  VOICE_PUBLIC_URL: "https://voice.salon.test",
  TWILIO_AUTH_TOKEN: "twilio-auth-test",
  EXOTEL_WEBHOOK_SECRET: "exotel-secret-test",
});

let app: NestFastifyApplication;
let redis: Redis;
beforeAll(async () => {
  app = await createApp(env, { logger: false });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  redis = new Redis(env.REDIS_URL);
});
afterAll(async () => {
  await app.close();
  redis.disconnect();
});

const ring = (provider: "twilio" | "exotel", ip: string) =>
  app.inject({ method: "POST", url: `/api/v1/${provider}/incoming`, remoteAddress: ip, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "CallSid=CA1&From=%2B15145550100&To=%2B15145550190" });

describe("incoming-call flood cap", () => {
  it("counts per address (IPv6 per /64) and provider; over the cap is 429 before the signature check", async () => {
    const net = `2001:db8:${(process.pid % 0xffff).toString(16)}:${(Date.now() % 0xffff).toString(16)}`;
    expect(floodKey("twilio", `${net}::1`)).toBe(floodKey("twilio", `${net}:ffff::9`));
    expect(floodKey("twilio", "::ffff:203.0.113.9")).toBe("voice-flood:twilio:203.0.113.9");
    // Under the cap: the signature check answers (403, unsigned).
    expect((await ring("twilio", `${net}::1`)).statusCode).toBe(403);
    const key = floodKey("twilio", `${net}::1`);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    await redis.set(key, String(INCOMING_FLOOD.max), "KEEPTTL");
    const over = await ring("twilio", `${net}::2`);
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("RATE_LIMITED");
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    // The other provider and another address are not affected.
    expect((await ring("exotel", `${net}::2`)).statusCode).toBe(403);
    expect((await ring("twilio", "203.0.113.77")).statusCode).toBe(403);
  });

  it("a counter that somehow lost its TTL gets one on the next hit (never locked out for good)", async () => {
    const ip = `198.51.100.${(process.pid % 200) + 1}`;
    const key = floodKey("exotel", ip);
    await redis.set(key, "3");
    expect(await redis.ttl(key)).toBe(-1);
    await ring("exotel", ip);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    await redis.del(key);
  });
});
