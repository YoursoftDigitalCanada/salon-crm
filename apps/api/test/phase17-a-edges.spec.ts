// Phase 17 QA (Dev A's security pass): edge cases that try to break the rate limits, the bot check, the Origin check,
// Google sign-in's browser binding, the per-salon caps, the isolation sweep's allow-list and the production Caddyfile.
// Probes that are logged but not failed are printed with a "PROBE" prefix.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Logger } from "@nestjs/common";
import { telegramWebhookSecret } from "@salon/channels";
import type { PrismaClient } from "@salon/db";
import { metricsRegistry } from "@salon/server-kit";
import type { Redis } from "ioredis";
import { CaptchaService, platformDomains } from "../src/common/captcha.service";
import { rateLimitId } from "../src/common/ip";
import { readEnv } from "../src/env";
import { REDIS } from "../src/infra/infra.module";
import { CampaignLinks } from "../src/modules/messaging/campaign-links";
import { at, nextWeekday, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness, ORIGIN, PASSWORD, register, uniqueEmail } from "./support";

const ROOT = resolve(__dirname, "../../..");
const TUESDAY = nextWeekday(2);
const probe = (msg: string, data?: unknown) => console.log(`PROBE ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
let phoneN = 0;
const localPhone = () => `97${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++phoneN % 100).padStart(2, "0")}`;
const rlKey = (name: string, id: string) => `bf:rl-${name}:${rateLimitId(id).toLowerCase()}`;
const slugOf = async (h: Harness, tenantId: string) => (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [tenantId])).rows[0].slug as string;
/** A /64 of our own (documentation range 2001:db8::/32) that no other test uses. */
let netN = 0;
const freshNet = () => `2001:db8:${(++netN * 7919 + (process.pid % 0x7fff)).toString(16)}:${(Date.now() % 0xffff).toString(16)}`;
/** A public IPv4 address of our own (TEST-NET-3), different per call. */
let v4N = 0;
const freshV4 = () => `203.0.${113 + ((++v4N >> 8) % 3)}.${(v4N % 250) + 1}`;

// ---------------------------------------------------------------------------------------------------------------------
describe("rate limits (main harness, no bot check)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  const testCall = (token: string) => call(h, "POST", `/agents/${randomUUID()}/test-call`, { token, body: {} });
  const tenantExport = (token: string) => call(h, "POST", "/tenant/export", { token, body: { password: PASSWORD } });

  it("test call: the 10th in the hour passes, the 11th is 429 with Retry-After; salon B is unaffected", async () => {
    const a = await salonIn(h);
    const b = await salonIn(h);
    await h.redis.set(`bf:rl-test-call:${a.tenantId}`, "9", "EX", 3600);
    const tenth = await testCall(a.token);
    expect(tenth.status).not.toBe(429);
    expect(await h.redis.get(`bf:rl-test-call:${a.tenantId}`)).toBe("10");
    const eleventh = await testCall(a.token);
    expect([eleventh.status, eleventh.body.error.code]).toEqual([429, "RATE_LIMITED"]);
    const ra = Number(eleventh.headers["retry-after"]);
    expect(ra).toBeGreaterThan(3500);
    expect(ra).toBeLessThanOrEqual(3600);
    // Refused calls are not counted on top (a client that keeps retrying doesn't push its window out).
    expect(await h.redis.get(`bf:rl-test-call:${a.tenantId}`)).toBe("10");
    expect((await testCall(b.token)).status).not.toBe(429);
  });

  it("tenant export: the 3rd in a day passes, the 4th is 429 (Retry-After about a day); salon B is unaffected", async () => {
    const a = await salonIn(h);
    const b = await salonIn(h);
    await h.redis.set(`bf:rl-tenant-export:${a.tenantId}`, "2", "EX", 86_400);
    const third = await tenantExport(a.token);
    expect(third.status).not.toBe(429);
    const fourth = await tenantExport(a.token);
    expect(fourth.status).toBe(429);
    expect(Number(fourth.headers["retry-after"])).toBeGreaterThan(86_000);
    expect((await tenantExport(b.token)).status).not.toBe(429);
  });

  it("the window resets: a full counter that expires lets the next call through", async () => {
    const a = await salonIn(h);
    await h.redis.set(`bf:rl-test-call:${a.tenantId}`, "10", "EX", 1);
    expect((await testCall(a.token)).status).toBe(429);
    await new Promise((r) => setTimeout(r, 1300));
    expect((await testCall(a.token)).status).not.toBe(429);
    const ttl = await h.redis.ttl(`bf:rl-test-call:${a.tenantId}`);
    expect(ttl).toBeGreaterThan(3500);
  });

  it("concurrent calls can't get past a cap: 25 test calls at once from one salon, at most 10 get through", async () => {
    const a = await salonIn(h);
    const all = await Promise.all(Array.from({ length: 25 }, () => testCall(a.token)));
    const through = all.filter((r) => r.status !== 429).length;
    probe("concurrent test-call: let through / counter", { through, counter: await h.redis.get(`bf:rl-test-call:${a.tenantId}`) });
    expect(through).toBeLessThanOrEqual(10);
  });

  it("concurrent tenant exports: 8 at once, at most 3 get through", async () => {
    const a = await salonIn(h);
    const all = await Promise.all(Array.from({ length: 8 }, () => tenantExport(a.token)));
    const through = all.filter((r) => r.status !== 429).length;
    probe("concurrent tenant-export: let through", { through, statuses: all.map((r) => r.status) });
    expect(through).toBeLessThanOrEqual(3);
  });

  it("concurrent wrong passwords: 20 at once for one account from one address, at most 5 are checked (login limit)", async () => {
    const o = await register(h);
    const ip = freshV4();
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => call(h, "POST", "/auth/login", { ip, body: { email: o.email, password: `wrong password ${i}` } })));
    const checked = all.filter((r) => r.status !== 429).length;
    probe("concurrent wrong logins: checked (not 429)", { checked, statuses: [...new Set(all.map((r) => r.status))] });
    expect(checked).toBeLessThanOrEqual(5);
  });

  it("no key is ever left without a TTL after concurrent hits (public page, 30 at once)", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(h, s.tenantId);
    const ip = freshV4();
    await Promise.all(Array.from({ length: 30 }, () => call(h, "GET", `/public/${slug}`, { ip, origin: null })));
    const key = rlKey("public-read", ip);
    expect(await h.redis.get(key)).toBe("30");
    const ttl = await h.redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    // And no bf:* key anywhere in this database lacks a TTL.
    const keys = await h.redis.keys("bf:*");
    const noTtl: string[] = [];
    for (const k of keys) if ((await h.redis.ttl(k)) === -1) noTtl.push(k);
    expect(noTtl).toEqual([]);
  });

  it("IPv6: neighbours in one /64 share the public-page counter; another /64 doesn't", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(h, s.tenantId);
    const net = freshNet();
    await h.redis.set(rlKey("public-read", `${net}::1`), "600", "EX", 60);
    for (const ip of [`${net}::1`, `${net}:ffff:ffff:ffff:ffff`, `${net}:1:2:3:4`, `${net.toUpperCase()}::abcd`])
      expect([ip, (await call(h, "GET", `/public/${slug}`, { ip, origin: null })).status]).toEqual([ip, 429]);
    // The neighbouring /64 (last group of the prefix + 1) is a different network.
    const parts = net.split(":");
    const other = [...parts.slice(0, 3), (parseInt(parts[3]!, 16) ^ 1).toString(16)].join(":");
    expect((await call(h, "GET", `/public/${slug}`, { ip: `${other}::1`, origin: null })).status).toBe(200);
  });

  it("an IPv4-mapped address, dotted, hex or written out, counts on the IPv4 address's counter", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(h, s.tenantId);
    const v4 = freshV4();
    const [a, b, c, d] = v4.split(".").map(Number) as [number, number, number, number];
    const hex = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    expect((await call(h, "GET", `/public/${slug}`, { ip: v4, origin: null })).status).toBe(200);
    for (const ip of [`::ffff:${v4}`, `::ffff:${hex}`, `0:0:0:0:0:ffff:${hex}`, `::FFFF:${hex.toUpperCase()}`]) await call(h, "GET", `/public/${slug}`, { ip, origin: null });
    expect(await h.redis.get(rlKey("public-read", v4))).toBe("5");
  });

  it("X-Forwarded-For from a client that is not a proxy doesn't choose the counter (trustProxy)", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(h, s.tenantId);
    const real = freshV4();
    const spoof = freshV4();
    const r = await h.app.inject({ method: "GET", url: `/api/v1/public/${slug}`, remoteAddress: real, headers: { "x-forwarded-for": spoof } });
    expect(r.statusCode).toBe(200);
    const counted = { real: await h.redis.get(rlKey("public-read", real)), spoof: await h.redis.get(rlKey("public-read", spoof)) };
    // A list: which one wins? (Behind Caddy, which overwrites the header, there's one value; directly, the client's.)
    const s1 = freshV4();
    const s2 = freshV4();
    await h.app.inject({ method: "GET", url: `/api/v1/public/${slug}`, remoteAddress: freshV4(), headers: { "x-forwarded-for": `${s1}, ${s2}` } });
    probe("X-Forwarded-For from a non-proxy address", { counted, listLeftmost: await h.redis.get(rlKey("public-read", s1)), listRightmost: await h.redis.get(rlKey("public-read", s2)) });
    expect(counted).toEqual({ real: "1", spoof: null });
  });

  it("HEAD and GET share one counter, alternating", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(h, s.tenantId);
    const ip = freshV4();
    for (let i = 0; i < 3; i++) {
      await h.app.inject({ method: "HEAD", url: `/api/v1/public/${slug}/reviews`, remoteAddress: ip });
      await call(h, "GET", `/public/${slug}/availability?serviceIds=${s.svc.cut}&date=${TUESDAY}`, { ip, origin: null });
    }
    expect(await h.redis.get(rlKey("public-read", ip))).toBe("6");
    await h.redis.set(rlKey("public-read", ip), "600", "KEEPTTL");
    expect((await h.app.inject({ method: "HEAD", url: `/api/v1/public/${slug}`, remoteAddress: ip })).statusCode).toBe(429);
  });

  it("a report asked for as a file twice (?format=csv&format=csv) is refused, not let past the file limit", async () => {
    const s = await salonIn(h);
    await h.redis.set(`bf:rl-report-file:${s.tenantId}`, "60", "EX", 600);
    const r = await call(h, "GET", "/reports/revenue?format=csv&format=csv", { token: s.token });
    probe("report ?format=csv&format=csv with the file limit full", { status: r.status, type: r.headers["content-type"] });
    expect([400, 429]).toContain(r.status);
  });

  it("webhooks: one address rotating the salon id in the path still has an overall ceiling (flood cap per address)", async () => {
    const ip = freshV4();
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await call(h, "POST", `/hooks/telegram/${randomUUID()}`, { ip, origin: null, body: {} })).status);
    const keys = await h.redis.keys(`bf:rl-webhook:${ip}|*`);
    const counts = await Promise.all(keys.map((k) => h.redis.get(k)));
    probe("webhook counters for one address after 3 calls with 3 salon ids", { statuses, keys: keys.length, counts });
    // Some counter for this address must have seen all three calls; with ip|route|params each is a fresh bucket of 6000.
    expect(Math.max(...counts.map(Number))).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("Redis really down (client disconnected), per scope", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it("fail-open scopes answer and count rate_limit_fail_open_total{scope}; fail-closed ones never answer 2xx", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(h, s.tenantId);
    const byScope = async () => {
      const v = (await metricsRegistry.getSingleMetric("rate_limit_fail_open_total")?.get())?.values ?? [];
      return Object.fromEntries(v.map((x) => [String(x.labels.scope), x.value]));
    };
    const before = await byScope();
    const appRedis = h.app.get<Redis>(REDIS);
    appRedis.disconnect(false);
    let open: Record<string, number>;
    let closed: Record<string, number>;
    try {
      open = {
        page: (await call(h, "GET", `/public/${slug}`, { ip: freshIp(), origin: null })).status,
        reviews: (await call(h, "GET", `/public/${slug}/reviews`, { ip: freshIp(), origin: null })).status,
        availability: (await call(h, "GET", `/public/${slug}/availability?serviceIds=${s.svc.cut}&date=${TUESDAY}`, { ip: freshIp(), origin: null })).status,
        reports: (await call(h, "GET", "/reports/revenue", { token: s.token })).status,
        reportFile: (await call(h, "GET", "/reports/revenue?format=csv", { token: s.token })).status,
      };
      closed = {
        login: (await call(h, "POST", "/auth/login", { ip: freshIp(), body: { email: "nobody@example.test", password: "correct horse battery" } })).status,
        register: (await call(h, "POST", "/auth/register", { ip: freshIp(), body: { name: "X", email: uniqueEmail("rd"), password: "correct horse battery", businessName: "X" } })).status,
        otp: (await call(h, "POST", `/public/${slug}/otp`, { ip: freshIp(), origin: null, body: { phone: localPhone() } })).status,
        booking: (await call(h, "POST", `/public/${slug}/bookings`, { ip: freshIp(), origin: null, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00"), firstName: "A", phone: localPhone() } })).status,
        webhook: (await call(h, "POST", `/hooks/telegram/${s.tenantId}`, { ip: freshIp(), origin: null, body: {} })).status,
        testCall: (await call(h, "POST", `/agents/${randomUUID()}/test-call`, { token: s.token, body: {} })).status,
        tenantExport: (await call(h, "POST", "/tenant/export", { token: s.token, body: {} })).status,
        clientExport: (await call(h, "POST", "/clients/export", { token: s.token, body: {} })).status,
        forgot: (await call(h, "POST", "/auth/forgot", { ip: freshIp(), body: { email: "nobody@example.test" } })).status,
      };
    } finally {
      await appRedis.connect();
    }
    const after = await byScope();
    const delta = Object.fromEntries(Object.keys(after).map((k) => [k, after[k]! - (before[k] ?? 0)]));
    probe("Redis down: fail-open statuses / fail-closed statuses / metric delta", { open, closed, delta });
    // The booking page and its reviews are cheap reads that must keep working (and be counted as let through).
    expect([open.page, open.reviews]).toEqual([200, 200]);
    expect(delta["rl-public-read"]).toBeGreaterThanOrEqual(2);
    for (const [k, v] of Object.entries(closed)) expect([k, v >= 500 || v === 429 || v === 403 || v === 401]).toEqual([k, true]);
    for (const [k, v] of Object.entries(closed)) expect([k, v >= 200 && v < 300]).toEqual([k, false]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
/**
 * A siteverify stand-in (Turnstile's answer shape). Token grammar:
 *   ok:<action>:<hostname>   success with that action and host
 *   once:<id>:<action>       success the first time only (a provider refuses a spent token)
 *   down                     the connection is dropped
 *   http500                  HTTP 500 with a success body
 *   html                     200 with an HTML page
 *   strtrue                  { success: "true" } (a string)
 *   nohost:<action>          success with no hostname
 */
async function fakeTurnstile(secret: string) {
  const seen: URLSearchParams[] = [];
  const spent = new Set<string>();
  const server: Server = createServer((req: IncomingMessage, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const f = new URLSearchParams(b);
      seen.push(f);
      const tok = f.get("response") ?? "";
      const json = (o: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(o));
      if (f.get("secret") !== secret) return json({ success: false });
      const [kind, x, ...rest] = tok.split(":");
      const y = rest.length ? rest.join(":") : undefined;
      if (kind === "down") return req.socket.destroy();
      if (kind === "http500") return json({ success: true, hostname: "localhost", action: "signup" }, 500);
      if (kind === "html") return res.writeHead(200, { "content-type": "text/html" }).end("<html>ok</html>");
      if (kind === "strtrue") return json({ success: "true", hostname: "localhost", action: "signup" });
      if (kind === "nohost") return json({ success: true, action: x });
      if (kind === "once") {
        if (spent.has(x!)) return json({ success: false, "error-codes": ["timeout-or-duplicate"] });
        spent.add(x!);
        return json({ success: true, hostname: "localhost", action: y });
      }
      if (kind === "ok") return json({ success: true, action: x, hostname: y ?? "localhost" });
      return json({ success: false });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/siteverify`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("bot check (Turnstile against a fake siteverify)", () => {
  let h: Harness;
  let fake: Awaited<ReturnType<typeof fakeTurnstile>>;
  beforeAll(async () => {
    fake = await fakeTurnstile("qa-ts-secret");
    h = await openHarness({ TURNSTILE_SECRET: "qa-ts-secret", TURNSTILE_SITE_KEY: "qa-ts-site", TURNSTILE_VERIFY_URL: fake.url });
  });
  afterAll(async () => {
    await h?.close();
    await fake?.close();
    h = undefined as unknown as Harness;
  });

  const signup = (captchaToken?: string) => register(h, captchaToken ? { captchaToken } : {});

  it("a spent token (the provider says duplicate) is refused the second time", async () => {
    const tok = `once:${randomUUID()}:signup`;
    expect((await signup(tok)).status).toBe(201);
    const again = await signup(tok);
    expect([again.status, again.body.error.code, again.cookies.rt]).toEqual([403, "CAPTCHA_FAILED", undefined]);
  });

  it("the provider failing in any way is a refusal: dropped connection, HTTP 500, HTML, success as a string, no hostname", async () => {
    for (const tok of ["down", "http500", "html", "strtrue", "nohost:signup"]) {
      const email = uniqueEmail("cap");
      const r = await register(h, { email, captchaToken: tok });
      expect([tok, r.status, r.body.error?.code]).toEqual([tok, 403, "CAPTCHA_FAILED"]);
      expect((await h.owner.query("SELECT 1 FROM users WHERE email = $1", [email])).rowCount).toBe(0);
    }
  });

  it("look-alike and foreign hostnames are refused; ours (any case, trailing dot) pass", async () => {
    const tries: Array<[string, number]> = [
      ["evillocalhost", 403],
      ["evil-localhost", 403],
      ["localhost.evil.example", 403],
      ["localhostevil.example", 403],
      ["xn--lcalhost-9mf", 403],
      ["lоcalhost", 403], // Cyrillic o
      ["localhost:5173", 403],
      ["evil.example/localhost", 403],
      ["*.localhost", 201], // a provider never sends this; recorded as what the suffix check does
      ["LOCALHOST", 201],
      ["localhost.", 201],
      ["a.b.localhost", 201],
    ];
    const got: Array<[string, number]> = [];
    for (const [host] of tries) got.push([host, (await signup(`ok:signup:${host}`)).status]);
    probe("captcha hostnames", got);
    expect(got.filter(([hst]) => hst !== "*.localhost")).toEqual(tries.filter(([hst]) => hst !== "*.localhost"));
  });

  it("custom domains: a deleted salon's verified domain, a subdomain of a verified domain, and an unverified one are refused", async () => {
    const s = await salonIn(h, { captchaToken: "ok:signup:localhost" });
    const dom = `qa-${Date.now()}.salon-qa.test`;
    await h.owner.query("UPDATE tenants SET custom_domain = $2, domain_verified_at = now() WHERE id = $1", [s.tenantId, dom]);
    expect((await signup(`ok:signup:${dom}`)).status).toBe(201);
    expect((await signup(`ok:signup:${dom}.`)).status).toBe(201);
    expect((await signup(`ok:signup:www.${dom}`)).status).toBe(403);
    await h.owner.query("UPDATE tenants SET domain_verified_at = NULL WHERE id = $1", [s.tenantId]);
    expect((await signup(`ok:signup:${dom}`)).status).toBe(403);
    await h.owner.query("UPDATE tenants SET domain_verified_at = now(), deleted_at = now() WHERE id = $1", [s.tenantId]);
    expect((await signup(`ok:signup:${dom}`)).status).toBe(403);
  });

  it("wrong action on every form: signup/otp/booking tokens are not interchangeable", async () => {
    const s = await salonIn(h, { captchaToken: "ok:signup:localhost" });
    const slug = await slugOf(h, s.tenantId);
    const post = (url: string, body: Record<string, unknown>) => call(h, "POST", `/public/${slug}${url}`, { origin: null, ip: freshIp(), body });
    expect((await post("/otp", { phone: localPhone(), captchaToken: "ok:signup:localhost" })).status).toBe(403);
    expect((await post("/otp", { phone: localPhone(), captchaToken: "ok:OTP:localhost" })).status).toBe(403);
    const wl = { serviceId: s.svc.cut, dateFrom: TUESDAY, dateTo: TUESDAY, firstName: "Wen", phone: localPhone() };
    expect((await post("/waitlist", { ...wl, captchaToken: "ok:otp:localhost" })).status).toBe(403);
    expect((await post("/waitlist", { ...wl, captchaToken: "ok:booking:localhost" })).status).toBe(201);
    expect((await signup("ok:booking:localhost")).status).toBe(403);
  });

  describe("a salon asking for texted codes: a code that is wrong, expired or for another phone does not skip the bot check", () => {
    let slug: string;
    let s: Awaited<ReturnType<typeof salonIn>>;
    const post = (url: string, body: Record<string, unknown>, ip = freshIp()) => call(h, "POST", `/public/${slug}${url}`, { origin: null, ip, body });
    const booking = (phone: string, time: string) => ({ serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, time), firstName: "Ann", phone });
    const codeFor = async (phone: string) => {
      const msg = ((await call(h, "GET", `/dev/sms?to=${encodeURIComponent(`+91${phone}`)}`, { origin: null })).body.data as { text: string }[])[0]!;
      return /^(\d{6}) /.exec(msg.text)![1]!;
    };
    const apptCount = async () => Number((await h.owner.query("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1", [s.tenantId])).rows[0].n);
    beforeAll(async () => {
      s = await salonIn(h, { captchaToken: "ok:signup:localhost" });
      slug = await slugOf(h, s.tenantId);
      await h.owner.query("UPDATE booking_settings SET require_otp = true WHERE tenant_id = $1", [s.tenantId]);
    });

    it("no code was ever sent to this phone: a code is OTP_EXPIRED and nothing is booked", async () => {
      const before = await apptCount();
      const r = await post("/bookings", { ...booking(localPhone(), "09:00"), otpCode: "123456" });
      expect([r.status, r.body.error.code]).toEqual([400, "OTP_EXPIRED"]);
      expect(await apptCount()).toBe(before);
    });

    it("a wrong code is OTP_WRONG, books nothing, and the 6th try kills the code", async () => {
      const phone = localPhone();
      expect((await post("/otp", { phone, captchaToken: "ok:otp:localhost" })).status).toBe(200);
      const code = await codeFor(phone);
      const wrong = code === "111111" ? "222222" : "111111";
      const before = await apptCount();
      const codes: string[] = [];
      for (let i = 0; i < 6; i++) codes.push((await post("/bookings", { ...booking(phone, "09:30"), otpCode: wrong })).body.error?.code);
      expect(codes).toEqual(["OTP_WRONG", "OTP_WRONG", "OTP_WRONG", "OTP_WRONG", "OTP_WRONG", "OTP_EXPIRED"]);
      // The right code after that is dead too.
      expect((await post("/bookings", { ...booking(phone, "09:30"), otpCode: code })).body.error?.code).toBe("OTP_EXPIRED");
      expect(await apptCount()).toBe(before);
    });

    it("a code sent to another phone, or by another salon, doesn't verify this phone", async () => {
      const p1 = localPhone();
      const p2 = localPhone();
      expect((await post("/otp", { phone: p1, captchaToken: "ok:otp:localhost" })).status).toBe(200);
      const code1 = await codeFor(p1);
      const r = await post("/bookings", { ...booking(p2, "10:00"), otpCode: code1 });
      expect(["OTP_EXPIRED", "OTP_WRONG"]).toContain(r.body.error.code);
      // Salon B (also asking for codes): p1's code from salon A is no good there.
      const b = await salonIn(h, { captchaToken: "ok:signup:localhost" });
      await h.owner.query("UPDATE booking_settings SET require_otp = true WHERE tenant_id = $1", [b.tenantId]);
      const bSlug = await slugOf(h, b.tenantId);
      const rb = await call(h, "POST", `/public/${bSlug}/bookings`, { origin: null, ip: freshIp(), body: { serviceIds: [b.svc.cut], staffId: b.staff[0], startsAt: at(TUESDAY, "10:00"), firstName: "Ann", phone: p1, otpCode: code1 } });
      expect(["OTP_EXPIRED", "OTP_WRONG"]).toContain(rb.body.error.code);
    });

    it("PROBE: a phone verified a moment ago books with any code and no token (verified-phone window)", async () => {
      const phone = localPhone();
      expect((await post("/otp", { phone, captchaToken: "ok:otp:localhost" })).status).toBe(200);
      const code = await codeFor(phone);
      expect((await post("/bookings", { ...booking(phone, "11:00"), otpCode: code })).status).toBe(201);
      const seen = fake.seen.length;
      const garbage = await post("/bookings", { ...booking(phone, "11:30"), otpCode: "000000" }, freshIp());
      probe("verified phone + wrong code + no token from another address", { status: garbage.status, code: garbage.body.error?.code, providerAsked: fake.seen.length - seen });
      expect([201, 400, 403, 409]).toContain(garbage.status);
    });
  });
});

