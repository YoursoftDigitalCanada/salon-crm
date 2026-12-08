// Phase 14 Facebook / Instagram Lead Ads (PLAN.md §2F "Meta Lead Ads webhook → auto-create lead"): connecting a Page
// (Facebook Login's code → the person's Pages → the Page subscribed to `leadgen`, its token kept encrypted), Meta's
// webhook handshake (GET, the verify token) and the signed webhook (POST /hooks/meta-leads: X-Hub-Signature-256 over
// the exact bytes with the app secret), each leadgen change queued once per salon and leadgen id for the worker, a Page
// no salon has ignored with 200. CHANNELS_MODE=fake: the local stand-in plays Meta (no account, no network).
import { FAKE_META_LEADS, FAKE_META_LEADS_APP } from "@salon/shared";
import { createHmac } from "node:crypto";
import { RealtimeService } from "../src/common/realtime.service";
import { Worker } from "bullmq";
import { isPageTaken, MetaLeadsService, metaLeadJobId } from "../src/modules/leads/meta-leads.service";
import { RealtimeRelayService } from "../src/modules/leads/realtime-relay";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
let svc: MetaLeadsService;
beforeAll(async () => {
  h = await openHarness({ CHANNELS_MODE: "fake" });
  svc = h.app.get(MetaLeadsService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { token: o.token, tenantId };
}
async function signup(pageName = "Glow Page") {
  const r = await call(h, "POST", "/dev/meta-leads/signup", { body: { pageName } });
  expect(r.status).toBe(200);
  return r.body as { code: string; pages: Array<{ id: string; name: string }> };
}
async function connected() {
  const s = await salon();
  const su = await signup();
  const pageId = su.pages[0]!.id;
  const r = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { code: su.code, pageId } });
  expect(r.status).toBe(200);
  return { ...s, pageId };
}
const sign = (raw: string, secret: string = FAKE_META_LEADS_APP.appSecret) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
async function post(raw: string, signature?: string) {
  const r = await h.app.inject({
    method: "POST",
    url: "/api/v1/hooks/meta-leads",
    headers: { "content-type": "application/json", ...(signature ? { "x-hub-signature-256": signature } : {}) },
    payload: raw,
  });
  return { status: r.statusCode, body: r.body ? (JSON.parse(r.body) as { queued: number; ignored: number }) : null };
}
const webhook = (pageId: string, leadgenId: string) =>
  JSON.stringify({ object: "page", entry: [{ id: pageId, time: 1, changes: [{ field: "leadgen", value: { leadgen_id: leadgenId, page_id: pageId, form_id: "900000000000001", created_time: 1 } }] }] });
let lg = 0;
const leadgen = () => `7${Date.now()}${++lg}`;
const jobs = async (tenantId: string) => (await svc.queue.getJobs(["waiting", "delayed", "active", "completed", "failed"])).filter((j) => j.data.tenantId === tenantId);

