import { expect, test } from "@playwright/test";

const services = [
  { name: "api", base: "http://localhost:4000" },
  { name: "voice", base: "http://localhost:4100" },
];

for (const s of services) {
  test.describe(`${s.name} service`, () => {
    test("liveness and readiness are green against real Postgres + Redis", async ({ request }) => {
      const health = await request.get(`${s.base}/api/v1/health`);
      expect(health.status()).toBe(200);
      expect(await health.json()).toMatchObject({ status: "ok", service: s.name });
      const ready = await request.get(`${s.base}/api/v1/ready`);
      expect(ready.status()).toBe(200);
      expect(await ready.json()).toMatchObject({ checks: { postgres: { ok: true }, redis: { ok: true } } });
    });

    test("unknown route gives JSON 404 with a request id header", async ({ request }) => {
      const res = await request.get(`${s.base}/api/v1/does-not-exist`);
      expect(res.status()).toBe(404);
      expect((await res.json()).error.code).toBe("NOT_FOUND");
      expect(res.headers()["x-request-id"]).toBeTruthy();
    });

    test("browser on the dashboard origin may call it (CORS)", async ({ request }) => {
      const res = await request.fetch(`${s.base}/api/v1/health`, {
        method: "OPTIONS",
        headers: { origin: "http://localhost:4173", "access-control-request-method": "GET" },
      });
      expect(res.headers()["access-control-allow-origin"]).toBe("http://localhost:4173");
    });

    test("a foreign origin is not allowed (CORS)", async ({ request }) => {
      const res = await request.fetch(`${s.base}/api/v1/health`, {
        method: "OPTIONS",
        headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
      });
      expect(res.headers()["access-control-allow-origin"]).toBeUndefined();
    });

    test("handles 50 concurrent health requests without errors", async ({ request }) => {
      const results = await Promise.all(Array.from({ length: 50 }, () => request.get(`${s.base}/api/v1/health`)));
      expect(results.every((r) => r.status() === 200)).toBe(true);
    });
  });
}
