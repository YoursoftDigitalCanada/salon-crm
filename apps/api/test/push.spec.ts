// Phase 14 web push routes (PLAN.md §6 `/push/subscribe`): the VAPID public key (only when push is set up), a device
// subscribing with PushSubscription.toJSON() (https endpoints only, keys checked, the user agent kept), an endpoint
// another person had moving to whoever subscribes now, unsubscribing only one's own, and a test notification that goes
// through the notifier (bell + push.send).
import { createECDH, randomBytes } from "node:crypto";
import { NotifyUserService } from "../src/modules/notify-user/notify-user.service";
import { call, freshIp, type Harness, login, openHarness, register, tokenFromLink, waitForMail } from "./support";

const VAPID = {
  VAPID_PUBLIC_KEY: "BKp7r2vS8Ue2mZ7bQxPZ3tY3mK0b9hJ6fQ2yP9n8gC1xZ5w4vT3uS2rQ1pO0nM9lK8jI7hG6fE5dC4bA3zY2xW1v0",
  VAPID_PRIVATE_KEY: "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c",
  VAPID_SUBJECT: "mailto:ops@salon.test",
};

let h: Harness;
let off: Harness;
beforeAll(async () => {
  h = await openHarness(VAPID);
  off = await openHarness();
});
afterAll(async () => {
  await Promise.all([h.close(), off.close()]);
});

const q = async (sql: string, args: unknown[] = []) => (await h.owner.query(sql, args)).rows;
/** A browser's subscription: a real P-256 public key (65 bytes) and a 16-byte auth secret, base64url. */
function device(host = "fcm.googleapis.com") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: `https://${host}/fcm/send/${randomBytes(12).toString("hex")}`,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
    expirationTime: null,
  };
}
const subscribe = (token: string, body: unknown, ua = "Mozilla/5.0 (Test) Chrome/130") => call(h, "POST", "/push/subscribe", { token, body, headers: { "user-agent": ua } });

describe("GET /push/key", () => {
  it("gives the VAPID public key when push is set up; 404 PUSH_OFF when it isn't; 401 signed out", async () => {
    const o = await register(h);
    expect((await call(h, "GET", "/push/key", { token: o.token })).body).toEqual({ publicKey: VAPID.VAPID_PUBLIC_KEY });
    const r = await call(off, "GET", "/push/key", { token: (await register(off)).token });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe("PUSH_OFF");
    expect((await call(h, "GET", "/push/key")).status).toBe(401);
  });
});

describe("POST /push/subscribe", () => {
  it("keeps the device for the person (any salon), with its user agent and expiry", async () => {
    const o = await register(h);
    const d = { ...device(), expirationTime: Date.parse("2031-01-01T00:00:00Z") };
    const r = await subscribe(o.token, d, "Mozilla/5.0 (iPhone) Safari/605");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: expect.any(String), devices: 1 });
    const [row] = await q("SELECT s.endpoint, s.keys, s.user_agent, s.expires_at, u.email FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE s.id = $1", [r.body.id]);
    expect(row).toEqual({ endpoint: d.endpoint, keys: d.keys, user_agent: "Mozilla/5.0 (iPhone) Safari/605", expires_at: new Date("2031-01-01T00:00:00Z"), email: o.email });
    // The same device again: still one.
    expect((await subscribe(o.token, d)).body.devices).toBe(1);
    expect((await subscribe(o.token, device())).body.devices).toBe(2);
  });

  it("refuses http endpoints, bad keys and missing fields (400); signed out is 401", async () => {
    const o = await register(h);
    const d = device();
    for (const bad of [
      { ...d, endpoint: d.endpoint.replace("https:", "http:") },
      { ...d, endpoint: "not a url" },
      { ...d, keys: { ...d.keys, p256dh: "short" } },
      { ...d, keys: { ...d.keys, auth: "has spaces in it!!" } },
      { endpoint: d.endpoint },
      {},
    ])
      expect([bad, (await subscribe(o.token, bad)).status]).toEqual([bad, 400]);
    expect((await call(h, "POST", "/push/subscribe", { body: d })).status).toBe(401);
    expect(await q("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [d.endpoint])).toEqual([]);
  });

  it("an endpoint another person had moves to whoever subscribes now (one browser, its latest sign-in)", async () => {
    const a = await register(h);
    const b = await register(h);
    const d = device();
    const first = await subscribe(a.token, d);
    const moved = await subscribe(b.token, d);
    expect(moved.body.id).toBe(first.body.id);
    const [row] = await q("SELECT u.email FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE s.endpoint = $1", [d.endpoint]);
    expect(row.email).toBe(b.email);
    // Both at once still make one row.
    const e = device();
    await Promise.all([subscribe(a.token, e), subscribe(b.token, e), subscribe(a.token, e)]);
    expect(await q("SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint = $1", [e.endpoint])).toEqual([{ n: 1 }]);
  });
});

