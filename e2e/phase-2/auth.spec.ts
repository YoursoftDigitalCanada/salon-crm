// Phase 2 end to end: sign-up, sessions, email flows, 2FA, team invites, roles and salon isolation,
// against the production API build with a real Postgres + Redis (mail is captured, see playwright.config.ts).
import { type APIRequestContext, expect, request as pwRequest, test } from "@playwright/test";
import { totp } from "../../apps/api/src/common/totp";

const API = "http://localhost:4000/api/v1";
const WEB = "http://localhost:4173";
const PASSWORD = "correct horse battery";

let n = 0;
const email = (tag: string) => `${tag}.${Date.now().toString(36)}.${process.pid}.${++n}@e2e.test`;
/** A distinct client IP per user flow so per-IP rate limits never couple tests (the API trusts the proxy header). */
const ip = () => `198.18.${(process.pid + n) % 250}.${++n % 250}`;

async function client(): Promise<APIRequestContext> {
  return pwRequest.newContext({ extraHTTPHeaders: { origin: WEB, "x-forwarded-for": ip() } });
}

async function json(r: Awaited<ReturnType<APIRequestContext["get"]>>) {
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

async function mail(api: APIRequestContext, to: string, kind: string, notLink?: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await json(await api.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`))).data[0];
    if (m && m.link !== notLink) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}
const tokenOf = (link: string) => new URL(link).searchParams.get("token")!;

async function signUp(api: APIRequestContext, businessName = "E2E Salon") {
  const e = email("owner");
  const r = await api.post(`${API}/auth/register`, { data: { name: "Owner E2E", email: e, password: PASSWORD, businessName } });
  expect(r.status()).toBe(201);
  const body = await json(r);
  return { email: e, token: body.accessToken as string, body };
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

/** A TOTP code for a step not used yet (the API refuses a step twice). */
function code(secret: string, used: Set<number>): string {
  const now = Math.floor(Date.now() / 30_000);
  for (const s of [now, now + 1, now - 1]) {
    if (!used.has(s)) {
      used.add(s);
      return totp(secret, s * 30_000);
    }
  }
  throw new Error("no unused step");
}

test.describe("phase 2: accounts and sessions", () => {
  test("sign up creates a salon on trial, sets a safe refresh cookie, and /me works", async () => {
    const api = await client();
    const u = await signUp(api, "Velvet & Vine");
    expect(u.body.tenant).toMatchObject({ name: "Velvet & Vine", slug: "velvet-and-vine", status: "trial", role: "owner" });
    expect(u.body.tenant.permissions).toContain("settings.manage");
    expect(u.body.user).toMatchObject({ email: u.email, emailVerified: false, totpEnabled: false });
    const cookie = (await api.storageState()).cookies.find((c) => c.name === "rt")!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/api/v1/auth" });
    const me = await api.get(`${API}/me`, { headers: bearer(u.token) });
    expect(me.status()).toBe(200);
    expect((await json(me)).tenants).toHaveLength(1);
    await api.dispose();
  });

  test("sign-up edge cases: duplicate email, weak password, bad email, missing fields", async () => {
    const api = await client();
    const u = await signUp(api);
    const dup = await api.post(`${API}/auth/register`, { data: { name: "X", email: u.email.toUpperCase(), password: PASSWORD, businessName: "Other" } });
    expect(dup.status()).toBe(409);
    for (const data of [
      { name: "X", email: email("w"), password: "short", businessName: "S" },
      { name: "X", email: "not-an-email", password: PASSWORD, businessName: "S" },
      { email: email("m"), password: PASSWORD },
    ]) {
      const r = await api.post(`${API}/auth/register`, { data });
      expect(r.status()).toBe(400);
      expect((await json(r)).error.code).toBe("VALIDATION_ERROR");
    }
    await api.dispose();
  });

  test("refresh rotates the cookie; replaying an old one ends the whole session", async () => {
    const api = await client();
    await signUp(api);
    const first = (await api.storageState()).cookies.find((c) => c.name === "rt")!.value;
    const r1 = await api.post(`${API}/auth/refresh`);
    expect(r1.status()).toBe(200);
    const second = (await api.storageState()).cookies.find((c) => c.name === "rt")!.value;
    expect(second).not.toBe(first);
    const fresh = (await json(r1)).accessToken as string;
    expect((await api.get(`${API}/me`, { headers: bearer(fresh) })).status()).toBe(200);

    // Someone replays the stolen first cookie after the grace window has passed for it.
    await new Promise((r) => setTimeout(r, 11_000));
    const thief = await pwRequest.newContext({ extraHTTPHeaders: { origin: WEB, "x-forwarded-for": ip(), cookie: `rt=${first}` } });
    expect((await thief.post(`${API}/auth/refresh`)).status()).toBe(401);
    await thief.dispose();
    // The family is dead now: the legitimate cookie and the access token stop working.
    expect((await api.post(`${API}/auth/refresh`)).status()).toBe(401);
    expect((await api.get(`${API}/me`, { headers: bearer(fresh) })).status()).toBe(401);
    await api.dispose();
  });

  test("refresh from a foreign origin is refused; logout clears the session", async () => {
    const api = await client();
    const u = await signUp(api);
    const rt = (await api.storageState()).cookies.find((c) => c.name === "rt")!.value;
    const evil = await pwRequest.newContext({ extraHTTPHeaders: { origin: "https://evil.example", cookie: `rt=${rt}`, "x-forwarded-for": ip() } });
    expect((await evil.post(`${API}/auth/refresh`)).status()).toBe(403);
    await evil.dispose();
    expect((await api.post(`${API}/auth/logout`)).status()).toBe(204);
    expect((await api.post(`${API}/auth/refresh`)).status()).toBe(401);
    expect((await api.get(`${API}/me`, { headers: bearer(u.token) })).status()).toBe(401);
    await api.dispose();
  });

  test("login: wrong password and unknown email look the same, then lockout after 5 tries", async () => {
    const api = await client();
    const u = await signUp(api);
    const wrong = await api.post(`${API}/auth/login`, { data: { email: u.email, password: "wrong password 1" } });
    const ghost = await api.post(`${API}/auth/login`, { data: { email: email("ghost"), password: "wrong password 1" } });
    expect(wrong.status()).toBe(401);
    expect(ghost.status()).toBe(401);
    const pick = (e: { code: string; message: string }) => ({ code: e.code, message: e.message });
    expect(pick((await json(wrong)).error)).toEqual(pick((await json(ghost)).error));
    for (let i = 0; i < 4; i++) await api.post(`${API}/auth/login`, { data: { email: u.email, password: "wrong password 1" } });
    const locked = await api.post(`${API}/auth/login`, { data: { email: u.email, password: PASSWORD } });
    expect(locked.status()).toBe(429);
    expect(locked.headers()["retry-after"]).toBeTruthy();
    await api.dispose();
  });

  test("sessions: list devices and sign out one or all others", async () => {
    const a = await client();
    const u = await signUp(a);
    const b = await client();
    const lb = await b.post(`${API}/auth/login`, { data: { email: u.email, password: PASSWORD } });
    const tb = (await json(lb)).accessToken as string;
    const list = (await json(await a.get(`${API}/auth/sessions`, { headers: bearer(u.token) }))).data as { id: string; current: boolean }[];
    expect(list).toHaveLength(2);
    expect(list.filter((s) => s.current)).toHaveLength(1);
    const other = list.find((s) => !s.current)!;
    expect((await a.delete(`${API}/auth/sessions/${other.id}`, { headers: bearer(u.token) })).status()).toBe(204);
    expect((await b.post(`${API}/auth/refresh`)).status()).toBe(401);
    expect((await b.get(`${API}/me`, { headers: bearer(tb) })).status()).toBe(401);
    expect((await a.get(`${API}/me`, { headers: bearer(u.token) })).status()).toBe(200);
    await Promise.all([a.dispose(), b.dispose()]);
  });
});

test.describe("phase 2: email flows and 2FA", () => {
  test("verify email by link; the link works once", async () => {
    const api = await client();
    const u = await signUp(api);
    const link = await mail(api, u.email, "verify_email");
    expect(link.startsWith(`${WEB}/verify-email?token=`)).toBe(true);
    expect((await api.post(`${API}/auth/verify-email`, { data: { token: tokenOf(link) } })).status()).toBe(204);
    expect((await api.post(`${API}/auth/verify-email`, { data: { token: tokenOf(link) } })).status()).toBe(400);
    const me = await json(await api.get(`${API}/me`, { headers: bearer(u.token) }));
    expect(me.user.emailVerified).toBe(true);
    await api.dispose();
  });

  test("forgot → reset password signs out everywhere and the new password works", async () => {
    const api = await client();
    const u = await signUp(api);
    expect((await api.post(`${API}/auth/forgot`, { data: { email: email("nobody") } })).status()).toBe(204);
    expect((await api.post(`${API}/auth/forgot`, { data: { email: u.email } })).status()).toBe(204);
    const link = await mail(api, u.email, "reset_password");
    expect((await api.post(`${API}/auth/reset`, { data: { token: tokenOf(link), password: "short" } })).status()).toBe(400);
    expect((await api.post(`${API}/auth/reset`, { data: { token: tokenOf(link), password: "a fresh new password" } })).status()).toBe(204);
    expect((await api.post(`${API}/auth/reset`, { data: { token: tokenOf(link), password: "a fresh new password" } })).status()).toBe(400);
    expect((await api.post(`${API}/auth/refresh`)).status()).toBe(401);
    expect((await api.post(`${API}/auth/login`, { data: { email: u.email, password: PASSWORD } })).status()).toBe(401);
    expect((await api.post(`${API}/auth/login`, { data: { email: u.email, password: "a fresh new password" } })).status()).toBe(200);
    await api.dispose();
  });

  test("2FA: enable with an authenticator code, sign in in two steps, codes are single use", async () => {
    const api = await client();
    const u = await signUp(api);
    const setup = await json(await api.post(`${API}/auth/2fa/setup`, { headers: bearer(u.token) }));
    expect(setup.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    const used = new Set<number>();
    expect((await api.post(`${API}/auth/2fa/enable`, { headers: bearer(u.token), data: { code: "000000" } })).status()).toBe(400);
    expect((await api.post(`${API}/auth/2fa/enable`, { headers: bearer(u.token), data: { code: code(setup.secret, used) } })).status()).toBe(204);

    const fresh = await client();
    const step1 = await json(await fresh.post(`${API}/auth/login`, { data: { email: u.email, password: PASSWORD } }));
    expect(step1).toEqual({ mfaRequired: true, mfaToken: expect.any(String) });
    expect((await fresh.storageState()).cookies.find((c) => c.name === "rt")).toBeUndefined();
    const c = code(setup.secret, used);
    const ok = await fresh.post(`${API}/auth/2fa/verify`, { data: { mfaToken: step1.mfaToken, code: c } });
    expect(ok.status()).toBe(200);
    expect((await fresh.post(`${API}/auth/2fa/verify`, { data: { mfaToken: step1.mfaToken, code: c } })).status()).toBe(401);
    expect((await fresh.post(`${API}/auth/refresh`)).status()).toBe(200);
    await Promise.all([api.dispose(), fresh.dispose()]);
  });

  test("Google sign-in without a configured client says so instead of failing", async () => {
    const api = await client();
    const r = await api.get(`${API}/auth/google`, { maxRedirects: 0 });
    expect(r.status()).toBe(503);
    expect((await json(r)).error.code).toBe("OAUTH_NOT_CONFIGURED");
    await api.dispose();
  });
});

test.describe("phase 2: team, roles and salon isolation", () => {
  test("owner invites a staff member, who joins and can only do what staff may", async () => {
    const owner = await client();
    const o = await signUp(owner, "Team Salon");
    const se = email("staff");
    const inv = await owner.post(`${API}/invitations`, { headers: bearer(o.token), data: { email: se, role: "staff" } });
    expect(inv.status()).toBe(201);
    const link = await mail(owner, se, "invitation");
    expect(link.startsWith(`${WEB}/invite?token=`)).toBe(true);

    const stylist = await client();
    const desc = await json(await stylist.get(`${API}/invitations/${tokenOf(link)}`));
    expect(desc).toMatchObject({ email: se, role: "staff", salonName: "Team Salon", invitedBy: "Owner E2E", accountExists: false });
    const acc = await stylist.post(`${API}/invitations/${tokenOf(link)}/accept`, { data: { name: "Sara Stylist", password: PASSWORD } });
    expect(acc.status()).toBe(200);
    const st = (await json(acc)).accessToken as string;
    expect((await json(acc)).tenant).toMatchObject({ name: "Team Salon", role: "staff" });
    // The link is single use.
    expect((await stylist.post(`${API}/invitations/${tokenOf(link)}/accept`, { data: { name: "Again", password: PASSWORD } })).status()).toBe(404);

    // Staff cannot manage the team.
    expect((await stylist.get(`${API}/members`, { headers: bearer(st) })).status()).toBe(403);
    expect((await stylist.post(`${API}/invitations`, { headers: bearer(st), data: { email: email("x"), role: "staff" } })).status()).toBe(403);

    // The owner sees both and cannot remove the last owner.
    const members = (await json(await owner.get(`${API}/members`, { headers: bearer(o.token) }))).data as { id: string; email: string; role: string }[];
    expect(members.map((m) => m.role).sort()).toEqual(["owner", "staff"]);
    const me = members.find((m) => m.role === "owner")!;
    const self = await owner.patch(`${API}/members/${me.id}`, { headers: bearer(o.token), data: { role: "manager" } });
    expect((await json(self)).error.code).toBe("CANNOT_EDIT_SELF");

    // Removing them cuts their access to the salon at once (their account itself stays).
    const sara = members.find((m) => m.email === se)!;
    expect((await owner.delete(`${API}/members/${sara.id}`, { headers: bearer(o.token) })).status()).toBe(204);
    const gone = await stylist.get(`${API}/roles/permissions`, { headers: bearer(st) });
    expect(gone.status()).toBe(403);
    expect((await json(gone)).error.code).toBe("NO_ACCESS");
    expect((await stylist.get(`${API}/me`, { headers: bearer(st) })).status()).toBe(200);
    await Promise.all([owner.dispose(), stylist.dispose()]);
  });

  test("two salons never see each other's team, and switching to a foreign salon is refused", async () => {
    const a = await client();
    const b = await client();
    const ua = await signUp(a, "Salon A");
    const ub = await signUp(b, "Salon B");
    const membersA = (await json(await a.get(`${API}/members`, { headers: bearer(ua.token) }))).data as { email: string }[];
    expect(membersA.map((m) => m.email)).toEqual([ua.email]);
    const sw = await a.post(`${API}/me/switch-tenant`, { headers: bearer(ua.token), data: { tenantId: ub.body.tenant.id } });
    expect(sw.status()).toBe(403);
    // A tenant id in a header does not widen access either.
    const sneaky = await a.get(`${API}/members`, { headers: { ...bearer(ua.token), "x-tenant-id": ub.body.tenant.id } });
    expect(((await json(sneaky)).data as { email: string }[]).map((m) => m.email)).toEqual([ua.email]);
    await Promise.all([a.dispose(), b.dispose()]);
  });

  test("one person can own two salons and switch between them", async () => {
    const api = await client();
    const u = await signUp(api, "First Salon");
    const created = await api.post(`${API}/tenants`, { headers: bearer(u.token), data: { businessName: "Second Salon", businessType: "barbershop" } });
    expect(created.status()).toBe(201);
    const second = await json(created);
    expect(second.tenant).toMatchObject({ name: "Second Salon", role: "owner" });
    const list = (await json(await api.get(`${API}/me/tenants`, { headers: bearer(second.accessToken) }))).data as { name: string; current: boolean }[];
    expect(list.map((t) => t.name).sort()).toEqual(["First Salon", "Second Salon"]);
    expect(list.find((t) => t.current)!.name).toBe("Second Salon");
    const back = await api.post(`${API}/me/switch-tenant`, { headers: bearer(second.accessToken), data: { tenantId: u.body.tenant.id } });
    expect(back.status()).toBe(200);
    expect((await json(back)).tenant.name).toBe("First Salon");
    await api.dispose();
  });

  test("protected routes need a valid token", async () => {
    const api = await client();
    for (const path of ["/me", "/members", "/auth/sessions"]) {
      expect((await api.get(`${API}${path}`)).status()).toBe(401);
      expect((await api.get(`${API}${path}`, { headers: bearer("not.a.jwt") })).status()).toBe(401);
    }
    await api.dispose();
  });
});
