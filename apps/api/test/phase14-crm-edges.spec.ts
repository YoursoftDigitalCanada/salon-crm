// QA edge cases for Phase 14 (Dev A): leads, Meta Lead Ads webhook, conversion, stages, tasks, activity and search.
// Each test makes its own salons, so it runs alongside the other suites. Where the decisions leave behaviour open
// ("record"), the test pins what the API does today and its name says so.
import { FAKE_META_LEADS, FAKE_META_LEADS_APP, taskListSchema } from "@salon/shared";
import { createHmac } from "node:crypto";
import { MembershipCache } from "../src/common/membership-cache";
import { MetaLeadsService } from "../src/modules/leads/meta-leads.service";
import { TasksService } from "../src/modules/tasks/tasks.service";
import { at, bookIn, nextWeekday, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
let meta: MetaLeadsService;
beforeAll(async () => {
  h = await openHarness({ CHANNELS_MODE: "fake" });
  meta = h.app.get(MetaLeadsService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
/** A fresh Indian mobile (10 digits, as typed locally). */
const inMobile = () => `98${String(Date.now() % 10_000_000).padStart(7, "0")}${++n % 10}`;
/** A fresh valid Toronto number, 10 digits (area code 416, exchange 967). */
const caLocal = () => `416967${String((Date.now() + ++n) % 10_000).padStart(4, "0")}`;

interface Salon {
  token: string;
  tenantId: string;
  userId: string;
  email: string;
}
async function salon(over: Record<string, unknown> = {}): Promise<Salon> {
  const o = await register(h, over);
  if (o.status !== 201 && o.status !== 200) throw new Error(`register: ${o.status} ${JSON.stringify(o.body)}`);
  const row = (await q("SELECT m.tenant_id, u.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0];
  return { token: o.token, tenantId: row.tenant_id as string, userId: row.id as string, email: o.email };
}
const userIdOf = async (email: string) => (await q("SELECT id FROM users WHERE email = $1", [email]))[0].id as string;
const membershipOf = async (email: string) => (await q("SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [email]))[0].id as string;
async function stages(token: string) {
  const r = await call(h, "GET", "/lead-stages", { token });
  expect(r.status).toBe(200);
  return r.body.data as Array<{ id: string; name: string; kind: string; sort: number; count: number }>;
}
async function lead(token: string, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/leads", { token, body: { name: "Asha Rao", ...body } });
  if (r.status !== 201) throw new Error(`lead: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; phoneE164: string | null; stageId: string; email: string | null };
}
async function client(token: string, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token, body: { firstName: "Client", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string };
}
async function task(token: string, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/tasks", { token, body: { title: "Follow up", ...body } });
  if (r.status !== 201) throw new Error(`task: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; assigneeUserId: string | null };
}
const convert = (token: string, id: string) => call(h, "POST", `/leads/${id}/convert`, { token });

/* ---------------- Meta helpers ---------------- */

const sign = (raw: string | Buffer, secret: string = FAKE_META_LEADS_APP.appSecret) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
async function post(raw: string, signature?: string) {
  const r = await h.app.inject({
    method: "POST",
    url: "/api/v1/hooks/meta-leads",
    headers: { "content-type": "application/json", ...(signature !== undefined ? { "x-hub-signature-256": signature } : {}) },
    payload: raw,
  });
  let body: { queued?: number; ignored?: number } | null = null;
  try {
    body = r.body ? JSON.parse(r.body) : null;
  } catch {
    body = null;
  }
  return { status: r.statusCode, body };
}
const change = (pageId: string, leadgenId: string) => ({ field: "leadgen", value: { leadgen_id: leadgenId, page_id: pageId, form_id: "900000000000001", created_time: 1 } });
const webhook = (pageId: string, leadgenId: string) => JSON.stringify({ object: "page", entry: [{ id: pageId, time: 1, changes: [change(pageId, leadgenId)] }] });
let lg = 0;
const leadgen = () => `6${Date.now()}${++lg}`;
const jobs = async (tenantId: string) => (await meta.queue.getJobs(["waiting", "delayed", "active", "completed", "failed"])).filter((j) => j.data.tenantId === tenantId);
async function connectPage(s: Salon, pageId?: string, pageName = "QA Page") {
  let code: string;
  if (pageId) {
    code = `AQDfakeqa${Date.now()}${++lg}`;
    await h.redis.set(`${FAKE_META_LEADS}code:${code}`, JSON.stringify([{ id: pageId, name: pageName }]), "EX", 60);
  } else {
    const su = await call(h, "POST", "/dev/meta-leads/signup", { body: { pageName } });
    code = su.body.code;
    pageId = su.body.pages[0].id as string;
  }
  const r = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { code, pageId } });
  return { r, pageId: pageId! };
}

/* ======================================================================================== */

describe("cross-salon ids and isolation", () => {
  it("every lead, stage and task id route is 404 to another salon; their stages and members can't be linked", async () => {
    const a = await salon();
    const b = await salon();
    const l = await lead(a.token, { phone: inMobile() });
    const st = (await stages(a.token))[1]!;
    const t = await task(a.token);
    await expectIsolated(h, b.token, [
      { method: "GET", url: `/leads/${l.id}` },
      { method: "PATCH", url: `/leads/${l.id}`, body: { notes: "x" } },
      { method: "PATCH", url: `/leads/${l.id}/stage`, body: { stageId: (await stages(b.token))[1]!.id } },
      { method: "POST", url: `/leads/${l.id}/convert` },
      { method: "DELETE", url: `/leads/${l.id}` },
      { method: "PATCH", url: `/lead-stages/${st.id}`, body: { name: "Hijack" } },
      { method: "PATCH", url: `/lead-stages/${st.id}`, body: { sort: 0 } },
      { method: "DELETE", url: `/lead-stages/${st.id}` },
      { method: "GET", url: `/tasks/${t.id}` },
      { method: "PATCH", url: `/tasks/${t.id}`, body: { status: "done" } },
      { method: "DELETE", url: `/tasks/${t.id}` },
      // b's own lead with a's stage / a's lead as a task link
      { method: "POST", url: "/leads", body: { name: "X", stageId: st.id } },
      { method: "POST", url: "/tasks", body: { title: "X", leadId: l.id } },
      { method: "POST", url: "/tasks", body: { title: "X", assigneeUserId: a.userId } },
      { method: "POST", url: "/leads", body: { name: "X", ownerUserId: a.userId } },
    ]);
    const bLead = await lead(b.token);
    expect((await call(h, "PATCH", `/leads/${bLead.id}/stage`, { token: b.token, body: { stageId: st.id } })).status).toBe(404);
    const bStage = (await stages(b.token))[0]!;
    expect((await call(h, "DELETE", `/lead-stages/${(await stages(b.token))[1]!.id}?moveTo=${st.id}`, { token: b.token })).status).toBe(404);
    expect((await call(h, "GET", `/leads?stageId=${st.id}`, { token: b.token })).body.data).toEqual([]);
    // nothing of a's changed
    expect((await call(h, "GET", `/leads/${l.id}`, { token: a.token })).status).toBe(200);
    expect((await stages(a.token)).find((x) => x.id === st.id)?.name).toBe(st.name);
    expect((await call(h, "GET", `/tasks/${t.id}`, { token: a.token })).body.status).toBe("todo");
    expect(bStage.id).not.toBe(st.id);
  });

  it("the Meta integration: another salon sees only its own (disconnected) and its DELETE leaves the first salon connected", async () => {
    const a = await salon();
    const b = await salon();
    const { r, pageId } = await connectPage(a);
    expect(r.status).toBe(200);
    const v = await call(h, "GET", "/integrations/meta-leads", { token: b.token });
    expect(v.body).toMatchObject({ status: "disconnected", page: null });
    expect(JSON.stringify(v.body)).not.toContain(pageId);
    expect((await call(h, "DELETE", "/integrations/meta-leads", { token: b.token })).status).toBe(200);
    expect((await call(h, "GET", "/integrations/meta-leads", { token: a.token })).body).toMatchObject({ status: "connected", page: { id: pageId } });
    expect((await meta.secrets(a.tenantId))?.pageId).toBe(pageId);
  });

  it("search never returns another salon's rows, not even by an exact phone or reference", async () => {
    const a = await salonIn(h);
    const b = await salonIn(h);
    const phone = inMobile();
    await client(a.token, { firstName: "Quillon", lastName: "Hidden", phone: `+91${phone}`, email: `quillon.${phone}@example.test` });
    await lead(a.token, { name: "Quillon Lead", phone });
    await task(a.token, { title: "Quillon task" });
    const ap = await bookIn(() => h)(a, { serviceIds: [a.svc.cut], staffId: a.staff[0], startsAt: at(nextWeekday(3), "11:00") });
    expect(ap.status).toBe(201);
    for (const text of ["quillon", phone, `+91${phone}`, `quillon.${phone}@example.test`, ap.body.refCode as string]) {
      const r = await call(h, "GET", `/search?q=${encodeURIComponent(text)}`, { token: b.token });
      expect([text, r.status, r.status === 200 ? null : r.body]).toEqual([text, 200, null]);
      expect([text, Object.values(r.body).flat()]).toEqual([text, []]);
    }
  });
});

describe("permissions (PLAN §7 role table + overrides)", () => {
  it("staff (no clients.view) get 403 on every lead and stage route and no leads in search", async () => {
    const s = await salon();
    const l = await lead(s.token, { name: "Staffhidden Lead" });
    const st = await joinAs(h, s.token, "staff");
    for (const [m, url, body] of [
      ["GET", "/leads", undefined],
      ["GET", `/leads/${l.id}`, undefined],
      ["POST", "/leads", { name: "x" }],
      ["PATCH", `/leads/${l.id}`, { notes: "x" }],
      ["POST", `/leads/${l.id}/convert`, undefined],
      ["DELETE", `/leads/${l.id}`, undefined],
      ["GET", "/lead-stages", undefined],
    ] as const)
      expect([url, m, (await call(h, m, url, { token: st.token, body })).status]).toEqual([url, m, 403]);
    const r = await call(h, "GET", "/search?q=staffhidden", { token: st.token });
    expect(r.body.leads).toEqual([]);
  });

  it("a receptionist with clients.edit revoked reads leads but can't change, move, convert or remove them", async () => {
    const s = await salon();
    const l = await lead(s.token, { phone: inMobile() });
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "PATCH", `/members/${await membershipOf(desk.email)}`, { token: s.token, body: { permissions: { grant: [], revoke: ["clients.edit"] } } })).status).toBe(200);
    expect((await call(h, "GET", "/leads", { token: desk.token })).status).toBe(200);
    expect((await call(h, "GET", `/leads/${l.id}`, { token: desk.token })).status).toBe(200);
    const st = (await stages(desk.token))[1]!;
    for (const [m, url, body] of [
      ["POST", "/leads", { name: "x" }],
      ["PATCH", `/leads/${l.id}`, { notes: "x" }],
      ["PATCH", `/leads/${l.id}/stage`, { stageId: st.id }],
      ["POST", `/leads/${l.id}/convert`, undefined],
      ["DELETE", `/leads/${l.id}`, undefined],
    ] as const)
      expect([url, m, (await call(h, m, url, { token: desk.token, body })).status]).toEqual([url, m, 403]);
  });

  it("tasks.use revoked by an override: every task route is 403 and search has no tasks", async () => {
    const s = await salon();
    const desk = await joinAs(h, s.token, "receptionist");
    const own = await task(desk.token, { title: "Revokable task" });
    expect((await call(h, "PATCH", `/members/${await membershipOf(desk.email)}`, { token: s.token, body: { permissions: { grant: [], revoke: ["tasks.use"] } } })).status).toBe(200);
    for (const [m, url, body] of [
      ["GET", "/tasks", undefined],
      ["GET", `/tasks/${own.id}`, undefined],
      ["POST", "/tasks", { title: "x" }],
      ["PATCH", `/tasks/${own.id}`, { status: "done" }],
      ["DELETE", `/tasks/${own.id}`, undefined],
    ] as const)
      expect([url, m, (await call(h, m, url, { token: desk.token, body })).status]).toEqual([url, m, 403]);
    const r = await call(h, "GET", "/search?q=revokable", { token: desk.token });
    expect(r.status).toBe(200);
    expect(r.body.tasks).toEqual([]);
  });

  it("Activity: front desk and staff 403, managers 200", async () => {
    const s = await salon();
    const desk = await joinAs(h, s.token, "receptionist");
    const st = await joinAs(h, s.token, "staff");
    const mgr = await joinAs(h, s.token, "manager");
    expect((await call(h, "GET", "/activity", { token: desk.token })).status).toBe(403);
    expect((await call(h, "GET", "/activity", { token: st.token })).status).toBe(403);
    expect((await call(h, "GET", "/activity", { token: mgr.token })).status).toBe(200);
  });

  it("search scopes: a stylist (clients.own, appointments.own) sees their preferred-stylist client and their own appointments only", async () => {
    const s = await salonIn(h);
    const stylist = await joinAs(h, s.token, "staff");
    const member = ((await call(h, "GET", "/members", { token: s.token })).body.data as Array<{ id: string; email: string }>).find((m) => m.email === stylist.email)!.id;
    expect((await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { memberId: member } })).status).toBe(200);
    const pref = await client(s.token, { firstName: "Ysolde", lastName: "Preferred", phone: `+91${inMobile()}`, preferredStaffId: s.staff[0] });
    const other = await client(s.token, { firstName: "Ysolde", lastName: "Others", phone: `+91${inMobile()}`, preferredStaffId: s.staff[1] });
    const book = bookIn(() => h);
    const day = nextWeekday(4);
    const theirs = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(day, "10:00"), clientId: other.id });
    const mine = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(day, "13:00"), clientId: pref.id });
    expect([theirs.status, mine.status]).toEqual([201, 201]);
    const r = await call(h, "GET", "/search?q=ysolde", { token: stylist.token });
    expect(r.body.clients.map((x: { id: string }) => x.id)).toEqual([pref.id]);
    expect(r.body.appointments.map((x: { id: string }) => x.id)).toEqual([mine.body.id]);
    // another stylist's appointment, even by its exact reference, stays hidden
    const byRef = await call(h, "GET", `/search?q=${encodeURIComponent(theirs.body.refCode as string)}`, { token: stylist.token });
    expect(byRef.body.appointments).toEqual([]);
    // a staff member not linked to any stylist record sees no clients and no appointments
    const loose = await joinAs(h, s.token, "staff");
    const r2 = await call(h, "GET", "/search?q=ysolde", { token: loose.token });
    expect(r2.body.clients).toEqual([]);
    expect(r2.body.appointments).toEqual([]);
  });
});