describe("connect a Page", () => {
  it("the fake app is available; connecting keeps the page and the token encrypted, subscribes it, audits without the token", async () => {
    const s = await salon();
    const v0 = await call(h, "GET", "/integrations/meta-leads", { token: s.token });
    expect(v0.body).toMatchObject({ available: true, fake: true, status: "disconnected", page: null });
    const su = await signup("Ritu's Salon");
    const pageId = su.pages[0]!.id;
    const r = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { code: su.code, pageId } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "connected", page: { id: pageId, name: "Ritu's Salon" } });
    expect(await h.redis.get(`${FAKE_META_LEADS}subscribed:${pageId}`)).toBeTruthy();
    const row = (await q("SELECT config_enc, status FROM integrations WHERE tenant_id = $1 AND provider = 'meta_leads'", [s.tenantId]))[0];
    expect(row.status).toBe("connected");
    expect(String(row.config_enc)).not.toMatch(/token|pageToken/);
    const audit = (await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'meta_leads.connect'", [s.tenantId]))[0];
    expect(Object.keys(audit.diff).sort()).toEqual(["pageId", "pageName"]);
    const secrets = await svc.secrets(s.tenantId);
    expect(secrets?.pageId).toBe(pageId);
    expect(secrets?.pageToken).toBeTruthy();
  });

  it("a used or unknown code, or a Page the person doesn't manage, is refused", async () => {
    const s = await salon();
    const su = await signup();
    const wrong = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { code: su.code, pageId: "123456789" } });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe("META_PAGE_NOT_FOUND");
    const bad = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { code: "AQDnot-a-real-code", pageId: su.pages[0]!.id } });
    expect(bad.status).toBe(400);
    expect(["META_LOGIN_EXPIRED", "CHANNEL_REJECTED"]).toContain(bad.body.error.code);
    expect((await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { code: "x", pageId: "abc" } })).status).toBe(400);
  });

  it("a Page connected to one salon can't be connected to another", async () => {
    const a = await connected();
    const b = await salon();
    const code = `AQDfaketaken${Date.now()}`;
    await h.redis.set(`${FAKE_META_LEADS}code:${code}`, JSON.stringify([{ id: a.pageId, name: "Glow Page" }]), "EX", 60);
    const r = await call(h, "POST", "/integrations/meta-leads", { token: b.token, body: { code, pageId: a.pageId } });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("META_PAGE_TAKEN");
  });

  it("only owners and managers (integrations.manage) see and change it", async () => {
    const s = await salon();
    const rec = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/integrations/meta-leads", { token: rec.token })).status).toBe(403);
    expect((await call(h, "POST", "/integrations/meta-leads", { token: rec.token, body: { code: "AQDxxxxxxxxxx", pageId: "1" } })).status).toBe(403);
    expect((await call(h, "DELETE", "/integrations/meta-leads", { token: rec.token })).status).toBe(403);
  });

  it("disconnecting forgets the Page and its token; its leads are then ignored", async () => {
    const s = await connected();
    const r = await call(h, "DELETE", "/integrations/meta-leads", { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "disconnected", page: null });
    expect(await svc.secrets(s.tenantId)).toBeNull();
    const raw = webhook(s.pageId, leadgen());
    expect((await post(raw, sign(raw))).body).toMatchObject({ queued: 0, ignored: 1 });
  });
});

describe("webhook", () => {
  it("answers Meta's handshake with the challenge only for the right verify token", async () => {
    const ok = await h.app.inject({ method: "GET", url: `/api/v1/hooks/meta-leads?hub.mode=subscribe&hub.verify_token=${FAKE_META_LEADS_APP.verifyToken}&hub.challenge=1158201444` });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("1158201444");
    expect(ok.headers["content-type"]).toMatch(/text\/plain/);
    const bad = await h.app.inject({ method: "GET", url: "/api/v1/hooks/meta-leads?hub.mode=subscribe&hub.verify_token=wrong-token-wrong&hub.challenge=1" });
    expect(bad.statusCode).toBe(401);
    expect((await h.app.inject({ method: "GET", url: "/api/v1/hooks/meta-leads" })).statusCode).toBe(401);
  });

  it("refuses a missing, wrong or tampered signature", async () => {
    const s = await connected();
    const raw = webhook(s.pageId, leadgen());
    expect((await post(raw)).status).toBe(401);
    expect((await post(raw, sign(raw, "not-the-app-secret"))).status).toBe(401);
    expect((await post(raw.replace(s.pageId, "1"), sign(raw))).status).toBe(401);
    expect((await post(raw, "sha256=zz")).status).toBe(401);
    expect(await jobs(s.tenantId)).toHaveLength(0);
  });

  it("queues each lead for the salon that has the Page, with what the worker needs", async () => {
    const s = await connected();
    const id = leadgen();
    const raw = webhook(s.pageId, id);
    const r = await post(raw, sign(raw));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ queued: 1, ignored: 0 });
    const js = await jobs(s.tenantId);
    expect(js.map((j) => j.data)).toEqual([{ tenantId: s.tenantId, pageId: s.pageId, leadgenId: id, formId: "900000000000001", createdTime: 1 }]);
  });

  it("the same leadgen id sent again, or several times at once, is one job", async () => {
    const s = await connected();
    const raw = webhook(s.pageId, leadgen());
    await post(raw, sign(raw));
    await Promise.all([1, 2, 3, 4].map(() => post(raw, sign(raw))));
    expect(await jobs(s.tenantId)).toHaveLength(1);
  });

  it("a Page no salon has is acknowledged and ignored; anything that isn't a leadgen change too", async () => {
    const raw = webhook("999999999999", leadgen());
    const r = await post(raw, sign(raw));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ queued: 0, ignored: 1 });
    const other = JSON.stringify({ object: "page", entry: [{ id: "1", time: 1, changes: [{ field: "feed", value: {} }] }] });
    expect((await post(other, sign(other))).body).toMatchObject({ queued: 0, ignored: 0 });
    const junk = JSON.stringify({ hello: "world" });
    expect((await post(junk, sign(junk))).status).toBe(200);
  });

  it("the dev stand-in's lead comes with Meta's webhook, signed", async () => {
    const s = await connected();
    const r = await call(h, "POST", "/dev/meta-leads/lead", { body: { pageId: s.pageId, fields: { full_name: "Neha K", email: "neha@example.test" } } });
    expect(r.status).toBe(200);
    const sent = await post(r.body.raw, r.body.signature);
    expect(sent.body).toMatchObject({ queued: 1 });
  });
});

