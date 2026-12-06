// "Sign in with Google" against a local fake of Google's OAuth endpoints (no Google account needed).
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { call, type Harness, openHarness, ORIGIN, register, uniqueEmail } from "./support";

interface FakeProfile {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

/** code -> { profile, challenge seen at authorize time is checked against the verifier } */
const codes = new Map<string, FakeProfile>();
let lastTokenRequest: URLSearchParams | null = null;
let fake: Server;
let base = "";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}

beforeAll(async () => {
  fake = createServer((req, res) => {
    void (async () => {
      if (req.url === "/token" && req.method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        lastTokenRequest = form;
        const code = form.get("code") ?? "";
        if (!codes.has(code) || form.get("client_secret") !== "fake-secret" || !form.get("code_verifier")) {
          res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: `at-${code}`, token_type: "Bearer" }));
        return;
      }
      if (req.url === "/userinfo") {
        const code = (req.headers.authorization ?? "").replace("Bearer at-", "");
        const p = codes.get(code);
        if (!p) return void res.writeHead(401).end();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(p));
        return;
      }
      res.writeHead(404).end();
    })();
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => fake.close(() => r())));

describe("Google sign-in, not configured", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(() => h.close());

  it("start is 503 OAUTH_NOT_CONFIGURED", async () => {
    const r = await call(h, "GET", "/auth/google");
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("OAUTH_NOT_CONFIGURED");
  });
});

describe("Google sign-in (fake provider)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({
      GOOGLE_CLIENT_ID: "fake-client",
      GOOGLE_CLIENT_SECRET: "fake-secret",
      GOOGLE_AUTH_URL: `${base}/authorize`,
      GOOGLE_TOKEN_URL: `${base}/token`,
      GOOGLE_USERINFO_URL: `${base}/userinfo`,
    });
  });
  afterAll(() => h.close());

  async function start(returnTo?: string) {
    const r = await call(h, "GET", `/auth/google${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`);
    expect(r.status).toBe(302);
    const loc = new URL(String(r.headers.location));
    return loc;
  }

  async function finish(state: string, profile: FakeProfile | null, code = `c-${Math.random().toString(36).slice(2)}`) {
    if (profile) codes.set(code, profile);
    const r = await call(h, "GET", `/auth/google/callback?code=${code}&state=${state}`);
    return { ...r, location: new URL(String(r.headers.location)) };
  }

  it("redirects to Google with PKCE (S256), state and our callback", async () => {
    const loc = await start("/calendar");
    expect(`${loc.origin}${loc.pathname}`).toBe(`${base}/authorize`);
    expect(loc.searchParams.get("client_id")).toBe("fake-client");
    expect(loc.searchParams.get("redirect_uri")).toBe("http://api.test/api/v1/auth/google/callback");
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get("scope")).toBe("openid email profile");
    expect(loc.searchParams.get("state")!.length).toBeGreaterThan(20);
  });

  it("new user: account created (email verified, no salon yet), cookie set, sent to the web callback", async () => {
    const loc = await start("/calendar");
    const email = uniqueEmail("google");
    const r = await finish(loc.searchParams.get("state")!, { sub: `g-${Date.now()}`, email, email_verified: true, name: "Gita G" });
    expect(r.location.origin + r.location.pathname).toBe(`${ORIGIN}/auth/callback`);
    expect(r.location.searchParams.get("returnTo")).toBe("/calendar");
    expect(r.location.searchParams.get("new")).toBe("1");
    // PKCE: the verifier sent to the token endpoint matches the challenge sent to authorize.
    const verifier = lastTokenRequest!.get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(loc.searchParams.get("code_challenge"));
    const ref = await call(h, "POST", "/auth/refresh", { cookie: r.cookies.rt!.value });
    expect(ref.status).toBe(200);
    expect(ref.body.user).toMatchObject({ email, name: "Gita G", emailVerified: true });
    expect(ref.body.tenant).toBeNull();
  });

  it("same Google account next time signs into the same user", async () => {
    const sub = `g-same-${Date.now()}`;
    const email = uniqueEmail("gsame");
    const a = await finish((await start()).searchParams.get("state")!, { sub, email, email_verified: true });
    const b = await finish((await start()).searchParams.get("state")!, { sub, email: "changed@elsewhere.test", email_verified: true });
    const ua = (await call(h, "POST", "/auth/refresh", { cookie: a.cookies.rt!.value })).body.user.id;
    const ub = (await call(h, "POST", "/auth/refresh", { cookie: b.cookies.rt!.value })).body.user.id;
    expect(ua).toBe(ub);
    expect(b.location.searchParams.get("new")).toBeNull();
  });

  it("links to an existing password account with the same verified email", async () => {
    const existing = await register(h);
    const r = await finish((await start()).searchParams.get("state")!, { sub: `g-link-${Date.now()}`, email: existing.email.toUpperCase(), email_verified: true });
    const s = await call(h, "POST", "/auth/refresh", { cookie: r.cookies.rt!.value });
    expect(s.body.user.id).toBe(existing.body.user.id);
    expect(s.body.tenant.id).toBe(existing.body.tenant.id);
  });

  it("refuses unverified Google emails, reused state, missing code and Google errors", async () => {
    const unverified = await finish((await start()).searchParams.get("state")!, { sub: `g-u-${Date.now()}`, email: uniqueEmail("u"), email_verified: false });
    expect(unverified.location.pathname).toBe("/login");
    expect(unverified.location.searchParams.get("error")).toBe("OAUTH_EMAIL_UNVERIFIED");
    expect(unverified.cookies.rt).toBeUndefined();

    const loc = await start();
    const state = loc.searchParams.get("state")!;
    const ok = await finish(state, { sub: `g-s-${Date.now()}`, email: uniqueEmail("s"), email_verified: true });
    expect(ok.location.pathname).toBe("/auth/callback");
    const replay = await finish(state, { sub: `g-s2-${Date.now()}`, email: uniqueEmail("s2"), email_verified: true });
    expect(replay.location.searchParams.get("error")).toBe("OAUTH_STATE");

    const forged = await finish("made-up-state", { sub: "x", email: uniqueEmail("f"), email_verified: true });
    expect(forged.location.searchParams.get("error")).toBe("OAUTH_STATE");

    const noCode = await call(h, "GET", `/auth/google/callback?state=${(await start()).searchParams.get("state")}`);
    expect(new URL(String(noCode.headers.location)).searchParams.get("error")).toBe("OAUTH_FAILED");

    const badGrant = await finish((await start()).searchParams.get("state")!, null, "unknown-code");
    expect(badGrant.location.searchParams.get("error")).toBe("OAUTH_FAILED");
  });

  it("ignores open-redirect attempts in returnTo", async () => {
    for (const evil of ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)"]) {
      const loc = await start(evil);
      const r = await finish(loc.searchParams.get("state")!, { sub: `g-r-${Math.random()}`, email: uniqueEmail("r"), email_verified: true });
      expect(r.location.origin).toBe(ORIGIN);
      expect(r.location.searchParams.get("returnTo")).toBe("/");
    }
  });
});
