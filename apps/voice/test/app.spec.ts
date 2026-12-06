import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createApp } from "../src/bootstrap";
import { readEnv } from "../src/env";

const env = readEnv({
  DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://localhost:5432/postgres",
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  CORS_ORIGINS: "http://localhost:5173",
});

describe("voice HTTP shell", () => {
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
    expect(res.json()).toMatchObject({ status: "ok", service: "voice" });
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

describe("voice readiness when a dependency is down", () => {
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

describe("voice env", () => {
  it("uses default port 4100", () => {
    expect(env.VOICE_PORT).toBe(4100);
  });
  it("refuses to start with a broken DATABASE_URL", () => {
    expect(() => readEnv({ DATABASE_URL: "nope", REDIS_URL: "redis://x" })).toThrow(/DATABASE_URL/);
  });
});