describe("without a Meta app (live mode, not set up)", () => {
  let live: Harness;
  beforeAll(async () => {
    live = await openHarness({ CHANNELS_MODE: "live" });
  });
  afterAll(() => live.close());

  it("can't be connected and its webhook answers nothing", async () => {
    const o = await register(live);
    const v = await call(live, "GET", "/integrations/meta-leads", { token: o.token });
    expect(v.body).toMatchObject({ available: false, fake: false });
    const c = await call(live, "POST", "/integrations/meta-leads", { token: o.token, body: { code: "AQDxxxxxxxxxx", pageId: "1" } });
    expect(c.body.error.code).toBe("META_NOT_SET_UP");
    expect((await call(live, "POST", "/dev/meta-leads/signup", { body: {} })).status).toBe(404);
    const raw = webhook("1", "2");
    const r = await live.app.inject({ method: "POST", url: "/api/v1/hooks/meta-leads", headers: { "content-type": "application/json", "x-hub-signature-256": sign(raw) }, payload: raw });
    expect(r.statusCode).toBe(401);
  });
});

describe("realtime relay (the worker's changes reach the dashboards)", () => {
  it("emits only known events for a salon id, with a small payload", () => {
    const relay = h.app.get(RealtimeRelayService);
    const rt = h.app.get(RealtimeService);
    const sent: unknown[][] = [];
    const spy = jest.spyOn(rt, "toTenant").mockImplementation((...args: unknown[]) => void sent.push(args));
    const t = "0b6f1a52-6f0e-4c39-9a51-1f0a8c0e0001";
    expect(relay.deliver(JSON.stringify({ tenantId: t, event: "leads.changed", payload: { id: "x" } }))).toBe(true);
    expect(relay.deliver(JSON.stringify({ tenantId: t, event: "auth.changed" }))).toBe(false);
    expect(relay.deliver(JSON.stringify({ tenantId: "glow", event: "leads.changed" }))).toBe(false);
    expect(relay.deliver("not json")).toBe(false);
    expect(relay.deliver(JSON.stringify({ tenantId: t, event: "tasks.changed", payload: { big: "x".repeat(3000) } }))).toBe(true);
    expect(sent).toEqual([
      [t, "leads.changed", { id: "x" }],
      [t, "tasks.changed", {}],
    ]);
    spy.mockRestore();
  });

  it("a message published on the relay channel is emitted to the salon", async () => {
    const relay = h.app.get(RealtimeRelayService);
    const rt = h.app.get(RealtimeService);
    const got = new Promise<unknown[]>((resolve) => {
      const spy = jest.spyOn(rt, "toTenant").mockImplementation((...args: unknown[]) => {
        spy.mockRestore();
        resolve(args);
      });
    });
    const t = "0b6f1a52-6f0e-4c39-9a51-1f0a8c0e0002";
    await h.redis.publish(relay.channel, JSON.stringify({ tenantId: t, event: "activity.changed" }));
    expect(await got).toEqual([t, "activity.changed", {}]);
  });
});

describe("connect with the JavaScript SDK's user token", () => {
  it("a short-lived user token works as a code does; both or neither is refused", async () => {
    const s = await salon();
    const pageId = `12${Date.now()}`;
    const userToken = `EAAfakeSdk${Date.now()}`;
    await h.redis.set(`${FAKE_META_LEADS}token:${userToken}`, JSON.stringify({ kind: "user", pages: [{ id: pageId, name: "SDK Page" }] }), "EX", 60);
    const r = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { accessToken: userToken, pageId } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "connected", page: { id: pageId, name: "SDK Page" } });
    expect((await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { pageId } })).status).toBe(400);
    expect((await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { pageId, code: "AQDxxxxxxxxxx", accessToken: userToken } })).status).toBe(400);
    const bad = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { accessToken: "EAAnot-a-token", pageId } });
    expect(bad.status).toBe(400);
  });
});

