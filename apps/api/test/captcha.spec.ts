// Phase 17 (PLAN.md review log #80): CAPTCHA_PROVIDER = turnstile (default) | hcaptcha | none, on the public booking
// page (code, booking, waitlist) and on signup. hCaptcha is checked against a local fake siteverify that answers as
// docs.hcaptcha.com documents (POST form: secret, response, remoteip, sitekey → { success }), as Turnstile's test does.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "@nestjs/common";
import type { PrismaClient } from "@salon/db";
import { CaptchaService, platformDomains } from "../src/common/captcha.service";
import { readEnv } from "../src/env";
import { at, nextWeekday, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness, register, testEnv } from "./support";

const TUESDAY = nextWeekday(2);
let phoneN = 0;
const localPhone = () => `97${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++phoneN % 100).padStart(2, "0")}`;

/**
 * A siteverify stand-in: success only for this secret + token (+ site key when given), and it keeps every form. Like
 * the real ones it answers with the host name the widget was solved on and (Turnstile) the widget's action; a test
 * picks them in the token: "<token>", "<token>:<action>" or "<token>:<action>:<hostname>" (host default localhost).
 */
async function fakeVerify(secret: string, token: string, siteKey?: string) {
  const seen: URLSearchParams[] = [];
  const server: Server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const f = new URLSearchParams(b);
      seen.push(f);
      const [t, action, hostname = "localhost"] = (f.get("response") ?? "").split(":");
      const ok = req.method === "POST" && req.headers["content-type"] === "application/x-www-form-urlencoded" && f.get("secret") === secret && t === token && (!siteKey || f.get("sitekey") === siteKey);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ok ? { success: true, hostname, ...(action ? { action } : {}) } : { success: false, "error-codes": ["invalid-input-response"] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/siteverify`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("CAPTCHA_PROVIDER env", () => {
  it("defaults to turnstile and refuses an unknown provider", () => {
    expect(testEnv().CAPTCHA_PROVIDER).toBe("turnstile");
    expect(testEnv({ CAPTCHA_PROVIDER: "hcaptcha" }).CAPTCHA_PROVIDER).toBe("hcaptcha");
    expect(testEnv({ CAPTCHA_PROVIDER: "none" }).CAPTCHA_PROVIDER).toBe("none");
    expect(testEnv().HCAPTCHA_VERIFY_URL).toBe("https://api.hcaptcha.com/siteverify");
    expect(() => testEnv({ CAPTCHA_PROVIDER: "recaptcha" })).toThrow(/CAPTCHA_PROVIDER/);
  });
});

describe("hCaptcha (CAPTCHA_PROVIDER=hcaptcha with a secret set)", () => {
  let h: Harness;
  let fake: Awaited<ReturnType<typeof fakeVerify>>;
  beforeAll(async () => {
    fake = await fakeVerify("0xhc-secret", "hc-human-token", "hc-site-key");
    h = await openHarness({ CAPTCHA_PROVIDER: "hcaptcha", HCAPTCHA_SECRET: "0xhc-secret", HCAPTCHA_SITE_KEY: "hc-site-key", HCAPTCHA_VERIFY_URL: fake.url, TURNSTILE_SECRET: "ignored-turnstile-secret", TURNSTILE_SITE_KEY: "ignored" });
  });
  afterAll(async () => {
    await h.close();
    await fake.close();
  });

  it("the booking page is told to draw hCaptcha (and no Turnstile widget)", async () => {
    const s = await salonIn(h, { captchaToken: "hc-human-token" });
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const page = await call(h, "GET", `/public/${slug}`, { origin: null });
    expect(page.body.booking.captcha).toEqual({ provider: "hcaptcha", siteKey: "hc-site-key" });
    expect(page.body.booking.turnstileSiteKey).toBeNull();
  });

  it("code, booking and waitlist: no token or a bad one is 403 CAPTCHA_FAILED; a good one passes with the address and site key", async () => {
    const s = await salonIn(h, { captchaToken: "hc-human-token" });
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const ip = freshIp();
    const post = (url: string, body: Record<string, unknown>) => call(h, "POST", `/public/${slug}${url}`, { origin: null, ip, body });
    const phone = localPhone();
    for (const captchaToken of [undefined, "robot"]) {
      const r = await post("/otp", { phone, captchaToken });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe("CAPTCHA_FAILED");
    }
    expect((await h.redis.lrange("dev:sms", 0, -1)).filter((m) => m.includes(phone.slice(-6))).length).toBe(0);
    expect((await post("/otp", { phone, captchaToken: "hc-human-token" })).status).toBe(200);
    const last = fake.seen.at(-1)!;
    expect(last.get("remoteip")).toBe(ip);
    expect(last.get("sitekey")).toBe("hc-site-key");
    expect(last.get("secret")).toBe("0xhc-secret");
    // the older field name still carries the token to whichever provider is on
    expect((await post("/otp", { phone: localPhone(), turnstileToken: "hc-human-token" })).status).toBe(200);
    const booking = { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00"), firstName: "Ann", phone };
    expect((await post("/bookings", booking)).status).toBe(403);
    expect((await post("/bookings", { ...booking, captchaToken: "robot" })).status).toBe(403);
    expect((await post("/bookings", { ...booking, captchaToken: "hc-human-token" })).status).toBe(201);
    const wl = { serviceId: s.svc.cut, dateFrom: TUESDAY, dateTo: TUESDAY, firstName: "Wen", phone: localPhone() };
    const noTok = await post("/waitlist", wl);
    expect(noTok.status).toBe(403);
    expect(noTok.body.error.code).toBe("CAPTCHA_FAILED");
  });

  it("signup: GET /auth/captcha names hCaptcha; register without a good token is 403 and makes no account", async () => {
    expect((await call(h, "GET", "/auth/captcha")).body).toEqual({ captcha: { provider: "hcaptcha", siteKey: "hc-site-key" } });
    const bad = await register(h, { captchaToken: "robot" });
    expect(bad.status).toBe(403);
    expect(bad.body.error.code).toBe("CAPTCHA_FAILED");
    expect((await h.owner.query("SELECT 1 FROM users WHERE email = $1", [bad.email])).rowCount).toBe(0);
    expect((await register(h)).status).toBe(403);
    const ok = await register(h, { captchaToken: "hc-human-token" });
    expect(ok.status).toBe(201);
  });

  it("the provider not answering is a refusal, not a pass", async () => {
    const down = await openHarness({ CAPTCHA_PROVIDER: "hcaptcha", HCAPTCHA_SECRET: "0xhc-secret", HCAPTCHA_VERIFY_URL: "http://127.0.0.1:1/siteverify" });
    try {
      const r = await register(down, { captchaToken: "hc-human-token" });
      expect(r.status).toBe(403);
    } finally {
      await down.close();
    }
  });
});

describe("Turnstile on signup (the default provider)", () => {
  let h: Harness;
  let fake: Awaited<ReturnType<typeof fakeVerify>>;
  beforeAll(async () => {
    fake = await fakeVerify("ts-secret", "ts-human-token");
    h = await openHarness({ TURNSTILE_SECRET: "ts-secret", TURNSTILE_SITE_KEY: "ts-site", TURNSTILE_VERIFY_URL: fake.url });
  });
  afterAll(async () => {
    await h.close();
    await fake.close();
  });

  it("names Turnstile, refuses a missing token and accepts a good one (no sitekey field sent to Turnstile)", async () => {
    expect((await call(h, "GET", "/auth/captcha")).body).toEqual({ captcha: { provider: "turnstile", siteKey: "ts-site" } });
    expect((await register(h)).status).toBe(403);
    expect((await register(h, { captchaToken: "ts-human-token:signup" })).status).toBe(201);
    expect(fake.seen.at(-1)!.has("sitekey")).toBe(false);
  });

  it("a token made for another form (Turnstile's action), or with no action, is refused (review finding 6)", async () => {
    for (const captchaToken of ["ts-human-token", "ts-human-token:booking", "ts-human-token:otp"]) {
      const r = await register(h, { captchaToken });
      expect([captchaToken, r.status, r.body.error?.code]).toEqual([captchaToken, 403, "CAPTCHA_FAILED"]);
    }
    const s = await salonIn(h, { captchaToken: "ts-human-token:signup" });
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const ip = freshIp();
    const post = (url: string, body: Record<string, unknown>) => call(h, "POST", `/public/${slug}${url}`, { origin: null, ip, body });
    expect((await post("/otp", { phone: localPhone(), captchaToken: "ts-human-token:booking" })).status).toBe(403);
    expect((await post("/otp", { phone: localPhone(), captchaToken: "ts-human-token:otp" })).status).toBe(200);
    const booking = { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "11:00"), firstName: "Ann", phone: localPhone() };
    expect((await post("/bookings", { ...booking, captchaToken: "ts-human-token:otp" })).status).toBe(403);
    expect((await post("/bookings", { ...booking, captchaToken: "ts-human-token:booking" })).status).toBe(201);
  });

  it("a token solved on a page that isn't ours is refused; our hosts, their subdomains and a verified custom domain pass", async () => {
    const tenant = (await salonIn(h, { captchaToken: "ts-human-token:signup" })).tenantId;
    const domain = `book-${Date.now()}.salon-iso.test`;
    await h.owner.query("UPDATE tenants SET custom_domain = $2, domain_verified_at = now() WHERE id = $1", [tenant, domain]);
    const unverified = `pending-${Date.now()}.salon-iso.test`;
    const other = (await salonIn(h, { captchaToken: "ts-human-token:signup" })).tenantId;
    await h.owner.query("UPDATE tenants SET custom_domain = $2, domain_verified_at = NULL WHERE id = $1", [other, unverified]);
    const tries: Array<[string, number]> = [
      ["evil.example", 403],
      ["localhost.evil.example", 403],
      [unverified, 403],
      ["", 403],
      ["localhost", 201],
      ["glow.localhost", 201],
      [domain, 201],
      [domain.toUpperCase(), 201],
    ];
    for (const [host, want] of tries) {
      const r = await register(h, { captchaToken: `ts-human-token:signup:${host}` });
      expect([host, r.status]).toEqual([host, want]);
    }
  });

  it("asks for the address limit before the bot check: a flood of bad tokens from one address is 429, not sent to the provider", async () => {
    const ip = freshIp();
    const before = fake.seen.length;
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await call(h, "POST", "/auth/register", { ip, body: { name: "Bot", email: `bot${i}.${Date.now()}@example.test`, password: "correct horse battery", businessName: "Bot", captchaToken: "robot" } })).status);
    expect(statuses).toEqual([...Array<number>(10).fill(403), 429]);
    expect(fake.seen.length - before).toBe(10);
    // The same for booking codes: 10 an hour per address, counted before the bot check.
    const s = await salonIn(h, { captchaToken: "ts-human-token:signup" });
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const ip2 = freshIp();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await call(h, "POST", `/public/${slug}/otp`, { origin: null, ip: ip2, body: { phone: localPhone(), captchaToken: "robot" } })).status);
    expect(codes).toEqual([...Array<number>(10).fill(403), 429]);
  });

  it("a salon asking for texted codes: the booking is checked by the code, not by a second (spent) token (review finding 2)", async () => {
    const s = await salonIn(h, { captchaToken: "ts-human-token:signup" });
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    await h.owner.query("UPDATE booking_settings SET require_otp = true WHERE tenant_id = $1", [s.tenantId]);
    const ip = freshIp();
    const post = (url: string, body: Record<string, unknown>) => call(h, "POST", `/public/${slug}${url}`, { origin: null, ip, body });
    const phone = localPhone();
    // The widget's one token is spent on the code.
    expect((await post("/otp", { phone, captchaToken: "ts-human-token:otp" })).status).toBe(200);
    const msg = ((await call(h, "GET", `/dev/sms?to=${encodeURIComponent(`+91${phone}`)}`, { origin: null })).body.data as { text: string }[])[0]!;
    const code = /^(\d{6}) /.exec(msg.text)![1]!;
    const verifyCalls = fake.seen.length;
    const booking = { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "12:00"), firstName: "Ann", phone };
    // A wrong code is refused (and no second token is asked of the provider); the right one books with no token at all.
    expect((await post("/bookings", { ...booking, otpCode: code === "123456" ? "654321" : "123456" })).body.error.code).toBe("OTP_WRONG");
    const ok = await post("/bookings", { ...booking, otpCode: code });
    expect(ok.status).toBe(201);
    expect(fake.seen.length).toBe(verifyCalls);
    // Without a code the bot check still applies (and then the code is asked for).
    const noCode = await post("/bookings", { ...booking, startsAt: at(TUESDAY, "13:00"), phone: localPhone() });
    expect(noCode.body.error.code).toBe("CAPTCHA_FAILED");
    const tokenNoCode = await post("/bookings", { ...booking, startsAt: at(TUESDAY, "13:00"), phone: localPhone(), captchaToken: "ts-human-token:booking" });
    expect(tokenNoCode.body.error.code).toBe("OTP_REQUIRED");
    // The waitlist the same way, with the same code (QA review, a deliberate change: within the 30 verified minutes the
    // code must still match; "000000" used to pass).
    const wl = { serviceId: s.svc.cut, dateFrom: TUESDAY, dateTo: TUESDAY, firstName: "Wen", phone };
    const beforeWaitlist = fake.seen.length;
    expect((await post("/waitlist", { ...wl, otpCode: code === "000000" ? "111111" : "000000" })).body.error.code).toBe("OTP_WRONG");
    expect((await post("/waitlist", { ...wl, otpCode: code })).status).toBe(201);
    expect(fake.seen.length).toBe(beforeWaitlist);
  });
});

describe("production settings (review finding 6)", () => {
  const base = { NODE_ENV: "production", DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", JWT_ACCESS_SECRET: "x".repeat(32), REFRESH_TOKEN_PEPPER: "y".repeat(32), ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") };

  it("refuses to start without the chosen provider's secret and site key; none is allowed", () => {
    expect(() => readEnv(base)).toThrow(/^TURNSTILE_SECRET, TURNSTILE_SITE_KEY required in production when CAPTCHA_PROVIDER=turnstile/);
    expect(() => readEnv({ ...base, TURNSTILE_SECRET: "s" })).toThrow(/^TURNSTILE_SITE_KEY required/);
    expect(readEnv({ ...base, TURNSTILE_SECRET: "s", TURNSTILE_SITE_KEY: "k" }).CAPTCHA_PROVIDER).toBe("turnstile");
    expect(() => readEnv({ ...base, CAPTCHA_PROVIDER: "hcaptcha", TURNSTILE_SECRET: "s", TURNSTILE_SITE_KEY: "k" })).toThrow(/^HCAPTCHA_SECRET, HCAPTCHA_SITE_KEY required/);
    expect(readEnv({ ...base, CAPTCHA_PROVIDER: "hcaptcha", HCAPTCHA_SECRET: "s", HCAPTCHA_SITE_KEY: "k" }).CAPTCHA_PROVIDER).toBe("hcaptcha");
    expect(readEnv({ ...base, CAPTCHA_PROVIDER: "none" }).CAPTCHA_PROVIDER).toBe("none");
    // Outside production nothing is required (the check is skipped without a secret).
    expect(() => readEnv({ ...base, NODE_ENV: "development" })).not.toThrow();
  });

  it("CAPTCHA_PROVIDER=none in production says so loudly at start", () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      new CaptchaService(readEnv({ ...base, CAPTCHA_PROVIDER: "none" }), {} as PrismaClient).onModuleInit();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^CAPTCHA_PROVIDER=none in production: no bot check/));
      warn.mockClear();
      new CaptchaService(readEnv({ ...base, NODE_ENV: "development", CAPTCHA_PROVIDER: "none" }), {} as PrismaClient).onModuleInit();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("DOMAIN is the shared parent of the dashboard and booking hosts", () => {
    expect(platformDomains({ WEB_URL: "https://app.yourcrm.com", BOOKING_URL: "https://book.yourcrm.com" })).toEqual(["yourcrm.com"]);
    expect(platformDomains({ WEB_URL: "https://app.yourcrm.co.uk", BOOKING_URL: "https://book.yourcrm.co.uk" })).toEqual(["yourcrm.co.uk"]);
    expect(platformDomains({ WEB_URL: "http://localhost:5173", BOOKING_URL: "http://localhost:5174" })).toEqual(["localhost"]);
    expect(platformDomains({ WEB_URL: "https://app.one.com", BOOKING_URL: "https://book.two.com" })).toEqual(["app.one.com", "book.two.com"]);
    // QA review: never a bare public suffix (co.uk, shared hosting); DOMAIN, when set, is the answer.
    expect(platformDomains({ WEB_URL: "https://app.one.co.uk", BOOKING_URL: "https://book.two.co.uk" })).toEqual(["app.one.co.uk", "book.two.co.uk"]);
    expect(platformDomains({ WEB_URL: "https://app-salon.vercel.app", BOOKING_URL: "https://book-salon.vercel.app" })).toEqual(["app-salon.vercel.app", "book-salon.vercel.app"]);
    expect(platformDomains({ WEB_URL: "https://app-salon.vercel.app", BOOKING_URL: "https://book-salon.vercel.app", DOMAIN: "YourCRM.com" })).toEqual(["yourcrm.com"]);
  });
});

describe("CAPTCHA_PROVIDER=none", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({ CAPTCHA_PROVIDER: "none", TURNSTILE_SECRET: "ts-secret", HCAPTCHA_SECRET: "0xhc", TURNSTILE_VERIFY_URL: "http://127.0.0.1:1/x", HCAPTCHA_VERIFY_URL: "http://127.0.0.1:1/x" });
  });
  afterAll(() => h.close());

  it("draws no widget and checks nothing, even with secrets set", async () => {
    const s = await salonIn(h);
    const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId])).rows[0].slug as string;
    const page = await call(h, "GET", `/public/${slug}`, { origin: null });
    expect(page.body.booking.captcha).toBeNull();
    expect(page.body.booking.turnstileSiteKey).toBeNull();
    expect((await call(h, "GET", "/auth/captcha")).body).toEqual({ captcha: null });
    expect((await call(h, "POST", `/public/${slug}/otp`, { origin: null, ip: freshIp(), body: { phone: localPhone() } })).status).toBe(200);
    expect((await register(h)).status).toBe(201);
  });
});
