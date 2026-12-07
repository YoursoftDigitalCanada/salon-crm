import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const add = async (token: string, body: Record<string, unknown>) => {
  const r = await call(h, "POST", "/clients", { token, body });
  if (r.status !== 201) throw new Error(`create client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; name: string };
};
type Pair = { reasons: string[]; nameSimilarity: number; clients: { id: string; name: string }[] };
const pairNames = (data: Pair[]) => data.map((p) => p.clients.map((c) => c.name).sort().join(" + "));

describe("possible duplicates", () => {
  it("flags the same email, a phone saved with another country code, and alike names; not namesakes with their own numbers", async () => {
    const o = await register(h);
    await add(o.token, { firstName: "Priya", lastName: "Sharma", email: "priya@x.test" });
    await add(o.token, { firstName: "P", lastName: "Sharma", email: "PRIYA@x.test" });
    await add(o.token, { firstName: "Meera", lastName: "Iyer", phone: "+919876543210" });
    await add(o.token, { firstName: "Mira", phone: "+19876543210" });
    await add(o.token, { firstName: "Aarav", lastName: "Mehta" });
    await add(o.token, { firstName: "Aarav", lastName: "Mehtaa" });
    await add(o.token, { firstName: "Rahul", lastName: "Kumar", phone: "+919800000011" });
    await add(o.token, { firstName: "Rahul", lastName: "Kumar", phone: "+919800000012" });
    await add(o.token, { firstName: "Completely", lastName: "Different" });
    const gone = await add(o.token, { firstName: "Aarav", lastName: "Mehta" });
    await call(h, "DELETE", `/clients/${gone.id}`, { token: o.token });

    const r = await call(h, "GET", "/clients/duplicates", { token: o.token });
    expect(r.status).toBe(200);
    const data = r.body.data as Pair[];
    expect(pairNames(data).sort()).toEqual(["Aarav Mehta + Aarav Mehtaa", "Meera Iyer + Mira", "P Sharma + Priya Sharma"]);
    const byName = Object.fromEntries(data.map((p) => [pairNames([p])[0], p]));
    expect(byName["P Sharma + Priya Sharma"]!.reasons).toContain("same_email");
    expect(byName["Meera Iyer + Mira"]!.reasons).toEqual(["same_phone"]);
    expect(byName["Aarav Mehta + Aarav Mehtaa"]!.reasons).toEqual(["similar_name"]);
    // Exact matches come before name-only ones.
    expect(data[data.length - 1]!.reasons).toEqual(["similar_name"]);

    const meera = data.find((p) => p.reasons.includes("same_phone"))!.clients[0]!;
    expect(pairNames((await call(h, "GET", `/clients/${meera.id}/duplicates`, { token: o.token })).body.data)).toEqual(["Meera Iyer + Mira"]);
  });

  it("only people who see every client can look for duplicates; another salon sees none of ours", async () => {
    const o = await register(h);
    const c = await add(o.token, { firstName: "Asha", email: "a@x.test" });
    await add(o.token, { firstName: "Asha", email: "a@x.test" });
    const staff = await joinAs(h, o.token, "staff");
    expect((await call(h, "GET", "/clients/duplicates", { token: staff.token })).status).toBe(403);
    const recep = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "GET", "/clients/duplicates", { token: recep.token })).body.data).toHaveLength(1);
    const outsider = await register(h);
    expect((await call(h, "GET", "/clients/duplicates", { token: outsider.token })).body.data).toEqual([]);
    await expectIsolated(h, outsider.token, [{ method: "GET", url: `/clients/${c.id}/duplicates` }]);
  });
});

describe("merge", () => {
  it("moves every kind of history to the kept client, fills its blanks, adds up totals, and removes the others", async () => {
    const o = await register(h);
    const t = o.body.tenant.id as string;
    const branch = (await call(h, "GET", "/branches", { token: o.token })).body.data[0].id as string;
    const vip = (await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP" } })).body.id;
    const bridal = (await call(h, "POST", "/tags", { token: o.token, body: { name: "Bridal" } })).body.id;
    const keep = await add(o.token, { firstName: "Priya", lastName: "Sharma", tagIds: [vip], notes: "Likes tea" });
    const dupe = await add(o.token, { firstName: "Priya", phone: "+919800000021", email: "priya@x.test", birthday: "1990-05-01", gender: "female", optInWhatsapp: true, tagIds: [vip, bridal], notes: "Sensitive scalp" });
    const friend = await add(o.token, { firstName: "Friend", referredByClientId: dupe.id });

    await call(h, "POST", `/clients/${dupe.id}/notes`, { token: o.token, body: { body: "Allergic to PPD", kind: "allergy" } });
    await q("INSERT INTO sales (tenant_id, branch_id, client_id, status, total, closed_at) VALUES ($1, $2, $3, 'paid', 1500, now() - interval '3 days')", [t, branch, dupe.id]);
    await q("INSERT INTO sales (tenant_id, branch_id, client_id, status, total, closed_at) VALUES ($1, $2, $3, 'paid', 500, now() - interval '30 days')", [t, branch, keep.id]);
    await q("INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, starts_at, ends_at) VALUES ($1, $2, $3, 'M1', now() + interval '1 day', now() + interval '1 day 1 hour')", [t, branch, dupe.id]);
    const camp = (await q("INSERT INTO campaigns (tenant_id, name, channel) VALUES ($1, 'Diwali', 'whatsapp') RETURNING id", [t]))[0].id;
    await q("INSERT INTO campaign_recipients (tenant_id, campaign_id, client_id) VALUES ($1, $2, $3), ($1, $2, $4)", [t, camp, keep.id, dupe.id]);
    await q("INSERT INTO loyalty_ledger (tenant_id, client_id, points, reason, note) VALUES ($1, $2, 40, 'adjust', 'Welcome')", [t, dupe.id]);
    await q("UPDATE clients SET loyalty_points = 40, wallet_balance = 250, no_show_count = 1 WHERE id = $1", [dupe.id]);
    await q("UPDATE clients SET loyalty_points = 10 WHERE id = $1", [keep.id]);

    const r = await call(h, "POST", "/clients/merge", { token: o.token, body: { keepId: keep.id, mergeIds: [dupe.id] } });
    expect(r.status).toBe(200);
    expect(r.body.merged).toEqual([dupe.id]);
    expect(r.body.client).toMatchObject({
      id: keep.id,
      name: "Priya Sharma",
      phone: "+919800000021",
      email: "priya@x.test",
      birthday: "1990-05-01",
      gender: "female",
      optInWhatsapp: true,
      notes: "Likes tea\n\nSensitive scalp",
      visitsCount: 2,
      totalSpent: "2000.00",
      loyaltyPoints: 50,
      walletBalance: "250.00",
      noShowCount: 1,
    });
    expect(r.body.client.tags.map((x: { name: string }) => x.name)).toEqual(["Bridal", "VIP"]);
    expect(new Date(r.body.client.lastVisitAt).getTime()).toBeGreaterThan(Date.now() - 4 * 86_400_000);

    // History followed the kept client.
    const count = async (table: string, client: string) => Number((await q(`SELECT count(*) AS n FROM ${table} WHERE client_id = $1`, [client]))[0].n);
    for (const table of ["sales", "appointments", "loyalty_ledger", "client_notes"]) expect([table, await count(table, dupe.id)]).toEqual([table, 0]);
    expect(await count("sales", keep.id)).toBe(2);
    expect(await count("appointments", keep.id)).toBe(1);
    // In the same campaign twice: one row stays, no unique-key error.
    expect(await count("campaign_recipients", keep.id)).toBe(1);
    expect((await call(h, "GET", `/clients/${keep.id}/notes`, { token: o.token })).body.data.map((n: { body: string }) => n.body)).toEqual(["Allergic to PPD"]);
    expect((await call(h, "GET", `/clients/${friend.id}`, { token: o.token })).body.referredByClientId).toBe(keep.id);

    // The merged record is gone from every list, and the merge is in the audit log.
    expect((await call(h, "GET", `/clients/${dupe.id}`, { token: o.token })).status).toBe(404);
    expect((await call(h, "GET", "/clients", { token: o.token })).body.total).toBe(2);
    const audit = await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'client.merge'", [t]);
    expect(audit[0].diff).toMatchObject({ merged: [{ id: dupe.id, phone: "+919800000021" }], moved: { sales: 1, appointments: 1, client_notes: 1, loyalty_ledger: 1 } });
    expect(audit[0].diff.filled).toEqual(expect.arrayContaining(["phoneE164", "email", "birthday", "gender", "optInWhatsapp"]));
    // Paid sales still drive the stats afterwards (the sales trigger sees the kept client).
    await q("INSERT INTO sales (tenant_id, branch_id, client_id, status, total, closed_at) VALUES ($1, $2, $3, 'paid', 100, now())", [t, branch, keep.id]);
    expect((await call(h, "GET", `/clients/${keep.id}`, { token: o.token })).body).toMatchObject({ visitsCount: 3, totalSpent: "2100.00" });
  });

  it("merges several at once; the kept client's own details win; a client referred by a merged one is handled", async () => {
    const o = await register(h);
    const keep = await add(o.token, { firstName: "Neha", email: "neha@keep.test", phone: "+919800000031" });
    const b = await add(o.token, { firstName: "Neha B", email: "neha@b.test", lastName: "Verma" });
    const c = await add(o.token, { firstName: "Neha C", phone: "+919800000032", lastName: "Other" });
    await call(h, "PATCH", `/clients/${keep.id}`, { token: o.token, body: { referredByClientId: b.id } });
    const r = await call(h, "POST", "/clients/merge", { token: o.token, body: { keepId: keep.id, mergeIds: [c.id, b.id] } });
    expect(r.status).toBe(200);
    // Blanks fill from the oldest merged record first (B was created before C).
    expect(r.body.client).toMatchObject({ firstName: "Neha", email: "neha@keep.test", phone: "+919800000031", lastName: "Verma", referredByClientId: null });
    expect((await call(h, "GET", "/clients", { token: o.token })).body.total).toBe(1);
    // The merged numbers are free again.
    expect((await call(h, "POST", "/clients", { token: o.token, body: { firstName: "New", phone: "+919800000032" } })).status).toBe(201);
  });

  it("refuses bad requests and missing clients; staff can't merge; another salon gets 404", async () => {
    const o = await register(h);
    const a = await add(o.token, { firstName: "A" });
    const b = await add(o.token, { firstName: "B" });
    const merge = (body: unknown, token = o.token) => call(h, "POST", "/clients/merge", { token, body });
    expect((await merge({ keepId: a.id, mergeIds: [a.id] })).body.error.fields.mergeIds).toEqual(["Can't merge a client into itself"]);
    expect((await merge({ keepId: a.id, mergeIds: [b.id, b.id] })).body.error.fields.mergeIds).toEqual(["Listed twice"]);
    expect((await merge({ keepId: a.id, mergeIds: [] })).status).toBe(400);
    expect((await merge({ keepId: a.id, mergeIds: Array.from({ length: 11 }, (_, i) => `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`) })).status).toBe(400);
    const missing = await merge({ keepId: a.id, mergeIds: [b.id, "00000000-0000-4000-8000-000000000000"] });
    expect(missing.status).toBe(404);
    expect(missing.body.error.fields.mergeIds).toBeDefined();
    // Nothing happened: B is still there.
    expect((await call(h, "GET", `/clients/${b.id}`, { token: o.token })).status).toBe(200);
    const staff = await joinAs(h, o.token, "staff");
    expect((await merge({ keepId: a.id, mergeIds: [b.id] }, staff.token)).status).toBe(403);

    const outsider = await register(h);
    const theirs = await add(outsider.token, { firstName: "Theirs" });
    expect((await merge({ keepId: theirs.id, mergeIds: [a.id] }, outsider.token)).status).toBe(404);
    expect((await merge({ keepId: a.id, mergeIds: [theirs.id] })).status).toBe(404);
    expect((await merge({ keepId: theirs.id, mergeIds: [b.id] })).status).toBe(404);
    expect((await call(h, "GET", "/clients", { token: o.token })).body.total).toBe(2);
  });

  it("two merges racing over the same client: one wins, the other finds it gone", async () => {
    const o = await register(h);
    const a = await add(o.token, { firstName: "A" });
    const b = await add(o.token, { firstName: "B" });
    const c = await add(o.token, { firstName: "C" });
    const rs = await Promise.all([
      call(h, "POST", "/clients/merge", { token: o.token, body: { keepId: a.id, mergeIds: [c.id] } }),
      call(h, "POST", "/clients/merge", { token: o.token, body: { keepId: b.id, mergeIds: [c.id] } }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 404]);
    expect((await call(h, "GET", "/clients", { token: o.token })).body.total).toBe(2);
  });
});