describe("Phase 14 review: connect checks", () => {
  const sdkToken = async (rec: Record<string, unknown>) => {
    const t = `EAAfakeRev${Date.now()}${++lg}`;
    await h.redis.set(`${FAKE_META_LEADS}token:${t}`, JSON.stringify({ kind: "user", ...rec }), "EX", 60);
    return t;
  };
  const connect = (token: string, body: Record<string, unknown>) => call(h, "POST", "/integrations/meta-leads", { token, body });

  it("debug_token: a token issued to another app, an invalid one, or one without the Lead Ads permissions is refused", async () => {
    const s = await salon();
    const pageId = `13${Date.now()}`;
    const pages = [{ id: pageId, name: "Rev Page" }];
    const other = await connect(s.token, { accessToken: await sdkToken({ pages, appId: "999999999999999" }), pageId });
    expect([other.status, other.body.error.code]).toEqual([400, "META_TOKEN_WRONG_APP"]);
    const invalid = await connect(s.token, { accessToken: "EAAnever-issued", pageId });
    expect([invalid.status, invalid.body.error.code]).toEqual([400, "META_TOKEN_INVALID"]);
    const noLeads = await connect(s.token, { accessToken: await sdkToken({ pages, scopes: ["pages_show_list", "pages_manage_metadata"] }), pageId });
    expect([noLeads.status, noLeads.body.error.code]).toEqual([400, "META_SCOPES_MISSING"]);
    expect(noLeads.body.error.message).toMatch(/leads_retrieval/);
    const noMeta = await connect(s.token, { accessToken: await sdkToken({ pages, scopes: ["leads_retrieval"] }), pageId });
    expect(noMeta.body.error.code).toBe("META_SCOPES_MISSING");
    expect(noMeta.body.error.message).toMatch(/pages_manage_metadata/);
    expect(await h.redis.get(`${FAKE_META_LEADS}subscribed:${pageId}`)).toBeNull();
    const ok = await connect(s.token, { accessToken: await sdkToken({ pages, scopes: ["leads_retrieval", "pages_manage_metadata"] }), pageId });
    expect(ok.status).toBe(200);
  });

  it("a Page the person can't ADVERTISE on is refused with META_PAGE_NO_ADVERTISE", async () => {
    const s = await salon();
    const pageId = `14${Date.now()}`;
    const r = await connect(s.token, { accessToken: await sdkToken({ pages: [{ id: pageId, name: "Mod only", tasks: ["MODERATE", "ANALYZE"] }] }), pageId });
    expect([r.status, r.body.error.code]).toEqual([400, "META_PAGE_NO_ADVERTISE"]);
    expect(await h.redis.get(`${FAKE_META_LEADS}subscribed:${pageId}`)).toBeNull();
  });

  it("Pages past the first 100 are found by following paging.next", async () => {
    const s = await salon();
    const base = `15${Date.now()}`;
    const pages = Array.from({ length: 230 }, (_, i) => ({ id: `${base}${String(i).padStart(3, "0")}`, name: `Page ${i}` }));
    const pick = pages[215]!;
    const r = await connect(s.token, { accessToken: await sdkToken({ pages }), pageId: pick.id });
    expect(r.status).toBe(200);
    expect(r.body.page).toEqual({ id: pick.id, name: "Page 215" });
  });

  it("only a unique violation on page_id is META_PAGE_TAKEN", () => {
    const adapter = (cause: Record<string, unknown>) => ({ code: "P2002", meta: { driverAdapterError: { cause: { kind: "UniqueConstraintViolation", ...cause } } } });
    expect(isPageTaken(adapter({ constraint: { fields: ["page_id"] } }))).toBe(true);
    expect(isPageTaken(adapter({ constraint: { index: "meta_lead_pages_page_id_key" } }))).toBe(true);
    expect(isPageTaken({ code: "P2002", meta: { target: ["page_id"] } })).toBe(true);
    expect(isPageTaken(adapter({ constraint: { fields: ["tenant_id"] } }))).toBe(false);
    expect(isPageTaken({ code: "P2002", meta: { target: ["tenant_id", "provider"] } })).toBe(false);
    expect(isPageTaken(adapter({ constraint: { index: "integrations_tenant_id_provider_key" } }))).toBe(false);
    expect(isPageTaken(new Error("meta_lead_pages_page_id_key"))).toBe(false);
    expect(isPageTaken({ code: "P2003" })).toBe(false);
  });

  it("the card says why it is in error: an expired token or a refused permission", async () => {
    const s = await connected();
    await q("UPDATE integrations SET status = 'error' WHERE tenant_id = $1 AND provider = 'meta_leads'", [s.tenantId]);
    await q("INSERT INTO audit_logs (tenant_id, user_id, action, entity, diff) VALUES ($1, NULL, 'meta_leads.token_expired', 'integration', '{}'::jsonb)", [s.tenantId]);
    const v1 = await call(h, "GET", "/integrations/meta-leads", { token: s.token });
    expect(v1.body).toMatchObject({ status: "error", errorCode: "META_TOKEN_EXPIRED" });
    await q("INSERT INTO audit_logs (tenant_id, user_id, action, entity, diff, created_at) VALUES ($1, NULL, 'meta_leads.permission_denied', 'integration', '{}'::jsonb, now() + interval '1 second')", [s.tenantId]);
    const v2 = await call(h, "GET", "/integrations/meta-leads", { token: s.token });
    expect(v2.body).toMatchObject({ status: "error", errorCode: "META_PERMISSION_DENIED" });
    expect(v2.body.error).toMatch(/advertise/i);
    await q("UPDATE integrations SET status = 'connected' WHERE tenant_id = $1 AND provider = 'meta_leads'", [s.tenantId]);
    expect((await call(h, "GET", "/integrations/meta-leads", { token: s.token })).body).toMatchObject({ status: "connected", error: null, errorCode: null });
  });
});

