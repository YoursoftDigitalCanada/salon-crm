// Phase 17 security pass (Dev A; SECURITY.md): the checks that prove each item of the checklist that isn't proved by
// an older test. Rate limits (the global per-route guard, IPv6 per /64), security headers (API helmet, the production
// CSP in infra/Caddyfile.prod kept in step with the apps), the Origin check on every route that sets the session
// cookie, and the fixes the OWASP walk-through made (calendar text, the retention report's stylist filter).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { icsText } from "@salon/domain";
import { rateLimitId, rateLimitIp } from "../src/common/ip";
import { ROUTE_LIMITS } from "../src/common/rate-limit.guard";
import { salonIn } from "./booking-fixtures";
import { metricsRegistry } from "@salon/server-kit";
import type { Redis } from "ioredis";
import { REDIS } from "../src/infra/infra.module";
import { nestRoutes } from "./routes";
import { call, freshIp, type Harness, openHarness, PASSWORD, register } from "./support";

const ROOT = resolve(__dirname, "../../..");
let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

describe("rate limits", () => {
  it("count an IPv6 client per /64 network, IPv4-mapped as IPv4, everything else as it is", () => {
    expect(rateLimitIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIp("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIp("2001:0db8:0001:0002:ffff::9")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIp("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateLimitIp("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitIp("::ffff:203.0.113.9")).toBe("203.0.113.9");
    // The same IPv4-mapped address in hex (review finding 15) and fully written out.
    expect(rateLimitIp("::ffff:cb00:7109")).toBe("203.0.113.9");
    expect(rateLimitIp("::FFFF:CB00:7109")).toBe("203.0.113.9");
    expect(rateLimitIp("0:0:0:0:0:ffff:cb00:7109")).toBe("203.0.113.9");
    expect(rateLimitIp("64:ff9b::1.2.3.4")).toBe("64:ff9b:0:0::/64");
    expect(rateLimitIp("203.0.113.9")).toBe("203.0.113.9");
    expect(rateLimitIp("+919812345678")).toBe("+919812345678");
    expect(rateLimitId("a@b.test|2001:db8:1:2::77")).toBe("a@b.test|2001:db8:1:2::/64");
    expect(rateLimitId("2b1c5d1e-0000-4000-8000-000000000001:+15145550100")).toBe("2b1c5d1e-0000-4000-8000-000000000001:+15145550100");
  });

  it("rotating addresses inside one /64 doesn't get around a limit (sign-up: 10 an hour per address)", async () => {
    const net = `2001:db8:${(Date.now() % 0xffff).toString(16)}:${(process.pid % 0xffff).toString(16)}`;
    const statuses: number[] = [];
    for (let i = 1; i <= 11; i++) {
      const r = await call(h, "POST", "/auth/register", { body: { name: "Net Rotator", email: `rot${i}.${Date.now()}@example.test`, password: "correct horse battery", businessName: "Rot" }, ip: `${net}::${i.toString(16)}` });
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("every route family in the guard's table matches real routes (no typo leaves a family unlimited)", () => {
    const routes = nestRoutes(h.app);
    for (const l of ROUTE_LIMITS) expect([l.name, routes.some((r) => l.methods.includes(r.method) && l.path.test(r.path))]).toEqual([l.name, true]);
  });

  const webhookKey = (ip: string, route: string, ...params: string[]) => `bf:rl-webhook:${rateLimitId([ip, route, ...params].join("|")).toLowerCase()}`;

  it("webhooks: over the flood cap (6000 a minute per address, route and salon) is 429 with Retry-After, before any signature work", async () => {
    const ip = freshIp();
    await h.redis.set(webhookKey(ip, "/api/v1/hooks/whatsapp"), "6000", "EX", 60);
    const r = await call(h, "POST", "/hooks/whatsapp", { body: {}, ip, origin: null });
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe("RATE_LIMITED");
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    // Another address is unaffected (refused for its missing signature instead), and so is another route from it.
    expect((await call(h, "POST", "/hooks/whatsapp", { body: {}, ip: freshIp(), origin: null })).status).not.toBe(429);
    expect((await call(h, "POST", "/hooks/meta-leads", { body: {}, ip, origin: null })).status).not.toBe(429);
  });

  it("webhooks with a salon in the path: each salon (and provider) has its own bucket (review finding 8)", async () => {
    const ip = freshIp();
    const [a, b] = ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"];
    await h.redis.set(webhookKey(ip, "/api/v1/hooks/telegram/:tenantId", a), "6000", "EX", 60);
    expect((await call(h, "POST", `/hooks/telegram/${a}`, { body: {}, ip, origin: null })).status).toBe(429);
    expect((await call(h, "POST", `/hooks/telegram/${b}`, { body: {}, ip, origin: null })).status).not.toBe(429);
    await h.redis.set(webhookKey(ip, "/api/v1/webhooks/:provider/:tenantId", "stripe", a), "6000", "EX", 60);
    expect((await call(h, "POST", `/webhooks/stripe/${a}`, { body: {}, ip, origin: null })).status).toBe(429);
    expect((await call(h, "POST", `/webhooks/razorpay/${a}`, { body: {}, ip, origin: null })).status).not.toBe(429);
  });

  it("HEAD counts as the GET it mirrors (review finding 4)", async () => {
    const s = await salonIn(h);
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const ip = freshIp();
    const head = () => h.app.inject({ method: "HEAD", url: `/api/v1/public/${slug}`, remoteAddress: ip });
    expect((await head()).statusCode).toBe(200);
    expect(await h.redis.get(`bf:rl-public-read:${rateLimitId(ip).toLowerCase()}`)).toBe("1");
    await h.redis.set(`bf:rl-public-read:${rateLimitId(ip).toLowerCase()}`, "600", "EX", 60);
    expect((await head()).statusCode).toBe(429);
  });

  it("the test call is 10 an hour per salon, a whole-salon export 3 a day, published reviews count with the page (review finding 9)", async () => {
    const s = await salonIn(h);
    await h.redis.set(`bf:rl-test-call:${s.tenantId}`, "10", "EX", 3600);
    expect((await call(h, "POST", "/agents/00000000-0000-4000-8000-000000000001/test-call", { token: s.token, body: {} })).status).toBe(429);
    await h.redis.set(`bf:rl-tenant-export:${s.tenantId}`, "3", "EX", 86_400);
    // Counted after the owner's proof (a wrong one is refused as such and doesn't use the day up).
    expect((await call(h, "POST", "/tenant/export", { token: s.token, body: { password: "wrong password here" } })).status).toBe(400);
    expect(await h.redis.get(`bf:rl-tenant-export:${s.tenantId}`)).toBe("3");
    expect((await call(h, "POST", "/tenant/export", { token: s.token, body: { password: PASSWORD } })).status).toBe(429);
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const ip = freshIp();
    expect((await call(h, "GET", `/public/${slug}/reviews`, { ip, origin: null })).status).toBe(200);
    await h.redis.set(`bf:rl-public-read:${rateLimitId(ip).toLowerCase()}`, "600", "EX", 60);
    expect((await call(h, "GET", `/public/${slug}/reviews`, { ip, origin: null })).status).toBe(429);
  });

  it("a counter always expires: one that lost its TTL gets it back on the next hit (atomic count; review finding 7)", async () => {
    const ip = freshIp();
    const key = `bf:rl-public-read:${rateLimitId(ip).toLowerCase()}`;
    await h.redis.set(key, "5");
    expect(await h.redis.ttl(key)).toBe(-1);
    const s = await salonIn(h);
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    await call(h, "GET", `/public/${slug}`, { ip, origin: null });
    expect(await h.redis.get(key)).toBe("6");
    const ttl = await h.redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    // A later hit doesn't stretch the window.
    await h.redis.expire(key, 30);
    await call(h, "GET", `/public/${slug}`, { ip, origin: null });
    expect(await h.redis.ttl(key)).toBeLessThanOrEqual(30);
  });

  it("Redis down: the booking page, reports and review pages are let through (warned, counted); sign-in, codes, booking, sign-up and webhooks fail", async () => {
    const s = await salonIn(h);
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const appRedis = h.app.get<Redis>(REDIS);
    // Every rate-limit counter goes through one Lua call (EVAL script 1 key …): fail those for bf:* keys.
    const realEval = appRedis.eval.bind(appRedis) as (...args: unknown[]) => Promise<unknown>;
    const counted = async () => ((await metricsRegistry.getSingleMetric("rate_limit_fail_open_total")?.get())?.values ?? []).reduce((n, v) => n + v.value, 0);
    const before = await counted();
    const spy = jest.spyOn(appRedis, "eval").mockImplementation(((...args: unknown[]) => (String(args[2]).startsWith("bf:") ? Promise.reject(new Error("Connection is closed.")) : realEval(...args))) as typeof appRedis.eval);
    try {
      expect((await call(h, "GET", `/public/${slug}`, { ip: freshIp(), origin: null })).status).toBe(200);
      expect((await call(h, "GET", `/public/${slug}/reviews`, { ip: freshIp(), origin: null })).status).toBe(200);
      expect((await call(h, "GET", "/reports/revenue", { token: s.token })).status).toBe(200);
      expect(await counted()).toBeGreaterThanOrEqual(before + 3);
      const closed = [
        await call(h, "POST", "/auth/login", { ip: freshIp(), body: { email: "nobody@example.test", password: "correct horse battery" } }),
        await call(h, "POST", "/auth/register", { ip: freshIp(), body: { name: "X", email: `rd.${Date.now()}@example.test`, password: "correct horse battery", businessName: "X" } }),
        await call(h, "POST", `/public/${slug}/otp`, { ip: freshIp(), origin: null, body: { phone: "9876543210" } }),
        await call(h, "POST", `/public/${slug}/bookings`, { ip: freshIp(), origin: null, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: "2030-01-15T10:00:00+05:30", firstName: "A", phone: "9876543210" } }),
        await call(h, "POST", "/hooks/whatsapp", { ip: freshIp(), origin: null, body: {} }),
      ];
      expect(closed.map((r) => r.status >= 500)).toEqual([true, true, true, true, true]);
    } finally {
      spy.mockRestore();
    }
  });

  it("public booking page reads: per address", async () => {
    const s = await salonIn(h);
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const ip = freshIp();
    expect((await call(h, "GET", `/public/${slug}`, { ip, origin: null })).status).toBe(200);
    await h.redis.set(`bf:rl-public-read:${rateLimitId(ip).toLowerCase()}`, "600", "EX", 60);
    expect((await call(h, "GET", `/public/${slug}`, { ip, origin: null })).status).toBe(429);
    expect((await call(h, "GET", `/public/${slug}/availability?serviceIds=${s.svc.cut}&date=2030-01-15`, { ip, origin: null })).status).toBe(429);
  });

  it("reports per salon, report files more tightly; client export 10 an hour; imports", async () => {
    const s = await salonIn(h);
    const t = s.tenantId;
    expect((await call(h, "GET", "/reports/revenue", { token: s.token })).status).toBe(200);
    await h.redis.set(`bf:rl-report-file:${t}`, "60", "EX", 600);
    expect((await call(h, "GET", "/reports/revenue?format=csv", { token: s.token })).status).toBe(429);
    expect((await call(h, "GET", "/reports/revenue", { token: s.token })).status).toBe(200);
    await h.redis.set(`bf:rl-reports:${t}`, "600", "EX", 60);
    expect((await call(h, "GET", "/reports/revenue", { token: s.token })).status).toBe(429);
    await h.redis.set(`bf:rl-client-export:${t}`, "10", "EX", 3600);
    expect((await call(h, "POST", "/clients/export", { token: s.token, body: {} })).status).toBe(429);
    await h.redis.set(`bf:rl-import:${t}`, "30", "EX", 600);
    expect((await call(h, "POST", "/clients/import/preview", { token: s.token })).status).toBe(429);
    // Another salon is unaffected.
    const other = await salonIn(h);
    expect((await call(h, "GET", "/reports/revenue", { token: other.token })).status).toBe(200);
  });
});

describe("the session cookie is only set for our own pages (login CSRF)", () => {
  it("sign-in, sign-up, the 2FA step and accepting an invitation refuse a foreign Origin; no Origin (not a browser) is fine", async () => {
    const evil = "https://evil.example";
    const reg = await call(h, "POST", "/auth/register", { origin: evil, ip: freshIp(), body: { name: "X", email: `csrf.${Date.now()}@example.test`, password: "correct horse battery", businessName: "X" } });
    expect([reg.status, reg.body.error.code, reg.cookies.rt]).toEqual([403, "BAD_ORIGIN", undefined]);
    const owner = await register(h);
    const login = await call(h, "POST", "/auth/login", { origin: evil, ip: freshIp(), body: { email: owner.email, password: "correct horse battery" } });
    expect([login.status, login.body.error.code, login.cookies.rt]).toEqual([403, "BAD_ORIGIN", undefined]);
    expect((await call(h, "POST", "/auth/2fa/verify", { origin: evil, ip: freshIp(), body: { mfaToken: "x".repeat(40), code: "123456" } })).body.error.code).toBe("BAD_ORIGIN");
    // A correctly shaped accept (a token of the right form, a name and a password), so only the Origin can refuse it.
    const accept = await call(h, "POST", `/invitations/${"x".repeat(43)}/accept`, { origin: evil, ip: freshIp(), body: { name: "Eve Example", password: "correct horse battery" } });
    expect([accept.status, accept.body.error?.code, accept.cookies.rt]).toEqual([403, "BAD_ORIGIN", undefined]);
    // The same request from our own page gets past the Origin check (to the unknown invitation).
    expect((await call(h, "POST", `/invitations/${"x".repeat(43)}/accept`, { ip: freshIp(), body: { name: "Eve Example", password: "correct horse battery" } })).body.error?.code).not.toBe("BAD_ORIGIN");
    expect((await call(h, "POST", "/auth/login", { origin: null, ip: freshIp(), body: { email: owner.email, password: "correct horse battery" } })).status).toBe(200);
  });
});

describe("security headers", () => {
  it("the API answers with helmet's headers (nosniff, frame and CSP defaults) and no X-Powered-By", async () => {
    const r = await h.app.inject({ method: "GET", url: "/api/v1/health" });
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(String(r.headers["content-security-policy"])).toContain("default-src 'self'");
    expect(String(r.headers["content-security-policy"])).toContain("frame-ancestors 'self'");
    expect(String(r.headers["strict-transport-security"])).toContain("max-age=");
    expect(r.headers["x-powered-by"]).toBeUndefined();
  });

  const caddy = readFileSync(resolve(ROOT, "infra/Caddyfile.prod"), "utf8");
  const block = (snippet: string) => new RegExp(`\\(${snippet}\\) \\{[\\s\\S]*?\\n\\}`).exec(caddy)?.[0] ?? "";
  const policies = (snippet: string) => [...block(snippet).matchAll(/Content-Security-Policy "([^"]+)"/g)].map((m) => m[1]!);
  const policy = (snippet: string) => policies(snippet)[0] ?? "";

  it("the dashboard's CSP allows its one inline script by hash, kept in step with apps/web/index.html", () => {
    const html = readFileSync(resolve(ROOT, "apps/web/index.html"), "utf8");
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash("sha256").update(m[1]!).digest("base64")}'`);
    expect(inline).toHaveLength(1);
    const web = policy("csp_web");
    for (const h of inline) expect(web).toContain(h);
    expect(web).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(web).toContain("frame-ancestors 'none'");
    expect(web).toContain("object-src 'none'");
  });

  it("the dashboard may open the API's realtime websocket", () => {
    expect(policy("csp_web")).toMatch(/connect-src[^;]* wss:\/\/api\.\{\$DOMAIN\}[ ;]/);
  });

  it("every CSP allows the bot check (Turnstile and hCaptcha), no Stripe.js, and nothing inline for scripts", () => {
    const all = [...policies("csp_web"), ...policies("csp_booking")];
    expect(all).toHaveLength(3);
    for (const p of all) {
      expect(p).toMatch(/script-src[^;]*https:\/\/challenges\.cloudflare\.com/);
      expect(p).toMatch(/script-src[^;]*https:\/\/hcaptcha\.com[^;]*https:\/\/\*\.hcaptcha\.com/);
      expect(p).toMatch(/frame-src[^;]*https:\/\/challenges\.cloudflare\.com/);
      expect(p).toMatch(/frame-src[^;]*https:\/\/\*\.hcaptcha\.com/);
      expect(p).not.toContain("stripe.com");
      expect(p).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(p).toMatch(/connect-src[^;]*https:\/\/api\.\{\$DOMAIN\}/);
    }
    // The widgets load their scripts from exactly these hosts.
    const booking = readFileSync(resolve(ROOT, "apps/booking/src/lib/captcha.tsx"), "utf8");
    expect(booking).toContain("https://challenges.cloudflare.com/turnstile/v0/api.js");
    expect(booking).toContain("https://js.hcaptcha.com/1/api.js");
  });

  it("the booking site may be framed by salons' own websites (the embed widget); a client's manage and review pages, and the dashboard, may not", () => {
    const booking = block("csp_booking");
    // Two policies on disjoint paths: everything but /manage*, /review* and /unsubscribe* is framable; those never are.
    expect(booking).toMatch(/@framable not path \/manage\* \/review\* \/unsubscribe\*\n\s*header @framable Content-Security-Policy "[^"]*frame-ancestors \*"/);
    expect(booking).toMatch(/@unframable path \/manage\* \/review\* \/unsubscribe\*\n\s*header @unframable \{\n\s*Content-Security-Policy "[^"]*frame-ancestors 'none'"\n\s*X-Frame-Options DENY/);
    expect(booking.match(/X-Frame-Options/g)).toHaveLength(1);
    // The booking app's own routes for those pages are what the matcher names.
    const routes = readFileSync(resolve(ROOT, "apps/booking/src/App.tsx"), "utf8");
    expect(routes).toContain("path: '/manage/:ref'");
    expect(routes).toContain("path: '/review/:slug/:ref'");
    expect(routes).toContain("path: '/unsubscribe/:token'");
    expect(caddy).toMatch(/app\.\{\$DOMAIN\} \{\s*import common\s*import csp_web/);
    expect(caddy).toMatch(/book\.\{\$DOMAIN\} \{\s*import common\s*import csp_booking/);
    expect(caddy).toMatch(/https:\/\/ \{\s*import common\s*import csp_booking/);
  });
});

describe("OWASP walk-through fixes", () => {
  it("creates put the salon after the body, so a tenantId in a body is never used (review finding 13)", async () => {
    const a = await salonIn(h);
    const b = await salonIn(h);
    const quick = await call(h, "POST", "/inbox/quick-replies", { token: a.token, body: { title: "Hi", body: "Hello", tenantId: b.tenantId } });
    expect([200, 201, 400]).toContain(quick.status);
    expect((await h.owner.query("SELECT 1 FROM quick_replies WHERE tenant_id = $1", [b.tenantId])).rowCount).toBe(0);
    const current = (await call(h, "GET", "/booking-settings", { token: a.token })).body;
    const before = (await h.owner.query("SELECT * FROM booking_settings WHERE tenant_id = $1", [b.tenantId])).rows;
    const settings = await call(h, "PUT", "/booking-settings", { token: a.token, body: { ...current, tenantId: b.tenantId } });
    expect([200, 400]).toContain(settings.status);
    expect((await h.owner.query("SELECT * FROM booking_settings WHERE tenant_id = $1", [b.tenantId])).rows).toEqual(before);
    // The sources: the salon id is written after the spread.
    const setup = readFileSync(resolve(ROOT, "apps/api/src/modules/setup/setup.service.ts"), "utf8");
    const inbox = readFileSync(resolve(ROOT, "apps/api/src/modules/messaging/inbox.service.ts"), "utf8");
    expect(setup).toContain("create: { ...data, tenantId: a.tenantId }");
    expect(inbox).toContain("quickReply.create({ data: { ...d, tenantId: a.tenantId } })");
  });

  it("every value in every *_enc column has encrypt()'s shape (base64 of iv 12 | tag 16 | ciphertext), after the suites that wrote them", async () => {
    const cols = (await h.owner.query<{ t: string; c: string }>("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name LIKE '%\\_enc'")).rows;
    expect(cols.length).toBeGreaterThanOrEqual(7);
    const bad: string[] = [];
    let seen = 0;
    // Left out: the plain "QA17SECRET-…" markers phase17-b-edges.spec.ts writes on purpose (the export must not carry
    // them), when it ran first in the same database.
    for (const { t, c } of cols) {
      const r = await h.owner.query<{ n: number; bad: number }>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE CASE WHEN "${c}" ~ '^[A-Za-z0-9+/]+={0,2}$' AND length("${c}") % 4 = 0 THEN length(decode("${c}", 'base64')) < 29 ELSE true END)::int AS bad FROM "${t}" WHERE "${c}" IS NOT NULL AND "${c}" NOT LIKE 'QA17SECRET-%'`,
      );
      seen += r.rows[0]!.n;
      if (r.rows[0]!.bad) bad.push(`${t}.${c}`);
    }
    expect(seen).toBeGreaterThan(0); // the test admin's 2FA secret at least (openHarness)
    expect(bad).toEqual([]);
  });

  it("calendar text escapes a lone carriage return too (no line injection into .ics files)", () => {
    expect(icsText("a\rb\nc\r\nd;e,f\\g")).toBe("a\\nb\\nc\\nd\\;e\\,f\\\\g");
    expect(icsText("x\r\nATTENDEE:evil")).not.toMatch(/[\r\n]/);
  });

  it("the retention report filtered by a stylist works (its SQL named the table alias as a value before)", async () => {
    const s = await salonIn(h);
    const r = await call(h, "GET", `/reports/retention?staffId=${s.staff[0]}`, { token: s.token });
    expect(r.status).toBe(200);
  });
});
