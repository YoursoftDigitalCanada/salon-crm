import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
type Ev = { id: string; type: string; at: string; [k: string]: unknown };

describe("client timeline", () => {
  let token: string;
  let clientId: string;
  beforeAll(async () => {
    const o = await register(h);
    token = o.token;
    const t = o.body.tenant.id as string;
    const branch = (await call(h, "GET", "/branches", { token })).body.data[0].id as string;
    const svc = (await call(h, "POST", "/services", { token, body: { name: "Haircut", durationMin: 30, price: "400" } })).body.id;
    const staff = (await call(h, "POST", "/staff", { token, body: { name: "Rahul" } })).body.id;
    clientId = (await call(h, "POST", "/clients", { token, body: { firstName: "Neha", source: "walk-in" } })).body.id;
    const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    // One of each kind, at known times (days from now).
    await call(h, "POST", `/clients/${clientId}/notes`, { token, body: { body: "Allergic to PPD", kind: "allergy" } });
    const appt = (await q("INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, starts_at, ends_at, status) VALUES ($1,$2,$3,'T1',$4,$5,'completed') RETURNING id", [t, branch, clientId, at(-10), at(-9.98)]))[0].id;
    await q("INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min) VALUES ($1,$2,$3,$4,$5,$6,30)", [t, appt, svc, staff, at(-10), new Date(Date.now() - 10 * 86_400_000 + 1_800_000).toISOString()]);
    await q("INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, starts_at, ends_at) VALUES ($1,$2,$3,'T2',$4,$5)", [t, branch, clientId, at(5), at(5.02)]);
    await q("INSERT INTO sales (tenant_id, branch_id, client_id, status, total, closed_at, invoice_no) VALUES ($1,$2,$3,'paid',400,$4,'INV-1')", [t, branch, clientId, at(-9)]);
    await q("INSERT INTO reviews (tenant_id, client_id, rating, comment, created_at) VALUES ($1,$2,5,'Lovely',$3)", [t, clientId, at(-8)]);
    await q("INSERT INTO calls (tenant_id, client_id, direction, from_e164, to_e164, provider, status, duration_s, started_at) VALUES ($1,$2,'inbound','+919800000001','+918000000000','exotel','completed',95,$3)", [t, clientId, at(-7)]);
    const form = (await q("INSERT INTO consent_forms (tenant_id, name, body_html) VALUES ($1,'Chemical services','<p>x</p>') RETURNING id", [t]))[0].id;
    await q("INSERT INTO consent_signatures (tenant_id, form_id, client_id, signature_url, signed_at) VALUES ($1,$2,$3,'private/x.png',$4)", [t, form, clientId, at(-6)]);
    await q("INSERT INTO notification_log (tenant_id, client_id, event, channel, recipient, dedupe_key, status, created_at, sent_at) VALUES ($1,$2,'appointment.reminder','whatsapp','+919800000001','k1','delivered',$3,$3)", [t, clientId, at(-5)]);
    // Removed things stay out.
    await q("INSERT INTO sales (tenant_id, branch_id, client_id, status, total, closed_at, deleted_at) VALUES ($1,$2,$3,'void',1,$4,now())", [t, branch, clientId, at(-4)]);
  });
  const get = (query = "") => call(h, "GET", `/clients/${clientId}/timeline${query}`, { token });

  it("lists every kind of event newest first, upcoming appointments on top", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect((r.body.data as Ev[]).map((e) => e.type)).toEqual(["appointment", "note", "created", "message", "consent", "call", "review", "sale", "appointment"]);
    expect(r.body.next).toBeNull();
    const by = (type: string) => (r.body.data as Ev[]).filter((e) => e.type === type);
    expect(by("appointment")[1]).toMatchObject({ status: "completed", refCode: "T1", services: [{ service: "Haircut", staff: "Rahul" }] });
    expect(by("sale")[0]).toMatchObject({ status: "paid", total: "400.00", invoiceNo: "INV-1" });
    expect(by("note")[0]).toMatchObject({ kind: "allergy", body: "Allergic to PPD", author: "Test Owner" });
    expect(by("call")[0]).toMatchObject({ direction: "inbound", durationS: 95 });
    expect(by("consent")[0]).toMatchObject({ form: "Chemical services" });
    expect(by("message")[0]).toMatchObject({ channel: "whatsapp", status: "delivered" });
    expect(by("review")[0]).toMatchObject({ rating: 5, comment: "Lovely" });
    expect(by("created")[0]).toMatchObject({ source: "walk-in" });
  });

  it("pages with a cursor without repeats or gaps, and filters by type", async () => {
    const all = ((await get()).body.data as Ev[]).map((e) => e.id);
    const seen: string[] = [];
    let next: string | null = null;
    do {
      const r = await get(`?limit=2${next ? `&before=${next}` : ""}`);
      expect(r.status).toBe(200);
      seen.push(...(r.body.data as Ev[]).map((e) => e.id));
      next = r.body.next;
    } while (next);
    expect(seen).toEqual(all);
    expect(((await get("?types=sale,review")).body.data as Ev[]).map((e) => e.type)).toEqual(["review", "sale"]);
    for (const bad of ["?types=gossip", "?limit=0", "?limit=101", "?before=nope", `?before=${Buffer.from("2026-01-01T00:00:00Z|x").toString("base64url")}`])
      expect([bad, (await get(bad)).status]).toEqual([bad, 400]);
  });

  it("follows who may see the client: staff only for their own, another salon 404", async () => {
    const o = await register(h);
    const c = (await call(h, "POST", "/clients", { token: o.token, body: { firstName: "X" } })).body.id;
    const staff = await joinAs(h, o.token, "staff");
    expect((await call(h, "GET", `/clients/${c}/timeline`, { token: staff.token })).status).toBe(404);
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [{ method: "GET", url: `/clients/${clientId}/timeline` }]);
  });
});
