// A salon's own domain and subdomain (PLAN.md §0 "Booking URL", §4 "Custom domains", Phase 7): claim, prove ownership
// with a TXT record (DNS_MODE=fake: records come from POST /dev/dns), the booking page answering there, and Caddy's
// on-demand TLS check that only lets through real salons' subdomains and verified domains.
import { readEnv } from "../src/env";
import { call, freshIp, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness({ BOOKING_URL: "https://yourcrm.test", CUSTOM_DOMAIN_TARGET: "domains.yourcrm.test" });
});
afterAll(() => h.close());

let n = 0;
/** A domain nobody else in this run uses. */
const fresh = () => `book.glow-${Date.now().toString(36)}-${++n}.example`;
const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const dns = (type: string, name: string, value: string) => call(h, "POST", "/dev/dns", { body: { type, name, value } });
const slugOf = async (tenantId: string) => (await q("SELECT slug FROM tenants WHERE id = $1", [tenantId]))[0].slug as string;
const ask = (domain: string) => call(h, "GET", `/internal/tls-allowed?domain=${encodeURIComponent(domain)}`, { origin: null, ip: freshIp() });
const txtOf = (body: { records: { type: string; name: string; value: string }[] }) => body.records.find((r) => r.type === "TXT")!;

describe("a salon's own domain", () => {
  it("claim → TXT record → verified: the booking page answers there and Caddy may get a certificate; audited", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const domain = fresh();

    const none = await call(h, "GET", "/domain", { token: o.token });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({
      subdomain: `https://${await slugOf(tenantId)}.yourcrm.test`,
      domain: null,
      verified: false,
      verifiedAt: null,
      url: null,
      records: [],
    });

    const r = await call(h, "PUT", "/domain", { token: o.token, body: { domain: ` HTTPS://${domain.toUpperCase()}/ ` } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ domain, verified: false, url: null });
    expect(r.body.records).toEqual([
      { type: "CNAME", name: domain, value: "domains.yourcrm.test" },
      { type: "TXT", name: `_salon-verify.${domain}`, value: expect.stringMatching(/^salon-verify=[A-Za-z0-9_-]{32}$/) },
    ]);
    // Not yet: no booking page, no certificate.
    expect((await call(h, "GET", `/public/${domain}`, { origin: null })).status).toBe(404);
    expect((await ask(domain)).status).toBe(404);

    // Nothing in DNS yet, then the wrong value, then the right one.
    const missing = await call(h, "POST", "/domain/verify", { token: o.token });
    expect(missing.status).toBe(409);
    expect(missing.body.error).toMatchObject({ code: "DOMAIN_NOT_VERIFIED", message: expect.stringContaining("couldn't find the TXT record"), details: { reason: "missing" } });
    await dns("TXT", `_salon-verify.${domain}`, "salon-verify=somebody-elses-token");
    const wrong = await call(h, "POST", "/domain/verify", { token: o.token });
    expect(wrong.status).toBe(409);
    expect(wrong.body.error).toMatchObject({ message: expect.stringContaining("different value"), details: { reason: "mismatch" } });
    await dns("TXT", `_salon-verify.${domain}`, txtOf(r.body).value);
    const ok = await call(h, "POST", "/domain/verify", { token: o.token });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ domain, verified: true, url: `https://${domain}`, routing: "pending", verifiedAt: expect.any(String) });

    // The CNAME arrives later: verifying again says so and changes nothing else.
    await dns("CNAME", domain, "domains.yourcrm.test");
    const again = await call(h, "POST", "/domain/verify", { token: o.token });
    expect(again.body).toMatchObject({ verified: true, routing: "ok", verifiedAt: ok.body.verifiedAt });

    const page = await call(h, "GET", `/public/${domain}`, { origin: null });
    expect(page.status).toBe(200);
    expect(page.body.salon.slug).toBe(await slugOf(tenantId));
    expect((await ask(domain)).status).toBe(200);
    expect((await ask(domain.toUpperCase() + ".")).status).toBe(200);

    const audit = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'domain.%' ORDER BY created_at", [tenantId]);
    expect(audit).toEqual([
      { action: "domain.claim", diff: { customDomain: { from: null, to: domain } } },
      { action: "domain.verify", diff: { customDomain: domain } },
    ]);
  });

  it("claiming the same domain again changes nothing; a new one starts unverified and the old one stops; remove ends it", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const first = fresh();
    const r = await call(h, "PUT", "/domain", { token: o.token, body: { domain: first } });
    await dns("TXT", `_salon-verify.${first}`, txtOf(r.body).value);
    expect((await call(h, "POST", "/domain/verify", { token: o.token })).body.verified).toBe(true);
    const same = await call(h, "PUT", "/domain", { token: o.token, body: { domain: first } });
    expect(same.body.verified).toBe(true);

    const second = fresh();
    const moved = await call(h, "PUT", "/domain", { token: o.token, body: { domain: second } });
    expect(moved.body).toMatchObject({ domain: second, verified: false });
    expect(txtOf(moved.body).value).not.toBe(txtOf(r.body).value); // the token belongs to the domain too
    expect((await call(h, "GET", `/public/${first}`, { origin: null })).status).toBe(404);
    expect((await ask(first)).status).toBe(404);

    expect((await call(h, "DELETE", "/domain", { token: o.token })).status).toBe(204);
    expect((await call(h, "DELETE", "/domain", { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", "/domain", { token: o.token })).body).toMatchObject({ domain: null, records: [] });
    const actions = (await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'domain.%' ORDER BY created_at", [tenantId])).map((x) => x.action);
    expect(actions).toEqual(["domain.claim", "domain.verify", "domain.claim", "domain.remove"]);
  });

  it("validation: not a domain, a local name or one of our own hosts is a field error", async () => {
    const o = await register(h);
    for (const domain of ["not a domain", "localhost", "192.168.1.20", "salon", ""]) {
      const r = await call(h, "PUT", "/domain", { token: o.token, body: { domain } });
      expect(r.status).toBe(400);
      expect(r.body.error.fields.domain).toEqual(["Enter a domain like book.yoursalon.com"]);
    }
    for (const domain of ["yourcrm.test", "glow.yourcrm.test", "app.yourcrm.test"]) {
      const r = await call(h, "PUT", "/domain", { token: o.token, body: { domain } });
      expect(r.status).toBe(400);
      expect(r.body.error.fields.domain).toEqual(["That address belongs to this service: use your own domain"]);
    }
    expect((await call(h, "PUT", "/domain", { token: o.token, body: {} })).status).toBe(400);
    expect((await call(h, "POST", "/domain/verify", { token: o.token })).body.error.code).toBe("NO_DOMAIN");
  });

  it("another salon: its verified domain is 409; its unverified claim is let go; its TXT record never verifies ours", async () => {
    const a = await register(h);
    const b = await register(h);
    const domain = fresh();
    const ra = await call(h, "PUT", "/domain", { token: a.token, body: { domain } });
    // B claims it while A hasn't proved anything: A's claim goes.
    const rb = await call(h, "PUT", "/domain", { token: b.token, body: { domain } });
    expect(rb.status).toBe(200);
    expect((await call(h, "GET", "/domain", { token: a.token })).body.domain).toBeNull();
    // A's record (if A had added it) doesn't prove B's claim.
    await dns("TXT", `_salon-verify.${domain}`, txtOf(ra.body).value);
    expect((await call(h, "POST", "/domain/verify", { token: b.token })).status).toBe(409);
    // A takes it back and proves it: now it's A's for good.
    await call(h, "PUT", "/domain", { token: a.token, body: { domain } });
    expect((await call(h, "POST", "/domain/verify", { token: a.token })).body.verified).toBe(true);
    const taken = await call(h, "PUT", "/domain", { token: b.token, body: { domain } });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toMatchObject({ code: "DOMAIN_TAKEN", fields: { domain: ["Another salon already uses this domain"] } });
    expect((await call(h, "GET", "/domain", { token: a.token })).body).toMatchObject({ domain, verified: true });
    expect((await call(h, "GET", "/domain", { token: b.token })).body.domain).toBeNull();
  });

  it("two salons claiming the same domain at once: one ends up holding it, never both, never a 500", async () => {
    const a = await register(h);
    const b = await register(h);
    const domain = fresh();
    const rs = await Promise.all([a, b].map((o) => call(h, "PUT", "/domain", { token: o.token, body: { domain } })));
    for (const r of rs) expect([200, 409]).toContain(r.status);
    const holders = await q("SELECT id FROM tenants WHERE custom_domain = $1", [domain]);
    expect(holders).toHaveLength(1);
  });

  it("only the owner claims, verifies and removes; managers see it; others 403; no token 401", async () => {
    const o = await register(h);
    const manager = await joinAs(h, o.token, "manager");
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "GET", "/domain", { token: manager.token })).status).toBe(200);
    expect((await call(h, "PUT", "/domain", { token: manager.token, body: { domain: fresh() } })).status).toBe(403);
    expect((await call(h, "POST", "/domain/verify", { token: manager.token })).status).toBe(403);
    expect((await call(h, "DELETE", "/domain", { token: manager.token })).status).toBe(403);
    expect((await call(h, "GET", "/domain", { token: desk.token })).status).toBe(403);
    expect((await call(h, "GET", "/domain", {})).status).toBe(401);
    expect((await call(h, "PUT", "/domain", { body: { domain: fresh() } })).status).toBe(401);
  });

  it("verifying is limited to 20 tries in 10 minutes", async () => {
    const o = await register(h);
    await call(h, "PUT", "/domain", { token: o.token, body: { domain: fresh() } });
    for (let i = 0; i < 20; i++) expect((await call(h, "POST", "/domain/verify", { token: o.token })).status).toBe(409);
    const r = await call(h, "POST", "/domain/verify", { token: o.token });
    expect(r.status).toBe(429);
  });
});

