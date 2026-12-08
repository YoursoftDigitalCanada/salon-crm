// Phase 17 (Dev B): the API's Prometheus metrics (packages/server-kit/src/observability.ts, registered by configureApp).
import { DEMO } from "@salon/db";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(async () => {
  await h.close();
});

describe("GET /api/v1/metrics", () => {
  it("counts requests by Nest route template, with no sign-in needed on the internal network", async () => {
    await call(h, "GET", `/public/${DEMO.glow.slug}`);
    await call(h, "GET", "/clients/00000000-0000-4000-8000-000000000000"); // 401: still a known route
    const r = await h.app.inject({ method: "GET", url: "/api/v1/metrics" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/plain/);
    expect(r.body).toMatch(/http_request_duration_seconds_count\{service="api",method="GET",route="\/api\/v1\/public\/:slug",status_code="200"\} \d+/);
    expect(r.body).toMatch(/route="\/api\/v1\/clients\/:id",status_code="401"/);
    expect(r.body).not.toContain(DEMO.glow.slug);
    expect(r.body).toContain('service="api"');
  });
});