describe("Meta webhook", () => {
  it("a signature over different bytes (whitespace re-formatted) is refused; the same pretty bytes signed are accepted", async () => {
    const s = await salon();
    const { pageId } = await connectPage(s);
    const compact = webhook(pageId, leadgen());
    const pretty = JSON.stringify(JSON.parse(compact), null, 2);
    expect((await post(pretty, sign(compact))).status).toBe(401);
    expect((await post(`${compact}\n`, sign(compact))).status).toBe(401);
    expect(await jobs(s.tenantId)).toHaveLength(0);
    const ok = await post(pretty, sign(pretty));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ queued: 1 });
  });

  it("uppercase hex (record: accepted, hex is case-insensitive); a missing sha256= prefix or sha1= is refused", async () => {
    const s = await salon();
    const { pageId } = await connectPage(s);
    const raw = webhook(pageId, leadgen());
    const hex = createHmac("sha256", FAKE_META_LEADS_APP.appSecret).update(raw).digest("hex");
    expect((await post(raw, hex)).status).toBe(401);
    expect((await post(raw, `sha1=${hex}`)).status).toBe(401);
    expect((await post(raw, `SHA256=${hex}`)).status).toBe(401);
    expect((await post(raw, "")).status).toBe(401);
    expect(await jobs(s.tenantId)).toHaveLength(0);
    expect((await post(raw, `sha256=${hex.toUpperCase()}`)).status).toBe(200);
  });

  it("an empty body is refused without a 5xx, signed or not", async () => {
    const r1 = await post("", sign(""));
    expect(r1.status).toBeGreaterThanOrEqual(400);
    expect(r1.status).toBeLessThan(500);
    const r2 = await post("");
    expect(r2.status).toBeGreaterThanOrEqual(400);
    expect(r2.status).toBeLessThan(500);
    const r3 = await post("{}", sign("{}"));
    expect(r3.status).toBe(200);
    expect(r3.body).toMatchObject({ queued: 0, ignored: 0 });
  });

  it("one delivery with entries for two salons' Pages (and an unknown Page) queues one job per salon", async () => {
    const a = await salon();
    const b = await salon();
    const pa = (await connectPage(a)).pageId;
    const pb = (await connectPage(b)).pageId;
    const [la, lb] = [leadgen(), leadgen()];
    const raw = JSON.stringify({
      object: "page",
      entry: [
        { id: pa, time: 1, changes: [change(pa, la)] },
        { id: pb, time: 1, changes: [change(pb, lb)] },
        { id: "9999999999991", time: 1, changes: [change("9999999999991", leadgen())] },
      ],
    });
    const r = await post(raw, sign(raw));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ queued: 2, ignored: 1 });
    expect((await jobs(a.tenantId)).map((j) => [j.data.pageId, j.data.leadgenId])).toEqual([[pa, la]]);
    expect((await jobs(b.tenantId)).map((j) => [j.data.pageId, j.data.leadgenId])).toEqual([[pb, lb]]);
  });

  it("a Page disconnected by one salon can be connected by another; its webhooks then go to the new salon only", async () => {
    const a = await salon();
    const b = await salon();
    const { pageId } = await connectPage(a);
    expect((await connectPage(b, pageId)).r.status).toBe(409);
    expect((await call(h, "DELETE", "/integrations/meta-leads", { token: a.token })).status).toBe(200);
    const raw0 = webhook(pageId, leadgen());
    expect((await post(raw0, sign(raw0))).body).toMatchObject({ queued: 0, ignored: 1 });
    const again = await connectPage(b, pageId);
    expect(again.r.status).toBe(200);
    const raw = webhook(pageId, leadgen());
    expect((await post(raw, sign(raw))).body).toMatchObject({ queued: 1 });
    expect(await jobs(a.tenantId)).toHaveLength(0);
    expect(await jobs(b.tenantId)).toHaveLength(1);
    // and a can't take it back while b has it
    expect((await connectPage(a, pageId)).r.status).toBe(409);
  });

  it("a salon that switches to another Page stops getting the old Page's leads", async () => {
    const s = await salon();
    const first = (await connectPage(s)).pageId;
    const second = (await connectPage(s)).pageId;
    const raw = webhook(first, leadgen());
    expect((await post(raw, sign(raw))).body).toMatchObject({ queued: 0, ignored: 1 });
    const raw2 = webhook(second, leadgen());
    expect((await post(raw2, sign(raw2))).body).toMatchObject({ queued: 1 });
  });

  it("the same leadgen id for two salons' Pages is one job per salon (dedupe is per salon); a Page can't be in two salons", async () => {
    const a = await salon();
    const b = await salon();
    const pa = (await connectPage(a)).pageId;
    const pb = (await connectPage(b)).pageId;
    const id = leadgen();
    const raw = JSON.stringify({ object: "page", entry: [{ id: pa, time: 1, changes: [change(pa, id)] }, { id: pb, time: 1, changes: [change(pb, id)] }] });
    expect((await post(raw, sign(raw))).body).toMatchObject({ queued: 2 });
    expect(await jobs(a.tenantId)).toHaveLength(1);
    expect(await jobs(b.tenantId)).toHaveLength(1);
    expect((await q("SELECT count(*)::int AS n FROM meta_lead_pages WHERE page_id = $1", [pa]))[0].n).toBe(1);
  });

  it("a replayed delivery (same bytes and signature, later) adds no job", async () => {
    const s = await salon();
    const { pageId } = await connectPage(s);
    const raw = webhook(pageId, leadgen());
    const sig = sign(raw);
    expect((await post(raw, sig)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    const again = await post(raw, sig);
    expect(again.status).toBe(200);
    expect(await jobs(s.tenantId)).toHaveLength(1);
  });

  it("50 concurrent duplicate deliveries give exactly one job", async () => {
    const s = await salon();
    const { pageId } = await connectPage(s);
    const raw = webhook(pageId, leadgen());
    const sig = sign(raw);
    const rs = await Promise.all(Array.from({ length: 50 }, () => post(raw, sig)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(await jobs(s.tenantId)).toHaveLength(1);
  });
});

describe("convert", () => {
  it("Canada: a local 10-digit phone matches the client saved in E.164; an Indian local number is not read as Indian", async () => {
    const s = await salon({ country: "CA", timezone: "America/Toronto" });
    const local = caLocal();
    const c = await client(s.token, { firstName: "Maple", phone: `+1${local}` });
    const l = await lead(s.token, { name: "Maple Lead", phone: `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}` });
    expect(l.phoneE164).toBe(`+1${local}`);
    const r = await convert(s.token, l.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ clientId: c.id, created: false });
    const bad = await call(h, "POST", "/leads", { token: s.token, body: { name: "Wrong country", phone: "98111 22334" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.phone).toBeTruthy();
  });

  it("India: a local number with the 0 trunk prefix matches the client saved in E.164", async () => {
    const s = await salon({ country: "IN" });
    const m = inMobile();
    const c = await client(s.token, { firstName: "Lotus", phone: `+91${m}` });
    const l = await lead(s.token, { phone: `0${m.slice(0, 5)} ${m.slice(5)}` });
    expect(l.phoneE164).toBe(`+91${m}`);
    expect((await convert(s.token, l.id)).body).toMatchObject({ clientId: c.id, created: false });
  });

  it("a mixed-case email matches the client's email in any case", async () => {
    const s = await salon();
    const tag = `mx${Date.now()}`;
    const c = await client(s.token, { firstName: "Mixed", email: `${tag}.Case@Example.TEST` });
    const l = await lead(s.token, { email: `${tag.toUpperCase()}.CASE@example.test` });
    expect(l.email).toBe(`${tag}.case@example.test`);
    expect((await convert(s.token, l.id)).body).toMatchObject({ clientId: c.id, created: false });
  });

  it("a client with the same email but a different phone is matched by the email (record); the client's phone is left alone", async () => {
    const s = await salon();
    const [p1, p2] = [inMobile(), inMobile()];
    const email = `same.${p1}@example.test`;
    const c = await client(s.token, { firstName: "Emailmatch", phone: `+91${p1}`, email });
    const l = await lead(s.token, { phone: p2, email });
    const r = await convert(s.token, l.id);
    expect(r.body).toMatchObject({ clientId: c.id, created: false });
    expect((await q("SELECT phone_e164 FROM clients WHERE id = $1", [c.id]))[0].phone_e164).toBe(`+91${p1}`);
  });

  it("two clients matching the phone and the email separately: the phone match wins (record)", async () => {
    const s = await salon();
    const [p1, p2] = [inMobile(), inMobile()];
    const email = `split.${p1}@example.test`;
    const byEmail = await client(s.token, { firstName: "ByEmail", phone: `+91${p2}`, email });
    const byPhone = await client(s.token, { firstName: "ByPhone", phone: `+91${p1}` });
    const l = await lead(s.token, { phone: p1, email });
    expect((await convert(s.token, l.id)).body.clientId).toBe(byPhone.id);
    expect(byEmail.id).not.toBe(byPhone.id);
  });

  it("converting again after the linked client was deleted makes a new client (record)", async () => {
    const s = await salon();
    const l = await lead(s.token, { phone: inMobile() });
    const first = await convert(s.token, l.id);
    expect(first.body.created).toBe(true);
    expect((await call(h, "DELETE", `/clients/${first.body.clientId}`, { token: s.token })).status).toBeLessThan(300);
    expect((await call(h, "GET", `/leads/${l.id}`, { token: s.token })).body.clientId).toBeNull();
    const second = await convert(s.token, l.id);
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(true);
    expect(second.body.clientId).not.toBe(first.body.clientId);
    // and the third time it's the same as the second
    expect((await convert(s.token, l.id)).body).toMatchObject({ clientId: second.body.clientId, created: false });
  });

  it("a lead with neither phone nor email can't be converted, even after its phone is cleared", async () => {
    const s = await salon();
    const l = await lead(s.token, { phone: inMobile() });
    expect((await call(h, "PATCH", `/leads/${l.id}`, { token: s.token, body: { phone: null } })).status).toBe(200);
    const r = await convert(s.token, l.id);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("LEAD_NO_CONTACT");
    expect((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1 AND source = 'lead'", [s.tenantId]))[0].n).toBe(0);
  });

  it("converting twice returns the same client both times", async () => {
    const s = await salon();
    const l = await lead(s.token, { email: `twice.${Date.now()}@example.test` });
    const a = await convert(s.token, l.id);
    const b = await convert(s.token, l.id);
    expect([a.body.created, b.body.created]).toEqual([true, false]);
    expect(b.body.clientId).toBe(a.body.clientId);
  });

  it("leads with only the same email (no phone) converted at once make one client", async () => {
    // Converting takes the client-phone advisory lock only when there is a phone, and clients have no unique email,
    // so email-only converts can race. Four leads, four tries, to make the race likely to show.
    const s = await salon();
    const out: Array<{ email: string; clients: number }> = [];
    for (let round = 0; round < 4; round++) {
      const email = `race.${Date.now()}.${round}@example.test`;
      const leads = await Promise.all([1, 2, 3, 4].map((i) => lead(s.token, { name: `Race ${round}-${i}`, email })));
      const rs = await Promise.all(leads.map((l) => convert(s.token, l.id)));
      expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      out.push({ email, clients: (await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1 AND email = $2 AND deleted_at IS NULL", [s.tenantId, email]))[0].n });
    }
    expect(out.filter((o) => o.clients !== 1)).toEqual([]);
  });
});

describe("stages", () => {
  it("removing a stage with leads (no moveTo) moves them to the first other open stage; a won stage's leads too", async () => {
    const s = await salon();
    const list = await stages(s.token);
    const [newSt, contacted] = [list[0]!, list[1]!];
    const won = list.find((x) => x.kind === "won")!;
    const l1 = await lead(s.token, { stageId: contacted.id });
    const l2 = await lead(s.token, { stageId: contacted.id });
    const l3 = await lead(s.token, { stageId: won.id });
    expect((await call(h, "DELETE", `/lead-stages/${contacted.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/lead-stages/${won.id}`, { token: s.token })).status).toBe(204);
    for (const l of [l1, l2, l3]) expect((await call(h, "GET", `/leads/${l.id}`, { token: s.token })).body.stageId).toBe(newSt.id);
    const after = await stages(s.token);
    expect(after.find((x) => x.id === newSt.id)!.count).toBe(3);
    expect(after.map((x) => x.sort)).toEqual(after.map((_, i) => i));
  });

  it("moveTo a removed stage or another salon's stage is 404 and nothing moves", async () => {
    const s = await salon();
    const other = await salon();
    const list = await stages(s.token);
    const l = await lead(s.token, { stageId: list[1]!.id });
    expect((await call(h, "DELETE", `/lead-stages/${list[1]!.id}?moveTo=${(await stages(other.token))[0]!.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "DELETE", `/lead-stages/${list[2]!.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/lead-stages/${list[1]!.id}?moveTo=${list[2]!.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", `/leads/${l.id}`, { token: s.token })).body.stageId).toBe(list[1]!.id);
    expect((await call(h, "DELETE", `/lead-stages/${list[1]!.id}?moveTo=${list[1]!.id}`, { token: s.token })).status).toBe(400);
  });

  it("reorder: moving a stage renumbers all stages 0..n in the new order; a sort past the end puts it last", async () => {
    const s = await salon();
    const list = await stages(s.token);
    const lost = list.find((x) => x.kind === "lost")!;
    const r = await call(h, "PATCH", `/lead-stages/${lost.id}`, { token: s.token, body: { sort: 0 } });
    expect(r.status).toBe(200);
    const after = await stages(s.token);
    expect(after.map((x) => x.name)).toEqual(["Lost", "New", "Contacted", "Interested", "Booked"]);
    expect(after.map((x) => x.sort)).toEqual([0, 1, 2, 3, 4]);
    await call(h, "PATCH", `/lead-stages/${lost.id}`, { token: s.token, body: { sort: 100 } });
    const end = await stages(s.token);
    expect(end.map((x) => x.name)).toEqual(["New", "Contacted", "Interested", "Booked", "Lost"]);
    expect(end.map((x) => x.sort)).toEqual([0, 1, 2, 3, 4]);
  });

  it("another salon's stage id on a lead: /stage is 404; on PATCH /leads/:id it is dropped (record) and the stage doesn't change", async () => {
    const s = await salon();
    const other = await salon();
    const foreign = (await stages(other.token))[1]!.id;
    const l = await lead(s.token);
    expect((await call(h, "PATCH", `/leads/${l.id}/stage`, { token: s.token, body: { stageId: foreign } })).status).toBe(404);
    const onlyStage = await call(h, "PATCH", `/leads/${l.id}`, { token: s.token, body: { stageId: foreign } });
    expect(onlyStage.status).toBe(400);
    const withName = await call(h, "PATCH", `/leads/${l.id}`, { token: s.token, body: { stageId: foreign, name: "Renamed" } });
    expect(withName.status).toBe(200);
    expect(withName.body.stageId).toBe(l.stageId);
    expect((await q("SELECT stage_id FROM leads WHERE id = $1", [l.id]))[0].stage_id).toBe(l.stageId);
  });

  it("record: a second won stage can be added (no exactly-one-won rule)", async () => {
    const s = await salon();
    const r = await call(h, "POST", "/lead-stages", { token: s.token, body: { name: "Paid", kind: "won" } });
    expect(r.status).toBe(201);
    expect((await stages(s.token)).filter((x) => x.kind === "won").map((x) => x.name)).toEqual(["Booked", "Paid"]);
  });
});

describe("tasks", () => {
  const orig = Date.now.bind(Date);
  async function dueIds(tenantId: string, userId: string, due: "today" | "overdue" | "upcoming", nowIso: string) {
    const svc = h.app.get(TasksService);
    const delta = Date.parse(nowIso) - orig();
    const spy = jest.spyOn(Date, "now").mockImplementation(() => orig() + delta);
    try {
      const r = await svc.list({ tenantId, userId, role: "owner", membershipId: "", perms: [], modules: [] } as never, taskListSchema.parse({ due }));
      return r.data.map((t) => t.title).sort();
    } finally {
      spy.mockRestore();
    }
  }

  it("Toronto: due exactly at local midnight belongs to the day it starts, on the spring-forward and fall-back days", async () => {
    const s = await salon({ country: "CA", timezone: "America/Toronto" });
    // 2026-03-08: clocks go 02:00 → 03:00; local midnight is 05:00Z, the next one 04:00Z (23 h).
    for (const [title, dueAt] of [
      ["spring-before-midnight", "2026-03-08T04:59:59.999Z"],
      ["spring-midnight", "2026-03-08T05:00:00.000Z"],
      ["spring-last-ms", "2026-03-09T03:59:59.999Z"],
      ["spring-next-midnight", "2026-03-09T04:00:00.000Z"],
    ])
      await task(s.token, { title, dueAt });
    const now = "2026-03-08T16:00:00.000Z"; // noon EDT
    expect((await dueIds(s.tenantId, s.userId, "today", now)).filter((t) => t.startsWith("spring"))).toEqual(["spring-last-ms", "spring-midnight"]);
    expect((await dueIds(s.tenantId, s.userId, "overdue", now)).filter((t) => t.startsWith("spring"))).toEqual(["spring-before-midnight", "spring-midnight"]);
    expect((await dueIds(s.tenantId, s.userId, "upcoming", now)).filter((t) => t.startsWith("spring"))).toEqual(["spring-next-midnight"]);

    // 2026-11-01: clocks go 02:00 → 01:00; local midnight is 04:00Z, the next one 05:00Z (25 h).
    for (const [title, dueAt] of [
      ["fall-before-midnight", "2026-11-01T03:59:59.999Z"],
      ["fall-midnight", "2026-11-01T04:00:00.000Z"],
      ["fall-repeated-hour", "2026-11-01T06:30:00.000Z"],
      ["fall-last-ms", "2026-11-02T04:59:59.999Z"],
      ["fall-next-midnight", "2026-11-02T05:00:00.000Z"],
    ])
      await task(s.token, { title, dueAt });
    const fallNow = "2026-11-01T05:30:00.000Z"; // 01:30 EDT, the first time round
    expect((await dueIds(s.tenantId, s.userId, "today", fallNow)).filter((t) => t.startsWith("fall"))).toEqual(["fall-last-ms", "fall-midnight", "fall-repeated-hour"]);
    expect((await dueIds(s.tenantId, s.userId, "overdue", fallNow)).filter((t) => t.startsWith("fall"))).toEqual(["fall-before-midnight", "fall-midnight"]);
    expect((await dueIds(s.tenantId, s.userId, "upcoming", fallNow)).filter((t) => t.startsWith("fall"))).toEqual(["fall-next-midnight"]);
  });

  it("Kolkata: due exactly at local midnight (18:30Z the day before) is that day's", async () => {
    const s = await salon({ country: "IN", timezone: "Asia/Kolkata" });
    for (const [title, dueAt] of [
      ["k-before", "2026-12-07T18:29:59.999Z"],
      ["k-midnight", "2026-12-07T18:30:00.000Z"],
      ["k-next", "2026-12-08T18:30:00.000Z"],
    ])
      await task(s.token, { title, dueAt });
    const now = "2026-12-07T19:00:00.000Z"; // 00:30 IST on the 8th
    expect(await dueIds(s.tenantId, s.userId, "today", now)).toEqual(["k-midnight"]);
    expect(await dueIds(s.tenantId, s.userId, "overdue", now)).toEqual(["k-before", "k-midnight"]);
    expect(await dueIds(s.tenantId, s.userId, "upcoming", now)).toEqual(["k-next"]);
  });

  it("an assignee who is deactivated or from another salon is 404 on assigneeUserId (create and update)", async () => {
    const s = await salon();
    const other = await salon();
    const desk = await joinAs(h, s.token, "receptionist");
    const deskId = await userIdOf(desk.email);
    expect((await call(h, "PATCH", `/members/${await membershipOf(desk.email)}`, { token: s.token, body: { status: "disabled" } })).status).toBe(200);
    const t = await task(s.token);
    for (const who of [deskId, other.userId]) {
      const c = await call(h, "POST", "/tasks", { token: s.token, body: { title: "x", assigneeUserId: who } });
      expect(c.status).toBe(404);
      expect(c.body.error.fields.assigneeUserId).toBeTruthy();
      const u = await call(h, "PATCH", `/tasks/${t.id}`, { token: s.token, body: { assigneeUserId: who } });
      expect(u.status).toBe(404);
      expect(u.body.error.fields.assigneeUserId).toBeTruthy();
    }
    expect((await call(h, "GET", `/tasks/${t.id}`, { token: s.token })).body.assigneeUserId).toBe(s.userId);
  });

  it("a staff member can't see, change or remove a task neither assigned to nor made by them", async () => {
    const s = await salon();
    const a = await joinAs(h, s.token, "staff");
    const b = await joinAs(h, s.token, "staff");
    const aId = await userIdOf(a.email);
    const fromOwner = await task(s.token, { title: "For A from owner", assigneeUserId: aId });
    const aOwn = await task(a.token, { title: "A's own" });
    for (const id of [fromOwner.id, aOwn.id]) {
      expect((await call(h, "GET", `/tasks/${id}`, { token: b.token })).status).toBe(404);
      expect((await call(h, "PATCH", `/tasks/${id}`, { token: b.token, body: { status: "done" } })).status).toBe(404);
      expect((await call(h, "DELETE", `/tasks/${id}`, { token: b.token })).status).toBe(404);
    }
    expect((await call(h, "GET", "/tasks", { token: b.token })).body.data).toEqual([]);
    expect((await call(h, "GET", `/tasks/${fromOwner.id}`, { token: a.token })).status).toBe(200);
    // record: once A hands the owner's task to B, A (not its maker) no longer sees it
    const bId = await userIdOf(b.email);
    expect((await call(h, "PATCH", `/tasks/${fromOwner.id}`, { token: a.token, body: { assigneeUserId: bId } })).status).toBe(200);
    expect((await call(h, "GET", `/tasks/${fromOwner.id}`, { token: a.token })).status).toBe(404);
    expect((await call(h, "GET", `/tasks/${fromOwner.id}`, { token: b.token })).status).toBe(200);
  });
});

describe("activity", () => {
  it("connecting Meta never puts a token or code into the activity response", async () => {
    const s = await salon();
    const su = await call(h, "POST", "/dev/meta-leads/signup", { body: { pageName: "Tokenless Page" } });
    const r = await call(h, "POST", "/integrations/meta-leads", { token: s.token, body: { code: su.body.code, pageId: su.body.pages[0].id } });
    expect(r.status).toBe(200);
    const secrets = await meta.secrets(s.tenantId);
    expect(secrets?.pageToken).toBeTruthy();
    const act = await call(h, "GET", "/activity?limit=100", { token: s.token });
    expect(act.status).toBe(200);
    const text = JSON.stringify(act.body);
    expect(act.body.data.some((x: { action: string }) => x.action === "meta_leads.connect")).toBe(true);
    expect(text).not.toContain(secrets!.pageToken);
    expect(text).not.toMatch(/EAAfake/);
    expect(text).not.toContain(su.body.code);
    expect(text).not.toMatch(/accessToken|pageToken|config_enc|configEnc/i);
    for (const it of act.body.data) expect(it).not.toHaveProperty("diff");
    // the row itself also holds no token
    expect(JSON.stringify(await q("SELECT diff FROM audit_logs WHERE tenant_id = $1", [s.tenantId]))).not.toMatch(/EAAfake/);
  });

  it("pages through rows that share one timestamp without losing or repeating any", async () => {
    const s = await salon();
    const tag = `pager${Date.now()}`;
    await q(
      `INSERT INTO audit_logs (tenant_id, user_id, action, entity, diff, created_at)
       SELECT $1, $2, 'lead.update', 'lead', jsonb_build_object('name', $3 || '-' || g), '2026-12-01T10:00:00.123Z'
         FROM generate_series(1, 7) g`,
      [s.tenantId, s.userId, tag],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: { status: number; body: { data: Array<{ id: string; body: string }>; next: string | null } } = await call(h, "GET", `/activity?q=${tag}&limit=2${cursor ? `&cursor=${cursor}` : ""}`, { token: s.token });
      expect(r.status).toBe(200);
      seen.push(...r.body.data.map((x) => x.body));
      cursor = r.body.next;
      if (!cursor) break;
    }
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7].map((i) => `${tag}-${i}`).sort());
    expect((await call(h, "GET", "/activity?cursor=bm90LWEtY3Vyc29y", { token: s.token })).status).toBe(400);
  });

  it("filters: type, dates, and q only over what the feed shows (not hidden diff fields); % is literal; sign-ins hidden", async () => {
    const s = await salon();
    const tag = `flt${Date.now()}`;
    const rows: Array<[string, string, Record<string, unknown>, string]> = [
      ["lead.create", "lead", { name: `${tag} lead` }, "2026-11-10T10:00:00Z"],
      ["task.create", "task", { title: `${tag} task` }, "2026-11-11T10:00:00Z"],
      ["client.update", "client", { name: `${tag} client`, secretNote: `${tag}zzhidden` }, "2026-11-12T10:00:00Z"],
      ["service.update", "service", { name: `${tag} 100% service` }, "2026-11-13T10:00:00Z"],
      ["auth.login", "user", { name: `${tag} login` }, "2026-11-13T11:00:00Z"],
    ];
    for (const [action, entity, diff, atIso] of rows)
      await q("INSERT INTO audit_logs (tenant_id, user_id, action, entity, diff, created_at) VALUES ($1, $2, $3, $4, $5, $6)", [s.tenantId, s.userId, action, entity, JSON.stringify(diff), atIso]);
    const get = async (qs: string) => {
      const r = await call(h, "GET", `/activity?limit=100&${qs}`, { token: s.token });
      expect(r.status).toBe(200);
      return (r.body.data as Array<{ action: string; type: string }>).filter((x) => x.action !== "auth.register" && x.action !== "tenant.create");
    };
    expect((await get(`q=${tag}`)).map((x) => x.action).sort()).toEqual(["client.update", "lead.create", "service.update", "task.create"]);
    expect((await get(`q=${tag}&type=deal`)).map((x) => x.action)).toEqual(["lead.create"]);
    expect((await get(`q=${tag}&type=task`)).map((x) => x.action)).toEqual(["task.create"]);
    expect((await get(`q=${tag}&type=contact`)).map((x) => x.action)).toEqual(["client.update"]);
    expect((await get(`q=${tag}&type=system`)).map((x) => x.action)).toEqual(["service.update"]);
    expect(await get(`q=${tag}zzhidden`)).toEqual([]);
    expect((await get(`q=${encodeURIComponent(`${tag} 100%`)}`)).map((x) => x.action)).toEqual(["service.update"]);
    expect((await get(`q=${encodeURIComponent(`${tag} 1_0`)}`)).map((x) => x.action)).toEqual([]);
    expect((await get(`q=${tag}&from=${encodeURIComponent("2026-11-11T10:00:00Z")}&to=${encodeURIComponent("2026-11-13T10:00:00Z")}`)).map((x) => x.action)).toEqual(["client.update", "task.create"]);
    expect((await call(h, "GET", "/activity?type=nope", { token: s.token })).status).toBe(400);
    expect((await call(h, "GET", "/activity?from=yesterday", { token: s.token })).status).toBe(400);
  });
});

describe("search", () => {
  const search = async (token: string, text: string, extra = "") => {
    const r = await call(h, "GET", `/search?q=${encodeURIComponent(text)}${extra}`, { token });
    expect([text, r.status, r.status === 200 ? null : r.body]).toEqual([text, 200, null]);
    return r.body as Record<"clients" | "appointments" | "leads" | "tasks" | "products", Array<{ id: string; title: string }>>;
  };

  it("%, _ and \\ are literal (contains for 3+ characters, prefix-only under 3)", async () => {
    const s = await salon();
    const tag = `bs${Date.now()}`;
    const back = await task(s.token, { title: `${tag} back\\slash` });
    await task(s.token, { title: `${tag} backslash` });
    await task(s.token, { title: `${tag} 100 percent` });
    const pct = await task(s.token, { title: `${tag} 100% sure` });
    const und = await task(s.token, { title: `${tag} a_b` });
    await task(s.token, { title: `${tag} axb` });
    await task(s.token, { title: "xb literal" });
    await task(s.token, { title: "sx literal" });
    expect((await search(s.token, "k\\s")).tasks.map((x) => x.id)).toEqual([back.id]);
    expect((await search(s.token, "\\sl")).tasks.map((x) => x.id)).toEqual([back.id]);
    expect((await search(s.token, "00%")).tasks.map((x) => x.id)).toEqual([pct.id]);
    expect((await search(s.token, "% s")).tasks.map((x) => x.id)).toEqual([pct.id]);
    expect((await search(s.token, "a_b")).tasks.map((x) => x.id)).toEqual([und.id]);
    // two characters are a prefix: "_b" and "%s" must not act as wildcards ("xb literal", "sx literal")
    expect((await search(s.token, "_b")).tasks).toEqual([]);
    expect((await search(s.token, "%s")).tasks).toEqual([]);
    expect((await search(s.token, "\\x")).tasks).toEqual([]);
  });

  it("a one-character query is refused on q; two characters match name prefixes only, within the per-group limit", async () => {
    const s = await salon();
    for (let i = 0; i < 7; i++) await task(s.token, { title: `Zeta item ${i}` });
    await task(s.token, { title: "Item zeta inside" });
    const one = await call(h, "GET", "/search?q=z", { token: s.token });
    expect(one.status).toBe(400);
    expect(one.body.error.fields.q).toBeTruthy();
    expect((await call(h, "GET", `/search?q=${encodeURIComponent("%")}`, { token: s.token })).status).toBe(400);
    const r = await search(s.token, "ze");
    for (const g of Object.values(r)) expect(g.length).toBeLessThanOrEqual(5);
    expect(r.tasks).toHaveLength(5);
    expect(r.tasks.every((x) => x.title.startsWith("Zeta"))).toBe(true);
  });

  it("a phone-like query puts the exact phone's client first (India local, Canada formatted)", async () => {
    const s = await salon({ country: "IN" });
    const m = inMobile();
    const exact = await client(s.token, { firstName: "Exact", lastName: "Phone", phone: `+91${m}` });
    const named = await client(s.token, { firstName: m, lastName: "Named", phone: `+91${inMobile()}` });
    const r = await search(s.token, m);
    expect(r.clients.map((x) => x.id)).toEqual([exact.id, named.id]);
    expect((await search(s.token, `${m.slice(0, 5)} ${m.slice(5)}`)).clients[0]!.id).toBe(exact.id);
    expect((await search(s.token, `+91 ${m}`)).clients[0]!.id).toBe(exact.id);

    const ca = await salon({ country: "CA", timezone: "America/Toronto" });
    const local = caLocal();
    const cac = await client(ca.token, { firstName: "Maple", lastName: "Exact", phone: `+1${local}` });
    const r2 = await search(ca.token, `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}`);
    expect(r2.clients[0]?.id).toBe(cac.id);
  });

  it("per-group limits: ?limit=3 caps each group; 0 and 21 are refused", async () => {
    const s = await salon();
    for (let i = 0; i < 5; i++) {
      await client(s.token, { firstName: "Lumen", lastName: `C${i}`, phone: `+91${inMobile()}` });
      await lead(s.token, { name: `Lumen L${i}` });
      await task(s.token, { title: `Lumen T${i}` });
      expect((await call(h, "POST", "/inventory/products", { token: s.token, body: { name: `Lumen P${i}`, sellPrice: "10" } })).status).toBe(201);
    }
    const r = await search(s.token, "lumen", "&limit=3");
    expect([r.clients.length, r.leads.length, r.tasks.length, r.products.length]).toEqual([3, 3, 3, 3]);
    expect((await call(h, "GET", "/search?q=lumen&limit=0", { token: s.token })).status).toBe(400);
    expect((await call(h, "GET", "/search?q=lumen&limit=21", { token: s.token })).status).toBe(400);
  });

  it("deleted clients, leads, tasks and products are not found", async () => {
    const s = await salon();
    const c = await client(s.token, { firstName: "Vesper", lastName: "Gone", phone: `+91${inMobile()}` });
    const l = await lead(s.token, { name: "Vesper Gone" });
    const t = await task(s.token, { title: "Vesper Gone" });
    const p = await call(h, "POST", "/inventory/products", { token: s.token, body: { name: "Vesper Gone", sellPrice: "10" } });
    const before = await search(s.token, "vesper");
    expect([before.clients.length, before.leads.length, before.tasks.length, before.products.length]).toEqual([1, 1, 1, 1]);
    expect((await call(h, "DELETE", `/clients/${c.id}`, { token: s.token })).status).toBeLessThan(300);
    expect((await call(h, "DELETE", `/leads/${l.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/tasks/${t.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/inventory/products/${p.body.id}`, { token: s.token })).status).toBeLessThan(300);
    expect(Object.values(await search(s.token, "vesper")).flat()).toEqual([]);
  });

  it("products are hidden without the inventory module, leads without crm", async () => {
    const s = await salon();
    await call(h, "POST", "/inventory/products", { token: s.token, body: { name: "Orrin Balm", sellPrice: "10" } });
    await lead(s.token, { name: "Orrin Lead" });
    expect((await search(s.token, "orrin")).products).toHaveLength(1);
    // as a modules change does: the row, then the cached memberships
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'inventory') WHERE id = $1", [s.tenantId]);
    await h.app.get(MembershipCache).invalidate(s.tenantId);
    const r = await search(s.token, "orrin");
    expect(r.products).toEqual([]);
    expect(r.leads).toHaveLength(1);
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'crm') WHERE id = $1", [s.tenantId]);
    await h.app.get(MembershipCache).invalidate(s.tenantId);
    expect((await search(s.token, "orrin")).leads).toEqual([]);
  });
});