describe("Caddy's certificate check (GET /internal/tls-allowed)", () => {
  it("yes for a real salon's subdomain; no for reserved names, unknown salons, deeper names, our own hosts and strangers", async () => {
    const o = await register(h);
    const slug = await slugOf(o.body.tenant.id as string);
    expect((await ask(`${slug}.yourcrm.test`)).status).toBe(200);
    expect((await ask(`${slug.toUpperCase()}.YOURCRM.TEST`)).status).toBe(200);
    for (const d of ["app.yourcrm.test", "www.yourcrm.test", "no-such-salon-xyz.yourcrm.test", `a.${slug}.yourcrm.test`, "yourcrm.test", "example.com", "localhost", "not a domain"]) {
      const r = await ask(d);
      expect(r.status).toBe(404);
      expect(r.body.ok).toBeUndefined();
    }
    expect((await call(h, "GET", "/internal/tls-allowed", { origin: null })).status).toBe(400);
  });
});

describe("reserved booking names", () => {
  it("a new salon can't take one of our host names as its booking link; a name that would become one gets another", async () => {
    const r = await register(h, { slug: "app" });
    expect(r.status).toBe(409);
    expect(r.body.error.fields.slug).toEqual(["That booking link is taken"]);
    const www = await register(h, { businessName: "WWW" });
    expect(www.status).toBe(201);
    expect(await slugOf(www.body.tenant.id as string)).not.toBe("www");
  });
});

describe("DNS_MODE", () => {
  const base = {
    DATABASE_URL: "postgresql://x/y",
    REDIS_URL: "redis://x",
    JWT_ACCESS_SECRET: "test-access-secret-0123456789abcdef0123456789",
    REFRESH_TOKEN_PEPPER: "test-refresh-pepper-0123456789abcdef012345678",
    ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  };
  it("is fake outside production and live in production; fake is refused in production", () => {
    expect(readEnv({ ...base, NODE_ENV: "development" }).DNS_MODE).toBe("fake");
    expect(readEnv({ ...base, NODE_ENV: "production", CAPTCHA_PROVIDER: "none" }).DNS_MODE).toBe("live");
    expect(() => readEnv({ ...base, NODE_ENV: "production", CAPTCHA_PROVIDER: "none", DNS_MODE: "fake" })).toThrow(/development and tests only/);
  });
});

describe("the subdomain in development", () => {
  it("isn't offered while the booking site runs on localhost (it only reads salons from real host names)", async () => {
    const dev = await openHarness();
    try {
      const o = await register(dev);
      expect((await call(dev, "GET", "/domain", { token: o.token })).body.subdomain).toBeNull();
    } finally {
      await dev.close();
    }
  });
});