describe("Phase 14 review: webhook", () => {
  it("one webhook with entries for several Pages and salons queues each for its salon; an unknown Page is ignored", async () => {
    const a = await connected();
    const b = await connected();
    const [la1, la2, lb, lx] = [leadgen(), leadgen(), leadgen(), leadgen()];
    const change = (pageId: string, id: string) => ({ field: "leadgen", value: { leadgen_id: id, page_id: pageId, form_id: "900000000000001", created_time: 1 } });
    const raw = JSON.stringify({
      object: "page",
      entry: [
        { id: a.pageId, time: 1, changes: [change(a.pageId, la1), change(a.pageId, la2)] },
        { id: b.pageId, time: 1, changes: [change(b.pageId, lb)] },
        { id: "888888888888", time: 1, changes: [change("888888888888", lx)] },
      ],
    });
    const r = await post(raw, sign(raw));
    expect(r.body).toMatchObject({ queued: 3, ignored: 1 });
    expect((await jobs(a.tenantId)).map((j) => j.data.leadgenId).sort()).toEqual([la1, la2].sort());
    expect((await jobs(a.tenantId)).every((j) => j.data.pageId === a.pageId)).toBe(true);
    expect((await jobs(b.tenantId)).map((j) => j.data)).toEqual([{ tenantId: b.tenantId, pageId: b.pageId, leadgenId: lb, formId: "900000000000001", createdTime: 1 }]);
  });

  it("a re-sent webhook tries a failed job again (its fixed job id would otherwise keep it failed)", async () => {
    const s = await connected();
    const id = leadgen();
    const jobId = metaLeadJobId(s.tenantId, id);
    // The job as the worker left it after its last attempt: failed.
    await svc.queue.add("lead", { tenantId: s.tenantId, pageId: s.pageId, leadgenId: id, formId: null, createdTime: null }, { jobId, attempts: 1 });
    const w = new Worker(
      svc.queue.name,
      async (job) => {
        if (job.id === jobId) throw new Error("Facebook was down");
      },
      { connection: svc.queue.opts.connection, prefix: svc.queue.opts.prefix, autorun: false },
    );
    const failed = new Promise<void>((resolve) => w.on("failed", (job) => job?.id === jobId && resolve()));
    void w.run();
    await failed;
    await w.close();
    expect(await (await svc.queue.getJob(jobId))!.getState()).toBe("failed");
    const raw = webhook(s.pageId, id);
    expect((await post(raw, sign(raw))).body).toMatchObject({ queued: 1, ignored: 0 });
    const again = (await svc.queue.getJob(jobId))!;
    expect(await again.getState()).toBe("waiting");
    expect(await jobs(s.tenantId)).toHaveLength(1);
  });
});
