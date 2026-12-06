import { runChecks } from "../src/health";

describe("runChecks", () => {
  it("is ok when every check passes", async () => {
    const r = await runChecks({ service: "t", version: "1", checks: { a: async () => undefined, b: async () => undefined } });
    expect(r.status).toBe("ok");
    expect(r.checks.a?.ok).toBe(true);
  });

  it("is degraded and reports the error when one check fails, without hiding the others", async () => {
    const r = await runChecks({
      service: "t",
      version: "1",
      checks: { db: async () => { throw new Error("connection refused"); }, redis: async () => undefined },
    });
    expect(r.status).toBe("degraded");
    expect(r.checks.db).toMatchObject({ ok: false, error: "connection refused" });
    expect(r.checks.redis?.ok).toBe(true);
  });

  it("times out a hanging check instead of hanging the endpoint", async () => {
    const start = Date.now();
    const r = await runChecks({ service: "t", version: "1", timeoutMs: 50, checks: { slow: () => new Promise(() => undefined) } });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(r.checks.slow).toMatchObject({ ok: false, error: "slow timed out after 50ms" });
  });

  it("handles non-Error throws", async () => {
    const r = await runChecks({ service: "t", version: "1", checks: { x: async () => { throw "boom"; } } });
    expect(r.checks.x?.error).toBe("boom");
  });

  it("is ok with no checks configured", async () => {
    expect((await runChecks({ service: "t", version: "1", checks: {} })).status).toBe("ok");
  });
});