describe("DELETE /push/subscribe", () => {
  it("removes my device only (signing out sends it); someone else's endpoint is left alone; idempotent", async () => {
    const a = await register(h);
    const b = await register(h);
    const mine = device();
    const theirs = device();
    await subscribe(a.token, mine);
    await subscribe(b.token, theirs);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.token, body: { endpoint: theirs.endpoint } })).status).toBe(204);
    expect(await q("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [theirs.endpoint])).toHaveLength(1);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.token, body: { endpoint: mine.endpoint } })).status).toBe(204);
    expect(await q("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [mine.endpoint])).toEqual([]);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.token, body: { endpoint: mine.endpoint } })).status).toBe(204);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.token, body: {} })).status).toBe(400);
    expect((await call(h, "DELETE", "/push/subscribe", { body: { endpoint: mine.endpoint } })).status).toBe(401);
  });
});

describe("POST /push/test", () => {
  it("puts a test notification in my bell and queues its push", async () => {
    const o = await register(h);
    const notifier = h.app.get(NotifyUserService);
    await notifier.ready;
    expect((await call(h, "POST", "/push/test", { token: o.token })).status).toBe(204);
    const bell = (await call(h, "GET", "/notifications", { token: o.token })).body.data;
    expect(bell[0]).toMatchObject({ type: "push_test", title: "Test notification", link: "/settings/notifications" });
    const tenantId = o.body.tenant.id as string;
    for (let i = 0; i < 100; i++) {
      const jobs = (await notifier.pushQueue!.getJobs(["waiting", "delayed"])).map((j) => j.data);
      if (jobs.some((d) => d.kind === "send" && d.tenantId === tenantId && d.type === "push_test")) return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("no push.send queued");
  });
});

/* ---------------- Phase 14 code review fixes ---------------- */

describe("review fixes", () => {
  const rows = async (email: string) => q("SELECT s.endpoint, s.session_id FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE u.email = $1 ORDER BY s.created_at", [email]);

  it("#1 only known push services on port 443, never an IP address", async () => {
    const o = await register(h);
    const d = device();
    for (const endpoint of [
      "https://169.254.169.254/latest/meta-data/x",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://0x7f.1/x",
      "https://2130706433/x",
      "https://localhost/x",
      "https://push.example.test/x",
      "https://fcm.googleapis.com:8443/fcm/send/x",
      "https://fcm.googleapis.com.evil.test/x",
      "https://evilfcm.googleapis.com/x",
      "https://user:pw@fcm.googleapis.com/x",
    ])
      expect([endpoint, (await subscribe(o.token, { ...d, endpoint })).status]).toEqual([endpoint, 400]);
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/a1",
      "https://fcm.googleapis.com:443/fcm/send/a2",
      "https://updates.push.services.mozilla.com/wpush/v2/a3",
      "https://web.push.apple.com/a4",
      "https://api.push.apple.com/a5",
      "https://wns2-par02p.notify.windows.com/w/?token=a6",
    ])
      expect([endpoint, (await subscribe(o.token, { ...d, endpoint: `${endpoint}${randomBytes(4).toString("hex")}` })).status]).toEqual([endpoint, 200]);
  });

  it("#6 keys are decoded exactly: p256dh 65 bytes starting 0x04, auth 16 bytes", async () => {
    const o = await register(h);
    const d = device();
    const p = Buffer.from(d.keys.p256dh, "base64url");
    const bad: Array<[string, Record<string, string>]> = [
      ["p256dh not starting 0x04", { ...d.keys, p256dh: Buffer.concat([Buffer.from([0x02]), p.subarray(1)]).toString("base64url") }],
      ["p256dh 66 bytes", { ...d.keys, p256dh: Buffer.concat([p, Buffer.from([1])]).toString("base64url") }],
      ["p256dh 64 bytes", { ...d.keys, p256dh: p.subarray(0, 64).toString("base64url") }],
      ["auth 17 bytes", { ...d.keys, auth: randomBytes(17).toString("base64url") }],
      ["auth 15 bytes", { ...d.keys, auth: randomBytes(15).toString("base64url") }],
    ];
    for (const [what, keys] of bad) expect([what, (await subscribe(o.token, { ...d, keys })).status]).toEqual([what, 400]);
    expect((await subscribe(o.token, d)).status).toBe(200);
  });

  it("#11 expirationTime beyond what a date can hold is refused", async () => {
    const o = await register(h);
    expect((await subscribe(o.token, { ...device(), expirationTime: 8.64e15 })).status).toBe(400);
    expect((await subscribe(o.token, { ...device(), expirationTime: Number.MAX_SAFE_INTEGER })).status).toBe(400);
    expect((await subscribe(o.token, { ...device(), expirationTime: 8.64e15 - 1 })).status).toBe(200);
  });

  it("#8 subscribe and unsubscribe are audited, without the keys or the endpoint's token", async () => {
    const o = await register(h);
    const d = device();
    const id = (await subscribe(o.token, d)).body.id as string;
    expect((await call(h, "DELETE", "/push/subscribe", { token: o.token, body: { endpoint: d.endpoint } })).status).toBe(204);
    const audit = await q("SELECT a.action, a.entity_id, a.diff::text AS diff FROM audit_logs a JOIN users u ON u.id = a.user_id WHERE u.email = $1 AND a.action LIKE 'push.%' ORDER BY a.created_at", [o.email]);
    expect(audit.map((a) => [a.action, a.entity_id])).toEqual([["push.subscribe", id], ["push.unsubscribe", null]]);
    for (const a of audit) {
      expect(JSON.parse(a.diff)).toEqual({ host: "fcm.googleapis.com" });
      for (const secret of [d.keys.p256dh, d.keys.auth, d.endpoint.split("/").pop()!]) expect(a.diff).not.toContain(secret);
    }
  });

  it("#7 the subscribing session is kept; ending sessions on the server deletes their devices (revoke one, sign out everywhere, password reset, sign-out)", async () => {
    const o = await register(h);
    const second = await login(h, o.email);
    const third = await login(h, o.email);
    const [d1, d2, d3] = [device(), device(), device()];
    for (const [t, d] of [[o.token, d1], [second.token, d2], [third.token, d3]] as const) expect((await subscribe(t, d)).status).toBe(200);
    const sessions = (await call(h, "GET", "/auth/sessions", { token: o.token })).body.data as Array<{ id: string; current: boolean }>;
    expect((await rows(o.email)).every((r) => sessions.some((s) => s.id === r.session_id))).toBe(true);

    // Revoke one device's session: only its push row goes.
    const secondSid = (await rows(o.email)).find((r) => r.endpoint === d2.endpoint)!.session_id as string;
    expect((await call(h, "DELETE", `/auth/sessions/${secondSid}`, { token: o.token })).status).toBe(204);
    expect((await rows(o.email)).map((r) => r.endpoint).sort()).toEqual([d1.endpoint, d3.endpoint].sort());

    // Sign out everywhere else: the third goes, mine stays.
    expect((await call(h, "DELETE", "/auth/sessions", { token: o.token })).status).toBe(200);
    expect((await rows(o.email)).map((r) => r.endpoint)).toEqual([d1.endpoint]);

    // A password reset ends every session: no devices left.
    expect((await call(h, "POST", "/auth/forgot", { body: { email: o.email }, ip: freshIp() })).status).toBe(204);
    const mail = await waitForMail(h, o.email, "reset_password");
    expect((await call(h, "POST", "/auth/reset", { body: { token: tokenFromLink(mail.link), password: "a brand new password" } })).status).toBe(204);
    expect(await rows(o.email)).toEqual([]);

    // Signing out (the refresh cookie) ends that session and its device too.
    const fresh = await login(h, o.email, "a brand new password");
    const d4 = device();
    expect((await subscribe(fresh.token, d4)).status).toBe(200);
    expect((await call(h, "POST", "/auth/logout", { cookie: fresh.cookie })).status).toBe(204);
    expect(await rows(o.email)).toEqual([]);
  });
});
