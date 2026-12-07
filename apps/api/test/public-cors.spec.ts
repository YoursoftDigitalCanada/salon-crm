// CORS (PLAN.md §7 "Public", §D widget and custom domains): the public booking API answers any site, without cookies;
// everything else only answers the allow-listed apps, with cookies.
import { type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const req = (
  method: "GET" | "OPTIONS",
  url: string,
  origin: string,
  extra: Record<string, string> = {},
) => h.app.inject({ method, url, headers: { origin, ...extra } });

describe("CORS", () => {
  it("public routes: any origin, never credentials; preflight for a POST with an Idempotency-Key passes", async () => {
    const r = await req(
      "GET",
      "/api/v1/public/no-such-salon-here",
      "https://book.some-salon.example",
    );
    expect(r.statusCode).toBe(404);
    expect(r.headers["access-control-allow-origin"]).toBe("*");
    expect(r.headers["access-control-allow-credentials"]).toBeUndefined();
    const pre = await req("OPTIONS", "/api/v1/public/x/bookings", "https://blog.example", {
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type,idempotency-key",
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("*");
    expect(String(pre.headers["access-control-allow-headers"]).toLowerCase()).toContain(
      "idempotency-key",
    );
    expect(String(pre.headers["access-control-allow-methods"])).toContain("PATCH");
  });

  it("everything else: only the allow-list, with credentials; a look-alike path isn't public", async () => {
    const bad = await req("GET", "/api/v1/auth/me", "https://evil.example");
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
    for (const url of ["/api/v1/publicity", "/api/v1/clients?x=/api/v1/public/"]) {
      expect(
        (await req("GET", url, "https://evil.example")).headers["access-control-allow-origin"],
      ).toBeUndefined();
    }
    const good = await req("GET", "/api/v1/auth/me", "http://localhost:5173");
    expect(good.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(good.headers["access-control-allow-credentials"]).toBe("true");
  });
});
