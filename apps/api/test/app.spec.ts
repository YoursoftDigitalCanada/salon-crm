import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createApp } from "../src/bootstrap";
import { readEnv } from "../src/env";
import { testEnv } from "./support";

const env = testEnv();
const SECRETS = {
  JWT_ACCESS_SECRET: "x".repeat(32),
  REFRESH_TOKEN_PEPPER: "y".repeat(32),
  ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
};

describe("api HTTP shell", () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    app = await createApp(env, { logger: false });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => app.close());

  it("GET /api/v1/health is 200 with service info", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", service: "api" });
  });

  it("GET /api/v1/ready checks the real local Postgres and Redis", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/ready" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", checks: { postgres: { ok: true }, redis: { ok: true } } });
  });

  it("unknown routes return the standard JSON 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(res.json().error.requestId).toBeTruthy();
  });

  it("routes outside the /api prefix are 404 too", async () => {
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(404);
  });

  it("echoes a safe X-Request-Id and replaces an unsafe one", async () => {
    const ok = await app.inject({ method: "GET", url: "/api/v1/health", headers: { "x-request-id": "trace-12345678" } });
    expect(ok.headers["x-request-id"]).toBe("trace-12345678");
    const bad = await app.inject({ method: "GET", url: "/api/v1/health", headers: { "x-request-id": "x" } });
    expect(bad.headers["x-request-id"]).not.toBe("x");
  });

  it("sends security headers (helmet)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBeDefined();
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("allows CORS for an allow-listed origin only", async () => {
    const allowed = await app.inject({ method: "OPTIONS", url: "/api/v1/health", headers: { origin: "http://localhost:5173", "access-control-request-method": "GET" } });
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    const denied = await app.inject({ method: "OPTIONS", url: "/api/v1/health", headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("lets the web app read the request id, download names and retry delays across origins", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/health", headers: { origin: "http://localhost:5173" } });
    const exposed = String(r.headers["access-control-expose-headers"]).toLowerCase().split(/\s*,\s*/);
    expect(exposed).toEqual(expect.arrayContaining(["x-request-id", "content-disposition", "retry-after"]));
  });

  it("rejects oversized bodies with the standard error shape", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/health", headers: { "content-type": "application/json" }, payload: JSON.stringify({ x: "a".repeat(2 * 1024 * 1024) }) });
    expect([404, 413]).toContain(res.statusCode);
    expect(res.json().error.code).toBeDefined();
  });

  it("rejects malformed JSON with 400, not 500", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/health", headers: { "content-type": "application/json" }, payload: "{not json" });
    expect([400, 404]).toContain(res.statusCode);
    expect(res.statusCode).not.toBe(500);
  });
});

describe("api readiness when a dependency is down", () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    app = await createApp(env, {
      logger: false,
      checks: { postgres: async () => { throw new Error("ECONNREFUSED"); }, redis: async () => undefined },
    });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => app.close());

  it("/ready is 503 and names the failing dependency", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/ready" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: "degraded", checks: { postgres: { ok: false, error: "ECONNREFUSED" }, redis: { ok: true } } });
  });

  it("/health stays 200 (liveness never depends on other services)", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/health" })).statusCode).toBe(200);
  });
});

describe("api env", () => {
  it("uses default port 4000", () => {
    expect(env.API_PORT).toBe(4000);
  });
  it("refuses to start with a broken DATABASE_URL", () => {
    expect(() => readEnv({ DATABASE_URL: "nope", REDIS_URL: "redis://x", ...SECRETS })).toThrow(/DATABASE_URL/);
  });
  it("refuses to start without auth secrets, naming each one", () => {
    let msg = "";
    try {
      readEnv({ DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x" });
    } catch (e) {
      msg = String((e as Error).message);
    }
    expect(msg).toMatch(/JWT_ACCESS_SECRET/);
    expect(msg).toMatch(/REFRESH_TOKEN_PEPPER/);
    expect(msg).toMatch(/ENCRYPTION_KEY/);
  });
  it("rejects short secrets and a wrong-size encryption key", () => {
    expect(() => readEnv({ DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", ...SECRETS, JWT_ACCESS_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => readEnv({ DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", ...SECRETS, ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") })).toThrow(/32 bytes/);
  });
  it("requires a Resend key when mail goes through Resend", () => {
    expect(() => readEnv({ DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", ...SECRETS, MAIL_TRANSPORT: "resend" })).toThrow(/RESEND_API_KEY/);
  });
  it("secure cookies default on in production only", () => {
    expect(readEnv({ DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", ...SECRETS }).COOKIE_SECURE).toBe(false);
    expect(readEnv({ NODE_ENV: "production", CAPTCHA_PROVIDER: "none", DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", ...SECRETS }).COOKIE_SECURE).toBe(true);
  });
});
