// Phase 17 (Dev B): the worker's health, readiness and metrics server (src/health.ts).
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { startHealthServer } from "../src/health";

let ok = true;
let server: Server;
let base: string;
beforeAll(async () => {
  server = await startHealthServer({
    port: 0,
    host: "127.0.0.1",
    version: "9.9.9",
    checks: {
      postgres: async () => undefined,
      redis: async () => {
        if (!ok) throw new Error("connect ECONNREFUSED");
      },
    },
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("worker health server", () => {
  it("answers liveness without touching dependencies", async () => {
    const r = await fetch(`${base}/api/v1/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "ok", service: "worker", version: "9.9.9" });
  });

  it("is ready only while Postgres and Redis answer (503 otherwise, with the failing check)", async () => {
    let r = await fetch(`${base}/api/v1/ready`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "ok", checks: { postgres: { ok: true }, redis: { ok: true } } });
    ok = false;
    r = await fetch(`${base}/api/v1/ready`);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ status: "degraded", checks: { redis: { ok: false, error: "connect ECONNREFUSED" } } });
    ok = true;
  });

  it("serves Prometheus metrics, and nothing else", async () => {
    const r = await fetch(`${base}/api/v1/metrics`);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("process_resident_memory_bytes");
    expect(text).toContain('service="worker"');
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/health`, { method: "POST" })).status).toBe(405);
  });
});
