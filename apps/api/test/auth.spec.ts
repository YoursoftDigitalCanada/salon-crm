import { JwtService } from "@nestjs/jwt";
import { totp, totpStep } from "../src/common/totp";

/** A valid code for a time step inside the ±1 window that hasn't been used yet. */
function freshCode(secret: string, used: Set<number>): string {
  const now = totpStep(Date.now());
  for (const s of [now, now + 1, now - 1]) {
    if (!used.has(s)) {
      used.add(s);
      return totp(secret, s * 30_000);
    }
  }
  throw new Error("no unused TOTP step in the window");
}
import { call, freshIp, type Harness, login, openHarness, ORIGIN, PASSWORD, register, tokenFromLink, uniqueEmail, waitForMail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

describe("register", () => {
  it("creates user, salon (with preset), owner membership, session cookie and a verification mail", async () => {
    const r = await register(h, { businessName: "Lotus Beauty Lounge", businessType: "salon", country: "IN" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      expiresIn: 900,
      user: { email: r.email, name: "Test Owner", emailVerified: false, totpEnabled: false },
      tenant: { name: "Lotus Beauty Lounge", slug: "lotus-beauty-lounge", status: "trial", role: "owner", modules: ["bookings", "crm", "pos", "inventory", "notifications"] },
    });
    expect(r.body.tenant.permissions).toContain("billing.manage");
    expect(r.body.tenants).toHaveLength(1);
    expect(r.body.accessToken).toMatch(/^ey/);
    // Cookie flags
    const raw = r.cookies.rt!.raw;
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/SameSite=Strict/i);
    expect(raw).toMatch(/Path=\/api\/v1\/auth/);
    expect(raw).not.toMatch(/Secure/); // test env is not production
    // Preset data in the new salon
    const tid = r.body.tenant.id as string;
    const counts = await h.owner.query(
      `SELECT (SELECT count(*)::int FROM services WHERE tenant_id=$1) s, (SELECT count(*)::int FROM business_hours WHERE tenant_id=$1) bh,
              (SELECT count(*)::int FROM tax_rates WHERE tenant_id=$1 AND rate=18) tax, (SELECT count(*)::int FROM branches WHERE tenant_id=$1 AND is_default) br,
              (SELECT count(*)::int FROM lead_stages WHERE tenant_id=$1) ls, (SELECT trial_ends_at > now() + interval '13 days' FROM tenants WHERE id=$1) trial`,
      [tid],
    );
    expect(counts.rows[0]).toEqual({ s: 5, bh: 7, tax: 1, br: 1, ls: 5, trial: true }); // Phase 14: New, Contacted, Interested, Booked, Lost
    const mail = await waitForMail(h, r.email, "verify_email");
    expect(mail.link).toContain(`${ORIGIN}/verify-email?token=`);
    const audit = await h.owner.query(`SELECT action FROM audit_logs WHERE user_id = $1 ORDER BY created_at`, [r.body.user.id]);
    expect(audit.rows.map((x: { action: string }) => x.action)).toEqual(expect.arrayContaining(["tenant.created", "auth.register"]));
  });

  it("uses country defaults: Canada gets CAD and no default tax", async () => {
    const r = await register(h, { country: "CA", timezone: "America/Toronto", businessType: "barbershop" });
    expect(r.status).toBe(201);
    const t = await h.owner.query(`SELECT currency, timezone, (SELECT count(*)::int FROM tax_rates WHERE tenant_id=$1) taxes, (SELECT count(*)::int FROM services WHERE tenant_id=$1) svc FROM tenants WHERE id=$1`, [r.body.tenant.id]);
    expect(t.rows[0]).toEqual({ currency: "CAD", timezone: "America/Toronto", taxes: 0, svc: 4 });
  });

  it("returns every invalid field at once", async () => {
    const r = await call(h, "POST", "/auth/register", { body: { name: "", email: "bad", password: "short", businessName: "", timezone: "Nowhere/X" }, ip: freshIp() });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("VALIDATION_ERROR");
    expect(Object.keys(r.body.error.fields).sort()).toEqual(["businessName", "email", "name", "password", "timezone"]);
  });

  it("rejects a taken email case-insensitively", async () => {
    const r1 = await register(h);
    const r2 = await register(h, { email: r1.email.toUpperCase() });
    expect(r2.status).toBe(409);
    expect(r2.body.error.code).toBe("EMAIL_TAKEN");
  });

  it("rejects a taken booking link and leaves no orphan account behind", async () => {
    const email = uniqueEmail("slug");
    const r = await register(h, { email, slug: "glow-studio" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("SLUG_TAKEN");
    expect((await h.owner.query(`SELECT count(*)::int n FROM users WHERE email = $1`, [email])).rows[0].n).toBe(0);
  });

  it("derives unique slugs: duplicate names get -2, non-Latin names fall back", async () => {
    const a = await register(h, { businessName: "Same Name Salon" });
    const b = await register(h, { businessName: "Same Name Salon" });
    expect([a.body.tenant.slug, b.body.tenant.slug]).toEqual(["same-name-salon", "same-name-salon-2"]);
    const hindi = await register(h, { businessName: "सौंदर्य सैलून" });
    expect(hindi.status).toBe(201);
    expect(hindi.body.tenant.slug).toMatch(/^salon(-\d+)?$/);
    expect(hindi.body.tenant.name).toBe("सौंदर्य सैलून");
  });

  it("five parallel sign-ups with one email create exactly one account", async () => {
    const email = uniqueEmail("race");
    const rs = await Promise.all(Array.from({ length: 5 }, () => register(h, { email })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(4);
    expect((await h.owner.query(`SELECT count(*)::int n FROM users WHERE email = $1`, [email])).rows[0].n).toBe(1);
  });
});

describe("login", () => {
  let email: string;
  beforeAll(async () => {
    email = (await register(h)).email;
  });

  it("works with any email casing and sets the refresh cookie", async () => {
    const r = await login(h, email.toUpperCase());
    expect(r.status).toBe(200);
    expect(r.body.user.email).toBe(email);
    expect(r.cookies.rt?.value).toBeTruthy();
  });

  it("gives the same answer for a wrong password and an unknown email", async () => {
    const a = await login(h, email, "wrong password!");
    const b = await login(h, uniqueEmail("ghost"), "wrong password!");
    expect([a.status, b.status]).toEqual([401, 401]);
    expect(a.body.error).toMatchObject({ code: "INVALID_CREDENTIALS", message: b.body.error.message });
  });

  it("locks out after 5 failures from one place, while the right password from elsewhere still works", async () => {
    const ip = freshIp();
    const victim = (await register(h)).email;
    for (let i = 0; i < 5; i++) {
      expect((await call(h, "POST", "/auth/login", { body: { email: victim, password: "nope nope" }, ip })).status).toBe(401);
    }
    const blocked = await call(h, "POST", "/auth/login", { body: { email: victim, password: PASSWORD }, ip });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
    const wait = Number(blocked.headers["retry-after"]);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(15 * 60);
    expect(blocked.body.error.retryAfter).toBeUndefined();
    expect((await login(h, victim)).status).toBe(200);
  });

  it("rejects malformed bodies with 400", async () => {
    expect((await call(h, "POST", "/auth/login", { body: { email: "x" }, ip: freshIp() })).status).toBe(400);
    expect((await call(h, "POST", "/auth/login", { body: { email: email, password: "x".repeat(129) }, ip: freshIp() })).status).toBe(400);
  });

  it("does not let a soft-deleted user in", async () => {
    const r = await register(h);
    await h.owner.query(`UPDATE users SET deleted_at = now() WHERE email = $1`, [r.email]);
    expect((await login(h, r.email)).status).toBe(401);
  });
});

describe("access tokens", () => {
  it("are required, verified and typed", async () => {
    expect((await call(h, "GET", "/me")).body.error.code).toBe("UNAUTHENTICATED");
    expect((await call(h, "GET", "/me", { token: "not.a.jwt" })).status).toBe(401);
    const jwt = new JwtService({});
    const forged = await jwt.signAsync({ sub: "x", sid: "y", tid: null, typ: "access" }, { secret: "w".repeat(40) });
    expect((await call(h, "GET", "/me", { token: forged })).status).toBe(401);
    const expired = await jwt.signAsync({ sub: "x", sid: "y", tid: null, typ: "access" }, { secret: h.env.JWT_ACCESS_SECRET, expiresIn: -10 });
    expect((await call(h, "GET", "/me", { token: expired })).status).toBe(401);
    const mfaTyped = await jwt.signAsync({ sub: "x", tid: null, typ: "mfa" }, { secret: h.env.JWT_ACCESS_SECRET });
    expect((await call(h, "GET", "/me", { token: mfaTyped })).status).toBe(401);
    const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from('{"sub":"x","sid":"y","typ":"access"}').toString("base64url")}.`;
    expect((await call(h, "GET", "/me", { token: unsigned })).status).toBe(401);
  });
});

describe("refresh + logout", () => {
  it("rotates the refresh token and issues a new access token", async () => {
    const r = await register(h);
    const ref = await call(h, "POST", "/auth/refresh", { cookie: r.cookie });
    expect(ref.status).toBe(200);
    expect(ref.body.accessToken).toBeTruthy();
    expect(ref.cookies.rt?.value).toBeTruthy();
    expect(ref.cookies.rt!.value).not.toBe(r.cookie);
    expect((await call(h, "GET", "/me", { token: ref.body.accessToken })).status).toBe(200);
  });

  it("treats reuse of a rotated token as theft: the whole session dies", async () => {
    const r = await register(h);
    const next = await call(h, "POST", "/auth/refresh", { cookie: r.cookie });
    // Move the rotation outside the multi-tab grace window.
    await h.owner.query(`UPDATE refresh_tokens SET revoked_at = now() - interval '1 minute' WHERE revoked_at IS NOT NULL AND user_id = $1`, [r.body.user.id]);
    const replay = await call(h, "POST", "/auth/refresh", { cookie: r.cookie });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("SESSION_REVOKED");
    expect(replay.cookies.rt?.raw).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i);
    expect((await call(h, "POST", "/auth/refresh", { cookie: next.cookies.rt!.value })).status).toBe(401);
    expect((await call(h, "GET", "/me", { token: next.body.accessToken })).status).toBe(401);
  });

  it("parallel refreshes from two tabs: one wins, the others get a retryable 409, the session survives", async () => {
    const r = await register(h);
    const rs = await Promise.all(Array.from({ length: 4 }, () => call(h, "POST", "/auth/refresh", { cookie: r.cookie })));
    const ok = rs.filter((x) => x.status === 200);
    expect(ok).toHaveLength(1);
    expect(rs.filter((x) => x.status === 409).every((x) => x.body.error.code === "REFRESH_RACE")).toBe(true);
    expect((await call(h, "POST", "/auth/refresh", { cookie: ok[0]!.cookies.rt!.value })).status).toBe(200);
  });

  it("refuses without a cookie, with a garbage cookie, or from a foreign origin", async () => {
    const r = await register(h);
    expect((await call(h, "POST", "/auth/refresh")).body.error.code).toBe("SESSION_EXPIRED");
    expect((await call(h, "POST", "/auth/refresh", { cookie: "garbage" })).status).toBe(401);
    const evil = await call(h, "POST", "/auth/refresh", { cookie: r.cookie, origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe("BAD_ORIGIN");
    // The cookie is still good after the refused attempt.
    expect((await call(h, "POST", "/auth/refresh", { cookie: r.cookie })).status).toBe(200);
  });

  it("expired refresh tokens are refused", async () => {
    const r = await register(h);
    await h.owner.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [r.body.user.id]);
    expect((await call(h, "POST", "/auth/refresh", { cookie: r.cookie })).body.error.code).toBe("SESSION_EXPIRED");
  });

  it("logout clears the cookie, kills refresh, and stops the access token at once", async () => {
    const r = await register(h);
    const out = await call(h, "POST", "/auth/logout", { cookie: r.cookie });
    expect(out.status).toBe(204);
    expect(out.cookies.rt?.raw).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i);
    expect((await call(h, "POST", "/auth/refresh", { cookie: r.cookie })).status).toBe(401);
    expect((await call(h, "GET", "/me", { token: r.token })).status).toBe(401);
    // Logging out twice (or with no cookie) is harmless.
    expect((await call(h, "POST", "/auth/logout", { cookie: r.cookie })).status).toBe(204);
    expect((await call(h, "POST", "/auth/logout")).status).toBe(204);
  });

  it("refresh can pick the salon; an unknown salon falls back to the user's own", async () => {
    const r = await register(h);
    const ok = await call(h, "POST", "/auth/refresh", { cookie: r.cookie, body: { tenantId: r.body.tenant.id } });
    expect(ok.body.tenant.id).toBe(r.body.tenant.id);
    const other = await call(h, "POST", "/auth/refresh", { cookie: ok.cookies.rt!.value, body: { tenantId: "0b6f1a52-6f0e-4c39-9a51-1f0a8c0e0001" } });
    expect(other.status).toBe(200);
    expect(other.body.tenant.id).toBe(r.body.tenant.id);
  });
});

describe("email verification", () => {
  it("verifies once with the mailed link; the link can't be reused", async () => {
    const r = await register(h);
    const mail = await waitForMail(h, r.email, "verify_email");
    const token = tokenFromLink(mail.link);
    expect((await call(h, "POST", "/auth/verify-email", { body: { token } })).status).toBe(204);
    expect((await call(h, "GET", "/me", { token: r.token })).body.user.emailVerified).toBe(true);
    const again = await call(h, "POST", "/auth/verify-email", { body: { token } });
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe("INVALID_TOKEN");
  });

  it("rejects made-up and expired tokens", async () => {
    expect((await call(h, "POST", "/auth/verify-email", { body: { token: "x".repeat(43) } })).body.error.code).toBe("INVALID_TOKEN");
    expect((await call(h, "POST", "/auth/verify-email", { body: { token: "short" } })).status).toBe(400);
    const r = await register(h);
    const mail = await waitForMail(h, r.email, "verify_email");
    await h.owner.query(`UPDATE auth_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [r.body.user.id]);
    expect((await call(h, "POST", "/auth/verify-email", { body: { token: tokenFromLink(mail.link) } })).body.error.code).toBe("INVALID_TOKEN");
  });

  it("resend issues a new link (old one stops working) and is rate limited", async () => {
    const r = await register(h);
    const first = await waitForMail(h, r.email, "verify_email");
    expect((await call(h, "POST", "/auth/verify-email/resend", { token: r.token })).status).toBe(204);
    const second = await waitForMail(h, r.email, "verify_email", first.link);
    expect((await call(h, "POST", "/auth/verify-email", { body: { token: tokenFromLink(second.link) } })).status).toBe(204);
    expect((await call(h, "POST", "/auth/verify-email", { body: { token: tokenFromLink(first.link) } })).status).toBe(400);
    for (let i = 0; i < 4; i++) await call(h, "POST", "/auth/verify-email/resend", { token: r.token });
    expect((await call(h, "POST", "/auth/verify-email/resend", { token: r.token })).status).toBe(429);
  });
});

describe("forgot + reset password", () => {
  it("answers 204 for unknown emails and sends nothing", async () => {
    const ghost = uniqueEmail("ghost");
    expect((await call(h, "POST", "/auth/forgot", { body: { email: ghost }, ip: freshIp() })).status).toBe(204);
    await new Promise((r) => setTimeout(r, 100));
    expect((await call(h, "GET", `/dev/mail?to=${ghost}`)).body.data).toEqual([]);
  });

  it("resets once, signs out every device, verifies the email, and the old password stops working", async () => {
    const r = await register(h);
    const other = await login(h, r.email);
    expect((await call(h, "POST", "/auth/forgot", { body: { email: r.email }, ip: freshIp() })).status).toBe(204);
    const mail = await waitForMail(h, r.email, "reset_password");
    const token = tokenFromLink(mail.link);
    expect((await call(h, "POST", "/auth/reset", { body: { token, password: "a brand new password" } })).status).toBe(204);
    expect((await login(h, r.email)).status).toBe(401);
    const fresh = await login(h, r.email, "a brand new password");
    expect(fresh.status).toBe(200);
    expect(fresh.body.user.emailVerified).toBe(true);
    expect((await call(h, "POST", "/auth/refresh", { cookie: other.cookie })).status).toBe(401);
    expect((await call(h, "GET", "/me", { token: other.token })).status).toBe(401);
    expect((await call(h, "POST", "/auth/reset", { body: { token, password: "another password 1" } })).body.error.code).toBe("INVALID_TOKEN");
  });

  it("applies the password policy on reset and limits reset mails per address", async () => {
    const r = await register(h);
    await call(h, "POST", "/auth/forgot", { body: { email: r.email }, ip: freshIp() });
    const mail = await waitForMail(h, r.email, "reset_password");
    expect((await call(h, "POST", "/auth/reset", { body: { token: tokenFromLink(mail.link), password: "short" } })).status).toBe(400);
    for (let i = 0; i < 5; i++) await call(h, "POST", "/auth/forgot", { body: { email: r.email }, ip: freshIp() });
    await new Promise((res) => setTimeout(res, 150));
    const all = await call(h, "GET", `/dev/mail?to=${r.email}&kind=reset_password`);
    expect(all.body.data.length).toBeLessThanOrEqual(3);
  });
});

describe("two-factor sign-in (TOTP)", () => {
  it("setup → enable → login asks for a code → code works once → disable", async () => {
    const r = await register(h);
    const setup = await call(h, "POST", "/auth/2fa/setup", { token: r.token });
    expect(setup.status).toBe(200);
    expect(setup.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    const secret = setup.body.secret as string;
    const used = new Set<number>();
    expect((await call(h, "POST", "/auth/2fa/enable", { token: r.token, body: { code: "000000" } })).body.error.code).toBe("INVALID_CODE");
    expect((await call(h, "POST", "/auth/2fa/enable", { token: r.token, body: { code: freshCode(secret, used) } })).status).toBe(204);
    expect((await call(h, "POST", "/auth/2fa/setup", { token: r.token })).body.error.code).toBe("MFA_ALREADY_ON");

    const step1 = await login(h, r.email);
    expect(step1.body).toEqual({ mfaRequired: true, mfaToken: expect.any(String) });
    expect(step1.cookies.rt).toBeUndefined();
    const wrong = await call(h, "POST", "/auth/2fa/verify", { body: { mfaToken: step1.body.mfaToken, code: "123456" } });
    expect(wrong.status).toBe(401);
    const code = freshCode(secret, used);
    const ok = await call(h, "POST", "/auth/2fa/verify", { body: { mfaToken: step1.body.mfaToken, code } });
    expect(ok.status).toBe(200);
    expect(ok.body.user.totpEnabled).toBe(true);
    expect(ok.cookies.rt?.value).toBeTruthy();
    const replay = await call(h, "POST", "/auth/2fa/verify", { body: { mfaToken: step1.body.mfaToken, code } });
    expect(replay.status).toBe(401);

    expect((await call(h, "POST", "/auth/2fa/verify", { body: { mfaToken: "x".repeat(40), code } })).body.error.code).toBe("MFA_EXPIRED");
    const disableCode = freshCode(secret, used);
    expect((await call(h, "POST", "/auth/2fa/disable", { token: ok.body.accessToken, body: { code: disableCode } })).status).toBe(204);
    expect((await login(h, r.email)).body.accessToken).toBeTruthy();
  });

  it("locks the code step after 5 wrong codes", async () => {
    const r = await register(h);
    const setup = await call(h, "POST", "/auth/2fa/setup", { token: r.token });
    await call(h, "POST", "/auth/2fa/enable", { token: r.token, body: { code: totp(setup.body.secret) } });
    const step1 = await login(h, r.email);
    for (let i = 0; i < 5; i++) await call(h, "POST", "/auth/2fa/verify", { body: { mfaToken: step1.body.mfaToken, code: "000001" } });
    const locked = await call(h, "POST", "/auth/2fa/verify", { body: { mfaToken: step1.body.mfaToken, code: totp(setup.body.secret) } });
    expect(locked.status).toBe(429);
  });

  it("the stored secret is encrypted", async () => {
    const r = await register(h);
    const setup = await call(h, "POST", "/auth/2fa/setup", { token: r.token });
    await call(h, "POST", "/auth/2fa/enable", { token: r.token, body: { code: totp(setup.body.secret) } });
    const row = await h.owner.query(`SELECT totp_secret_enc FROM users WHERE email = $1`, [r.email]);
    expect(row.rows[0].totp_secret_enc).toBeTruthy();
    expect(row.rows[0].totp_secret_enc).not.toContain(setup.body.secret);
  });
});

describe("device sessions", () => {
  it("lists sessions, marks the current one, revokes others; foreign ids are 404", async () => {
    const r = await register(h);
    const phone = await login(h, r.email);
    const list = await call(h, "GET", "/auth/sessions", { token: r.token });
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    const phoneSession = list.body.data.find((s: { current: boolean }) => !s.current);
    expect((await call(h, "DELETE", `/auth/sessions/${phoneSession.id}`, { token: r.token })).status).toBe(204);
    expect((await call(h, "GET", "/me", { token: phone.token })).status).toBe(401);
    expect((await call(h, "POST", "/auth/refresh", { cookie: phone.cookie })).status).toBe(401);

    const stranger = await register(h);
    const theirs = (await call(h, "GET", "/auth/sessions", { token: stranger.token })).body.data[0].id;
    expect((await call(h, "DELETE", `/auth/sessions/${theirs}`, { token: r.token })).status).toBe(404);
    expect((await call(h, "GET", "/me", { token: stranger.token })).status).toBe(200);
    expect((await call(h, "DELETE", `/auth/sessions/not-a-uuid`, { token: r.token })).status).toBe(400);
  });

  it("sign out everywhere else keeps this device", async () => {
    const r = await register(h);
    const a = await login(h, r.email);
    const b = await login(h, r.email);
    const res = await call(h, "DELETE", "/auth/sessions", { token: r.token });
    expect(res.body.revoked).toBe(2);
    expect((await call(h, "GET", "/me", { token: a.token })).status).toBe(401);
    expect((await call(h, "GET", "/me", { token: b.token })).status).toBe(401);
    expect((await call(h, "GET", "/me", { token: r.token })).status).toBe(200);
  });
});