describe("bot check: production settings", () => {
  const base = { NODE_ENV: "production", DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", JWT_ACCESS_SECRET: "x".repeat(32), REFRESH_TOKEN_PEPPER: "y".repeat(32), ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") };

  it("an empty secret or site key counts as missing; an empty CAPTCHA_PROVIDER is the default (turnstile)", () => {
    expect(() => readEnv({ ...base, TURNSTILE_SECRET: "", TURNSTILE_SITE_KEY: "k" })).toThrow(/TURNSTILE_SECRET required/);
    expect(() => readEnv({ ...base, TURNSTILE_SECRET: "s", TURNSTILE_SITE_KEY: "" })).toThrow(/TURNSTILE_SITE_KEY required/);
    expect(() => readEnv({ ...base, CAPTCHA_PROVIDER: "", TURNSTILE_SECRET: "s" })).toThrow(/TURNSTILE_SITE_KEY required/);
    expect(() => readEnv({ ...base, CAPTCHA_PROVIDER: "hcaptcha", HCAPTCHA_SECRET: "", HCAPTCHA_SITE_KEY: "k" })).toThrow(/HCAPTCHA_SECRET required/);
    expect(() => readEnv({ ...base, CAPTCHA_PROVIDER: "HCAPTCHA", HCAPTCHA_SECRET: "s", HCAPTCHA_SITE_KEY: "k" })).toThrow(/CAPTCHA_PROVIDER/);
  });

  it("none in production boots and warns; a configured provider in production doesn't warn", () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      new CaptchaService(readEnv({ ...base, CAPTCHA_PROVIDER: "none" }), {} as PrismaClient).onModuleInit();
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockClear();
      new CaptchaService(readEnv({ ...base, TURNSTILE_SECRET: "s", TURNSTILE_SITE_KEY: "k" }), {} as PrismaClient).onModuleInit();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("PROBE: platform domain when the two hosts share only a public suffix", () => {
    const r = {
      vercel: platformDomains({ WEB_URL: "https://app-salon.vercel.app", BOOKING_URL: "https://book-salon.vercel.app" }),
      couk: platformDomains({ WEB_URL: "https://app.one.co.uk", BOOKING_URL: "https://book.two.co.uk" }),
      caddy: platformDomains({ WEB_URL: "https://app.yourcrm.com", BOOKING_URL: "https://book.yourcrm.com" }),
    };
    probe("platformDomains on shared public suffixes", r);
    expect(r.caddy).toEqual(["yourcrm.com"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("Origin check on the routes that set or use the session cookie", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  const BAD = ["null", "https://localhost:5173", "http://localhost:5174", "http://glow.localhost:5173", "http://localhost:5173/", "HTTP://LOCALHOST:5173", "http://localhost", "http://localhost:5173.evil.example", "http://evil.example#http://localhost:5173"];

  it("login: null, another scheme, port or salon subdomain, a trailing slash, other casing are all 403 BAD_ORIGIN with no cookie", async () => {
    const o = await register(h);
    for (const origin of BAD) {
      const r = await call(h, "POST", "/auth/login", { origin, ip: freshIp(), body: { email: o.email, password: "correct horse battery" } });
      expect([origin, r.status, r.body.error?.code, r.cookies.rt]).toEqual([origin, 403, "BAD_ORIGIN", undefined]);
    }
  });

  it("two Origin headers (ours and a foreign one) are refused", async () => {
    const o = await register(h);
    const r = await h.app.inject({ method: "POST", url: "/api/v1/auth/login", remoteAddress: freshIp(), headers: { "content-type": "application/json", origin: [ORIGIN, "https://evil.example"] as unknown as string }, payload: JSON.stringify({ email: o.email, password: "correct horse battery" }) });
    expect(r.statusCode).toBe(403);
  });

  it("register with a bad Origin is refused before the sign-up limit counts the address, and makes no account", async () => {
    const ip = freshIp();
    const email = uniqueEmail("borig");
    const r = await call(h, "POST", "/auth/register", { origin: "null", ip, body: { name: "X", email, password: "correct horse battery", businessName: "X" } });
    expect([r.status, r.body.error.code]).toEqual([403, "BAD_ORIGIN"]);
    expect(await h.redis.get(`bf:register:${rateLimitId(ip).toLowerCase()}`)).toBeNull();
    expect((await h.owner.query("SELECT 1 FROM users WHERE email = $1", [email])).rowCount).toBe(0);
  });

  it("refresh with a foreign Origin is 403 and doesn't rotate the cookie; logout with one doesn't end the session", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const evilRefresh = await call(h, "POST", "/auth/refresh", { origin: "https://evil.example", cookie: o.cookie, body: { tenantId } });
    expect([evilRefresh.status, evilRefresh.body.error.code, evilRefresh.cookies.rt]).toEqual([403, "BAD_ORIGIN", undefined]);
    const evilLogout = await call(h, "POST", "/auth/logout", { origin: "null", cookie: o.cookie });
    expect([evilLogout.status, evilLogout.body.error.code]).toEqual([403, "BAD_ORIGIN"]);
    // The original cookie still works from our own page (never rotated, never revoked).
    const ok = await call(h, "POST", "/auth/refresh", { cookie: o.cookie, body: { tenantId } });
    expect(ok.status).toBe(200);
    expect(ok.cookies.rt?.value).toBeTruthy();
  });

  it("invitation accept and 2FA verify refuse null and a sibling-salon subdomain", async () => {
    for (const origin of ["null", "http://glow.localhost:5173"]) {
      const accept = await call(h, "POST", `/invitations/${"x".repeat(43)}/accept`, { origin, ip: freshIp(), body: { name: "Eve Example", password: "correct horse battery" } });
      expect([origin, accept.status, accept.body.error?.code]).toEqual([origin, 403, "BAD_ORIGIN"]);
      const mfa = await call(h, "POST", "/auth/2fa/verify", { origin, ip: freshIp(), body: { mfaToken: "x".repeat(40), code: "123456" } });
      expect([origin, mfa.status, mfa.body.error?.code]).toEqual([origin, 403, "BAD_ORIGIN"]);
    }
  });

  it("PROBE: no Origin, only a foreign Referer (allowed by design: not a browser POST)", async () => {
    const o = await register(h);
    const r = await call(h, "POST", "/auth/login", { origin: null, ip: freshIp(), headers: { referer: "https://evil.example/page" }, body: { email: o.email, password: "correct horse battery" } });
    probe("login with Referer only (evil)", { status: r.status, cookie: Boolean(r.cookies.rt) });
    expect(r.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("Google sign-in browser binding (fake Google, COOKIE_SECURE=true)", () => {
  let h: Harness;
  let fake: Server;
  let base = "";
  const codes = new Map<string, { sub: string; email: string; email_verified: boolean }>();
  let tokenCalls = 0;
  beforeAll(async () => {
    fake = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        if (req.url === "/token") {
          tokenCalls++;
          const code = new URLSearchParams(b).get("code") ?? "";
          if (!codes.has(code)) return void res.writeHead(400).end("{}");
          return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: `at-${code}` }));
        }
        if (req.url === "/userinfo") {
          const p = codes.get(String(req.headers.authorization ?? "").replace("Bearer at-", ""));
          return void (p ? res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(p)) : res.writeHead(401).end());
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    h = await openHarness({ COOKIE_SECURE: "true", GOOGLE_CLIENT_ID: "qa-client", GOOGLE_CLIENT_SECRET: "qa-secret", GOOGLE_AUTH_URL: `${base}/authorize`, GOOGLE_TOKEN_URL: `${base}/token`, GOOGLE_USERINFO_URL: `${base}/userinfo` });
  });
  afterAll(async () => {
    await h?.close();
    await new Promise<void>((r) => fake.close(() => r()));
    h = undefined as unknown as Harness;
  });

  const start = async () => {
    const r = await call(h, "GET", "/auth/google");
    const state = new URL(String(r.headers.location)).searchParams.get("state")!;
    const raw = ([] as string[]).concat((r.headers["set-cookie"] as string[] | string) ?? []).find((c) => c.startsWith("__Host-oauth_nonce="));
    return { state, raw, nonce: r.cookies["__Host-oauth_nonce"]?.value };
  };
  const finish = async (state: string, cookie: string | null, profileEmail = uniqueEmail("g")) => {
    const code = `c-${randomUUID()}`;
    codes.set(code, { sub: `g-${randomUUID()}`, email: profileEmail, email_verified: true });
    const r = await call(h, "GET", `/auth/google/callback?code=${code}&state=${state}`, cookie === null ? {} : { headers: { cookie } });
    return { ...r, loc: new URL(String(r.headers.location)), email: profileEmail };
  };
  const userCount = async (email: string) => (await h.owner.query("SELECT 1 FROM users WHERE email = $1", [email])).rowCount;

  it("on https the nonce is a __Host- cookie (Secure, Path=/, no Domain); a plain oauth_nonce with the right value is ignored", async () => {
    const s = await start();
    expect(s.raw).toBeDefined();
    expect(s.raw).toMatch(/;\s*Secure/i);
    expect(s.raw).toMatch(/Path=\//);
    expect(s.raw).not.toMatch(/Domain=/i);
    const calls = tokenCalls;
    const r = await finish(s.state, `oauth_nonce=${s.nonce}`);
    expect([r.loc.searchParams.get("error"), r.cookies.rt]).toEqual(["OAUTH_STATE", undefined]);
    expect(tokenCalls).toBe(calls); // the code is never spent at Google
    expect(await userCount(r.email)).toBe(0);
  });

  it("the right nonce signs in once; the same state and nonce again (replay) is OAUTH_STATE with no cookie", async () => {
    const s = await start();
    const first = await finish(s.state, `__Host-oauth_nonce=${s.nonce}`);
    expect(first.loc.pathname).toBe("/auth/callback");
    expect(first.cookies.rt?.value).toBeTruthy();
    const replay = await finish(s.state, `__Host-oauth_nonce=${s.nonce}`);
    expect([replay.loc.searchParams.get("error"), replay.cookies.rt]).toEqual(["OAUTH_STATE", undefined]);
    expect(await userCount(replay.email)).toBe(0);
  });

  it("an expired state (TTL ≤ 10 min, then gone) is OAUTH_STATE, and so is an empty or oversized nonce", async () => {
    const s = await start();
    const ttl = await h.redis.ttl(`oauth:google:${s.state}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600);
    await h.redis.del(`oauth:google:${s.state}`);
    const r = await finish(s.state, `__Host-oauth_nonce=${s.nonce}`);
    expect([r.loc.searchParams.get("error"), r.cookies.rt]).toEqual(["OAUTH_STATE", undefined]);
    for (const cookie of ["__Host-oauth_nonce=", `__Host-oauth_nonce=${"a".repeat(201)}`]) {
      const t = await start();
      const x = await finish(t.state, cookie);
      expect([cookie.length, x.loc.searchParams.get("error"), x.cookies.rt]).toEqual([cookie.length, "OAUTH_STATE", undefined]);
      expect(await userCount(x.email)).toBe(0);
    }
  });

  it("PROBE: a callback refused for a bad nonce spends the state (the real browser can't finish it either)", async () => {
    const s = await start();
    await finish(s.state, "__Host-oauth_nonce=wrong");
    const real = await finish(s.state, `__Host-oauth_nonce=${s.nonce}`);
    probe("state after a refused callback", { error: real.loc.searchParams.get("error") });
    expect(real.cookies.rt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("isolation sweep allow-list, each reason proved by hand", () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof salonIn>>;
  let B: Awaited<ReturnType<typeof salonIn>>;
  beforeAll(async () => {
    h = await openHarness();
    A = await salonIn(h);
    B = await salonIn(h);
  });
  afterAll(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it("POST /hooks/telegram/:tenantId: A's valid secret on B's path is 401; a salon's own secret with no bot connected stores nothing", async () => {
    const serverKey = createHmac("sha256", h.env.ENCRYPTION_KEY).update("telegram-webhook").digest("hex");
    const update = { update_id: 1, message: { message_id: 1, chat: { id: 42 }, from: { id: 42, first_name: "Mallory" }, text: "hi" } };
    const crossed = await call(h, "POST", `/hooks/telegram/${B.tenantId}`, { origin: null, ip: freshIp(), body: update, headers: { "x-telegram-bot-api-secret-token": telegramWebhookSecret(serverKey, A.tenantId) } });
    expect(crossed.status).toBe(401);
    const own = await call(h, "POST", `/hooks/telegram/${B.tenantId}`, { origin: null, ip: freshIp(), body: update, headers: { "x-telegram-bot-api-secret-token": telegramWebhookSecret(serverKey, B.tenantId) } });
    expect([own.status, own.body]).toEqual([200, { ok: true }]);
    expect((await h.owner.query("SELECT 1 FROM conversations WHERE tenant_id = $1", [B.tenantId])).rowCount).toBe(0);
  });

  it("POST /hooks/sms/:tenantId and /hooks/viber/:tenantId: unsigned is the same 401 for B's salon, an unknown salon and a non-id", async () => {
    for (const ch of ["sms", "viber"]) {
      const answers = [];
      for (const t of [B.tenantId, randomUUID(), "not-a-uuid"]) {
        const r = await call(h, "POST", `/hooks/${ch}/${t}`, { origin: null, ip: freshIp(), body: { From: "+15145550100", Body: "hi", MessageSid: "SM1" } });
        answers.push([r.status, r.body?.error?.code]);
      }
      expect([ch, ...answers]).toEqual([ch, [401, "UNAUTHENTICATED"], [401, "UNAUTHENTICATED"], [401, "UNAUTHENTICATED"]]);
    }
  });

  it("POST /hooks/whatsapp/flow/:tenant: unsigned is 432 alike for B's salon and an unknown one", async () => {
    const a = await call(h, "POST", `/hooks/whatsapp/flow/${B.tenantId}`, { origin: null, ip: freshIp(), body: { encrypted_flow_data: "x", encrypted_aes_key: "y", initial_vector: "z" } });
    const b = await call(h, "POST", `/hooks/whatsapp/flow/${randomUUID()}`, { origin: null, ip: freshIp(), body: { encrypted_flow_data: "x", encrypted_aes_key: "y", initial_vector: "z" } });
    expect([a.status, b.status]).toEqual([432, 432]);
  });

  it("GET /public/campaigns/:token/click and open.gif: a forged or tampered token only ever sends to the booking home, nothing is counted", async () => {
    const links = new CampaignLinks(h.env.ENCRYPTION_KEY, h.env.API_PUBLIC_URL);
    const real = links.clickUrl(B.tenantId, randomUUID());
    const token = new URL(real).pathname.split("/").at(-2)!;
    const tampered = `${token.slice(0, -2)}${token.endsWith("A") ? "B" : "A"}${token.slice(-1)}`;
    const home = h.env.BOOKING_URL.replace(/\/$/, "");
    for (const t of [token, tampered, "x", `${"0".repeat(64)}.${"A".repeat(22)}`]) {
      const r = await h.app.inject({ method: "GET", url: `/api/v1/public/campaigns/${encodeURIComponent(t)}/click` });
      expect([t.slice(0, 8), r.statusCode, r.headers.location]).toEqual([t.slice(0, 8), 302, home]);
      const g = await h.app.inject({ method: "GET", url: `/api/v1/public/campaigns/${encodeURIComponent(t)}/open.gif` });
      expect(g.statusCode).toBe(200);
    }
    // An overlong token never reaches the handler (Fastify's parameter length cap).
    expect((await h.app.inject({ method: "GET", url: `/api/v1/public/campaigns/${"a".repeat(300)}/click` })).statusCode).toBe(414);
  });

  it("POST /clients/:id/files: a real multipart upload to B's client is 404 (A's own client 201)", async () => {
    const mk = async (token: string) => (await call(h, "POST", "/clients", { token, body: { firstName: "Neha" } })).body.id as string;
    const bClient = await mk(B.token);
    const aClient = await mk(A.token);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.alloc(2048, 1)]);
    const up = async (clientId: string) => {
      const boundary = `----qa${Math.random().toString(16).slice(2)}`;
      const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from(`\r\n--${boundary}--\r\n`)]);
      const r = await h.app.inject({ method: "POST", url: `/api/v1/clients/${clientId}/files?kind=photo_before`, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, origin: ORIGIN, authorization: `Bearer ${A.token}` }, payload });
      return r.statusCode;
    };
    expect(await up(bClient)).toBe(404);
    expect(await up(aClient)).toBe(201);
    expect((await h.owner.query("SELECT 1 FROM client_files WHERE tenant_id = $1", [B.tenantId])).rowCount).toBe(0);
  });

  it("PUT /channels/:channel has no id to aim at another salon: a tenantId in the body is never used", async () => {
    const r = await call(h, "PUT", "/channels/telegram", { token: A.token, body: { channel: "viber", tenantId: B.tenantId } });
    expect(r.status).toBe(400);
    expect((await h.owner.query("SELECT 1 FROM channel_accounts WHERE tenant_id = $1", [B.tenantId])).rowCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("internal and metrics paths: what the API serves vs what Caddy hides", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  /** Caddy's `path` matcher, as documented: case-insensitive, on the decoded path; `/x/*` is a prefix match. */
  const caddyHides = (raw: string, patterns: string[]) => {
    const p = decodeURIComponent(raw.split("?")[0]!).toLowerCase();
    return patterns.some((pat) => (pat.endsWith("*") ? p.startsWith(pat.slice(0, -1)) : p === pat));
  };

  it("every path variant the API answers for /internal or /metrics is one Caddy's matcher hides", async () => {
    const variants = [
      "/api/v1/internal/tls-allowed?domain=x.test",
      "/api/v1/internal/tls-allowed/?domain=x.test",
      "/api/v1//internal/tls-allowed?domain=x.test",
      "//api/v1/internal/tls-allowed?domain=x.test",
      "/api/v1/INTERNAL/tls-allowed?domain=x.test",
      "/api/v1/%69nternal/tls-allowed?domain=x.test",
      "/api/v1/internal/tls-allowed;x?domain=x.test",
      "/api/internal/tls-allowed?domain=x.test",
      "/api/v1/metrics",
      "/api/v1/metrics/",
      "/api/v1//metrics",
      "/api/v1/Metrics",
      "/api/v1/%6detrics",
      "/api/v1/metrics;x",
      "/api/metrics",
    ];
    const served: Array<[string, number]> = [];
    for (const url of variants) {
      const r = await h.app.inject({ method: "GET", url });
      const routeMiss = r.statusCode === 404 && /Cannot GET|Route .* not found|NOT_FOUND/.test(r.body) && !/Not a salon's domain/.test(r.body);
      if (!routeMiss) served.push([url, r.statusCode]);
    }
    probe("internal/metrics variants the API answers (not a route miss)", served);
    const leaks = served.filter(([u]) => !caddyHides(u, ["/api/v1/internal/*", "/api/v1/metrics"]));
    expect(leaks).toEqual([]);
  });

  it("metrics answer 404 to anything that came through a proxy (X-Forwarded-For, X-Real-IP, Forwarded), even lower-cased or empty", async () => {
    for (const headers of [{ "x-forwarded-for": "1.2.3.4" }, { "X-Real-IP": "1.2.3.4" }, { forwarded: "for=1.2.3.4" }, { "x-forwarded-for": "" }]) {
      const r = await h.app.inject({ method: "GET", url: "/api/v1/metrics", headers });
      expect([JSON.stringify(headers), r.statusCode]).toEqual([JSON.stringify(headers), 404]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("infra/Caddyfile.prod (text checks)", () => {
  const caddy = readFileSync(resolve(ROOT, "infra/Caddyfile.prod"), "utf8");
  /** Top-level site blocks: "<address> {" … matching "}" at column 0. */
  const sites = (() => {
    const out: Array<{ addr: string; body: string }> = [];
    const re = /^([^\s#({][^\n]*?) \{\n([\s\S]*?)^\}/gm;
    for (const m of caddy.matchAll(re)) out.push({ addr: m[1]!.trim(), body: m[2]! });
    return out;
  })();
  const snippet = (name: string) => new RegExp(`^\\(${name}\\) \\{\\n([\\s\\S]*?)^\\}`, "m").exec(caddy)![1]!;
  const expand = (body: string) => body.replace(/^\s*import (\S+)\s*$/gm, (_, n: string) => (n === "common" || n.startsWith("csp_") ? snippet(n) : ""));
  const policies = [...caddy.matchAll(/Content-Security-Policy "([^"]*)"/g)].map((m) => m[1]!);

  it("every site that proxies to the API or the voice service hides /api/v1/metrics, and the API's /api/v1/internal/*", () => {
    const proxied = sites.filter((s) => /reverse_proxy (api:4000|voice:4100)/.test(s.body));
    expect(proxied.length).toBeGreaterThanOrEqual(2);
    for (const s of proxied) {
      const matcher = /@(\w+) path ([^\n]+)\n\s*respond @\1 404/.exec(s.body);
      expect([s.addr, Boolean(matcher)]).toEqual([s.addr, true]);
      const paths = matcher![2]!.split(/\s+/);
      expect([s.addr, paths.includes("/api/v1/metrics")]).toEqual([s.addr, true]);
      if (/api:4000/.test(s.body)) expect([s.addr, paths.includes("/api/v1/internal/*")]).toEqual([s.addr, true]);
      // The 404 comes before the proxy (Caddy orders respond before reverse_proxy anyway; this keeps it readable).
      expect(s.body.indexOf("respond @")).toBeLessThan(s.body.indexOf("reverse_proxy"));
    }
    // No other site (the catch-all salon sites included) proxies to the API or voice service.
    expect(sites.filter((s) => /reverse_proxy/.test(s.body) && /(api|voice):/.test(s.body)).map((s) => s.addr).sort()).toEqual(proxied.map((s) => s.addr).sort());
  });

  it("no CSP allows unsafe-eval, wasm-unsafe-eval, data: or blob: scripts, or a wildcard script host", () => {
    expect(policies.length).toBeGreaterThanOrEqual(3);
    for (const p of policies) {
      const script = /script-src([^;]*)/.exec(p)![1]!;
      expect(p).not.toMatch(/unsafe-eval/);
      expect(script).not.toMatch(/'unsafe-inline'|data:|blob:|\s\*(\s|$)|https:(\s|$)/);
      expect(p).toMatch(/object-src 'none'/);
      expect(p).toMatch(/base-uri 'self'/);
    }
  });

  it("every inline script of the dashboard (source and built index.html, with or without attributes) is allowed by its hash; the booking site has none", () => {
    const web = expand(sites.find((s) => s.addr === "app.{$DOMAIN}")!.body);
    const inline = (file: string) => {
      const html = readFileSync(resolve(ROOT, file), "utf8");
      return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/\bsrc\s*=/.test(m[1]!)).map((m) => `'sha256-${createHash("sha256").update(m[2]!).digest("base64")}'`);
    };
    for (const f of ["apps/web/index.html", "apps/web/dist/index.html"]) {
      let hashes: string[];
      try {
        hashes = inline(f);
      } catch {
        continue; // no build here
      }
      for (const hh of hashes) expect([f, web.includes(hh)]).toEqual([f, true]);
    }
    for (const f of ["apps/booking/index.html", "apps/booking/dist/index.html"]) {
      try {
        expect([f, inline(f)]).toEqual([f, []]);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  });

  it("every site gets HSTS and nosniff (common), and the dashboard's CSP lets it reach its API over https and wss", () => {
    for (const s of sites) expect([s.addr, /import common/.test(s.body)]).toEqual([s.addr, true]);
    const web = snippet("csp_web");
    expect(web).toMatch(/connect-src[^;]* https:\/\/api\.\{\$DOMAIN\} wss:\/\/api\.\{\$DOMAIN\}/);
  });

  it("PROBE: booking routes that carry a secret token and are still framable", () => {
    const routes = readFileSync(resolve(ROOT, "apps/booking/src/App.tsx"), "utf8");
    const paths = [...routes.matchAll(/path: '([^']+)'/g)].map((m) => m[1]!);
    const unframable = /@unframable path ([^\n]+)/.exec(caddy)![1]!.split(/\s+/).map((p) => p.replace(/\*$/, ""));
    const tokenPages = paths.filter((p) => /:(ref|token)/.test(p));
    probe("token-carrying booking routes not covered by @unframable", tokenPages.filter((p) => !unframable.some((u) => p.startsWith(u))));
    expect(tokenPages.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("secrets at rest in a filled database", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
    h = undefined as unknown as Harness;
  });

  it("every *_enc value has encrypt()'s shape (base64 of iv 12 | tag 16 | ciphertext ≥ 1), after this file's suites wrote theirs", async () => {
    const cols = (await h.owner.query("SELECT table_name AS t, column_name AS c, data_type AS d FROM information_schema.columns WHERE table_schema = 'public' AND column_name LIKE '%\\_enc' ORDER BY 1, 2")).rows as { t: string; c: string; d: string }[];
    expect(cols.length).toBeGreaterThan(3);
    const bad: string[] = [];
    let checked = 0;
    for (const { t, c, d } of cols) {
      if (!/text|character/.test(d)) {
        bad.push(`${t}.${c} is ${d}`);
        continue;
      }
      const rows = (await h.owner.query(`SELECT "${c}" AS v FROM "${t}" WHERE "${c}" IS NOT NULL`)).rows as { v: string }[];
      for (const { v } of rows) {
        checked++;
        const buf = Buffer.from(v, "base64");
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v) || buf.length < 29 || buf.toString("base64") !== v) bad.push(`${t}.${c}: ${v.slice(0, 12)}…`);
      }
    }
    probe("*_enc values checked", { columns: cols.length, values: checked });
    expect(bad).toEqual([]);
  });

  it("PROBE: columns whose name suggests a credential but is neither *_enc nor *_hash", async () => {
    const rows = (
      await h.owner.query(
        `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name ~ '(secret|token|password|passwd|key|credential|pin$|otp|cookie|signature|auth|session|iban|account_no|card_number)'
            AND column_name !~ '(_enc|_hash)$' ORDER BY 1`,
      )
    ).rows as { c: string }[];
    probe("credential-like plaintext column names", rows.map((r) => r.c));
    expect(Array.isArray(rows)).toBe(true);
  });
});
