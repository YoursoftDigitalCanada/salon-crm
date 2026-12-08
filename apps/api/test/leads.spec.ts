// Phase 14 leads (PLAN.md §2F, §6 "CRUD /leads, PATCH /leads/:id/stage, POST /leads/:id/convert", CRUD /lead-stages):
// the pipeline's stages (New, Contacted, Interested, Booked, Lost), leads with a phone kept in E.164, moving between
// stages, converting to a client (found by phone, then email, never a deleted one; the same client twice; two at
// once give one), permissions, the audit trail and salon isolation.
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
let n = 0;
/** A fresh Indian mobile number, as typed (the salon is in India). */
const mobile = () => `98${String(Date.now() % 10_000_000).padStart(7, "0")}${++n % 10}`;

interface Salon {
  token: string;
  tenantId: string;
}
async function salon(): Promise<Salon> {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { token: o.token, tenantId };
}
async function stages(s: Salon) {
  const r = await call(h, "GET", "/lead-stages", { token: s.token });
  expect(r.status).toBe(200);
  return r.body.data as Array<{ id: string; name: string; kind: string; sort: number; count: number }>;
}
async function lead(s: Salon, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/leads", { token: s.token, body: { name: "Asha Rao", phone: mobile(), ...body } });
  if (r.status !== 201) throw new Error(`lead: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; phoneE164: string | null; stageId: string; stage: { name: string }; clientId: string | null; email: string | null };
}

describe("lead stages", () => {
  it("a new salon has New, Contacted, Interested, Booked (won), Lost", async () => {
    const s = await salon();
    const list = await stages(s);
    expect(list.map((x) => [x.name, x.kind])).toEqual([
      ["New", "open"],
      ["Contacted", "open"],
      ["Interested", "open"],
      ["Booked", "won"],
      ["Lost", "lost"],
    ]);
  });

  it("managers add, rename, reorder and remove stages; names are unique; leads move off a removed stage", async () => {
    const s = await salon();
    const add = await call(h, "POST", "/lead-stages", { token: s.token, body: { name: "Trial", kind: "open", sort: 1 } });
    expect(add.status).toBe(201);
    const trial = (add.body.data as Array<{ id: string; name: string }>).find((x) => x.name === "Trial")!;
    expect((await stages(s)).map((x) => x.name).slice(0, 3)).toEqual(["New", "Trial", "Contacted"]);
    const dup = await call(h, "POST", "/lead-stages", { token: s.token, body: { name: "trial" } });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("STAGE_NAME_TAKEN");
    const bad = await call(h, "POST", "/lead-stages", { token: s.token, body: { name: "" } });
    expect(bad.status).toBe(400);
    const ren = await call(h, "PATCH", `/lead-stages/${trial.id}`, { token: s.token, body: { name: "Consultation" } });
    expect(ren.status).toBe(200);
    expect(ren.body.data.find((x: { id: string }) => x.id === trial.id).name).toBe("Consultation");

    const l = await lead(s, { stageId: trial.id });
    const first = (await stages(s))[0]!;
    const del = await call(h, "DELETE", `/lead-stages/${trial.id}?moveTo=${first.id}`, { token: s.token });
    expect(del.status).toBe(204);
    const after = await call(h, "GET", `/leads/${l.id}`, { token: s.token });
    expect(after.body.stageId).toBe(first.id);
    expect((await stages(s)).some((x) => x.id === trial.id)).toBe(false);
  });

  it("the last open stage can't be removed or turned into won/lost", async () => {
    const s = await salon();
    const list = await stages(s);
    const open = list.filter((x) => x.kind === "open");
    for (const x of open.slice(1)) expect((await call(h, "DELETE", `/lead-stages/${x.id}`, { token: s.token })).status).toBe(204);
    const last = open[0]!;
    expect((await call(h, "DELETE", `/lead-stages/${last.id}`, { token: s.token })).status).toBe(400);
    expect((await call(h, "PATCH", `/lead-stages/${last.id}`, { token: s.token, body: { kind: "won" } })).status).toBe(400);
  });

  it("receptionists read stages but can't change them (settings.manage)", async () => {
    const s = await salon();
    const rec = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/lead-stages", { token: rec.token })).status).toBe(200);
    expect((await call(h, "POST", "/lead-stages", { token: rec.token, body: { name: "X" } })).status).toBe(403);
  });
});

describe("leads", () => {
  it("creates a lead in the first open stage with the phone in E.164, lists, filters and edits it, audited", async () => {
    const s = await salon();
    const phone = mobile();
    const l = await lead(s, { name: "Meera Shah", phone, email: "Meera@Example.test", value: "1500", serviceInterest: "Balayage" });
    expect(l.phoneE164).toBe(`+91${phone}`);
    expect(l.stage.name).toBe("New");
    expect(l.email).toBe("meera@example.test");

    await lead(s, { name: "Kiran Iyer", phone: null, email: "kiran@example.test", value: 200 });
    const all = await call(h, "GET", "/leads", { token: s.token });
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(2);
    const byValue = await call(h, "GET", "/leads?sort=value_desc", { token: s.token });
    expect(byValue.body.data[0].name).toBe("Meera Shah");
    const found = await call(h, "GET", "/leads?q=meera", { token: s.token });
    expect(found.body.data.map((x: { id: string }) => x.id)).toEqual([l.id]);
    const page = await call(h, "GET", "/leads?limit=1", { token: s.token });
    expect(page.body.data).toHaveLength(1);
    expect(page.body.next).toBeTruthy();
    const page2 = await call(h, "GET", `/leads?limit=1&cursor=${page.body.next}`, { token: s.token });
    expect(page2.body.data).toHaveLength(1);
    expect(page2.body.data[0].id).not.toBe(page.body.data[0].id);

    const up = await call(h, "PATCH", `/leads/${l.id}`, { token: s.token, body: { notes: "Called back", value: "2000.50" } });
    expect(up.status).toBe(200);
    expect(up.body.value).toBe("2000.50");
    const audit = await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND entity_id = $2 ORDER BY created_at", [s.tenantId, l.id]);
    expect(audit.map((r) => r.action)).toEqual(["lead.create", "lead.update"]);
  });

  it("rejects a bad phone, email, value or empty name with field errors", async () => {
    const s = await salon();
    for (const body of [{ name: "" }, { name: "A", phone: "12" }, { name: "A", email: "nope" }, { name: "A", value: "-1" }]) {
      const r = await call(h, "POST", "/leads", { token: s.token, body });
      expect(r.status).toBe(400);
      expect(r.body.error.fields).toBeTruthy();
    }
    const l = await lead(s);
    expect((await call(h, "PATCH", `/leads/${l.id}`, { token: s.token, body: {} })).status).toBe(400);
  });

  it("moves between stages (won, lost with a reason), audited with the stage names", async () => {
    const s = await salon();
    const list = await stages(s);
    const l = await lead(s);
    const won = list.find((x) => x.kind === "won")!;
    const lost = list.find((x) => x.kind === "lost")!;
    const m1 = await call(h, "PATCH", `/leads/${l.id}/stage`, { token: s.token, body: { stageId: won.id } });
    expect(m1.status).toBe(200);
    expect(m1.body.stage.name).toBe("Booked");
    const m2 = await call(h, "PATCH", `/leads/${l.id}/stage`, { token: s.token, body: { stageId: lost.id, lostReason: "Too far" } });
    expect(m2.body.lostReason).toBe("Too far");
    const won2 = await call(h, "GET", "/leads?status=lost", { token: s.token });
    expect(won2.body.data.map((x: { id: string }) => x.id)).toEqual([l.id]);
    const rows = await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND entity_id = $2 AND action = 'lead.stage' ORDER BY created_at", [s.tenantId, l.id]);
    expect(rows.map((r) => [r.diff.from, r.diff.to, r.diff.kind])).toEqual([
      ["New", "Booked", "won"],
      ["Booked", "Lost", "lost"],
    ]);
    const other = await salon();
    const foreign = (await stages(other))[0]!;
    expect((await call(h, "PATCH", `/leads/${l.id}/stage`, { token: s.token, body: { stageId: foreign.id } })).status).toBe(404);
  });

  it("the owner must be an active member of the salon", async () => {
    const s = await salon();
    const other = await salon();
    const stranger = (await q("SELECT user_id FROM memberships WHERE tenant_id = $1", [other.tenantId]))[0].user_id as string;
    const r = await call(h, "POST", "/leads", { token: s.token, body: { name: "A", ownerUserId: stranger } });
    expect(r.status).toBe(404);
    expect(r.body.error.fields.ownerUserId).toBeTruthy();
  });

  it("removing a lead hides it", async () => {
    const s = await salon();
    const l = await lead(s);
    expect((await call(h, "DELETE", `/leads/${l.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `/leads/${l.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/leads", { token: s.token })).body.data).toHaveLength(0);
  });

  it("staff can't see leads; receptionists can read and change them", async () => {
    const s = await salon();
    const l = await lead(s);
    const staff = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/leads", { token: staff.token })).status).toBe(403);
    expect((await call(h, "POST", "/leads", { token: staff.token, body: { name: "X" } })).status).toBe(403);
    const rec = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", `/leads/${l.id}`, { token: rec.token })).status).toBe(200);
    expect((await call(h, "PATCH", `/leads/${l.id}`, { token: rec.token, body: { notes: "x" } })).status).toBe(200);
  });

  it("another salon gets 404 for every lead and stage route", async () => {
    const s = await salon();
    const l = await lead(s);
    const st = (await stages(s))[0]!;
    const other = await salon();
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/leads/${l.id}` },
      { method: "PATCH", url: `/leads/${l.id}`, body: { notes: "x" } },
      { method: "PATCH", url: `/leads/${l.id}/stage`, body: { stageId: st.id } },
      { method: "POST", url: `/leads/${l.id}/convert` },
      { method: "DELETE", url: `/leads/${l.id}` },
      { method: "PATCH", url: `/lead-stages/${st.id}`, body: { name: "Y" } },
      { method: "DELETE", url: `/lead-stages/${st.id}` },
    ]);
    expect((await call(h, "GET", "/leads", { token: other.token })).body.data).toHaveLength(0);
  });
});

describe("convert", () => {
  it("makes a client from the lead, links it, and returns the same client the second time; books nothing", async () => {
    const s = await salon();
    const l = await lead(s, { name: "Priya Nair", email: "priya@example.test" });
    const c1 = await call(h, "POST", `/leads/${l.id}/convert`, { token: s.token });
    expect(c1.status).toBe(200);
    expect(c1.body.created).toBe(true);
    expect(c1.body.lead.clientId).toBe(c1.body.clientId);
    const c2 = await call(h, "POST", `/leads/${l.id}/convert`, { token: s.token });
    expect(c2.body.clientId).toBe(c1.body.clientId);
    expect(c2.body.created).toBe(false);
    const client = (await q("SELECT first_name, last_name, phone_e164, email FROM clients WHERE id = $1", [c1.body.clientId]))[0];
    expect([client.first_name, client.last_name, client.phone_e164, client.email]).toEqual(["Priya", "Nair", l.phoneE164, "priya@example.test"]);
    expect((await q("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1", [s.tenantId]))[0].n).toBe(0);
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'lead.convert'", [s.tenantId]))[0].n).toBe(1);
  });

  it("finds an existing client by phone (as typed differently), then by email in any case", async () => {
    const s = await salon();
    const phone = mobile();
    const byPhone = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Old", lastName: "Client", phone: `+91${phone}` } });
    expect(byPhone.status).toBe(201);
    const l1 = await lead(s, { phone: `0${phone.slice(0, 5)} ${phone.slice(5)}` });
    expect((await call(h, "POST", `/leads/${l1.id}/convert`, { token: s.token })).body).toMatchObject({ clientId: byPhone.body.id, created: false });

    const byMail = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Mail", phone: `+91${mobile()}`, email: "dup@example.test" } });
    const l2 = await lead(s, { phone: null, email: "DUP@example.test" });
    expect((await call(h, "POST", `/leads/${l2.id}/convert`, { token: s.token })).body).toMatchObject({ clientId: byMail.body.id, created: false });
  });

  it("never matches a deleted client, and needs a phone or an email", async () => {
    const s = await salon();
    const phone = mobile();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Gone", phone: `+91${phone}` } });
    expect((await call(h, "DELETE", `/clients/${c.body.id}`, { token: s.token })).status).toBeLessThan(300);
    const l = await lead(s, { phone });
    const r = await call(h, "POST", `/leads/${l.id}/convert`, { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body.clientId).not.toBe(c.body.id);
    expect(r.body.created).toBe(true);

    const bare = await lead(s, { phone: null, email: null });
    const none = await call(h, "POST", `/leads/${bare.id}/convert`, { token: s.token });
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe("LEAD_NO_CONTACT");
  });

  it("two leads with one phone converted at once make one client", async () => {
    const s = await salon();
    const phone = mobile();
    const a = await lead(s, { name: "Twin One", phone });
    const b = await lead(s, { name: "Twin Two", phone });
    const [ra, rb] = await Promise.all([call(h, "POST", `/leads/${a.id}/convert`, { token: s.token }), call(h, "POST", `/leads/${b.id}/convert`, { token: s.token })]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(ra.body.clientId).toBe(rb.body.clientId);
    expect((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1 AND phone_e164 = $2", [s.tenantId, `+91${phone}`]))[0].n).toBe(1);
  });

  it("one lead converted twice at once makes one client", async () => {
    const s = await salon();
    const l = await lead(s);
    const rs = await Promise.all([1, 2, 3].map(() => call(h, "POST", `/leads/${l.id}/convert`, { token: s.token })));
    expect(new Set(rs.map((r) => r.body.clientId)).size).toBe(1);
    expect(rs.filter((r) => r.body.created)).toHaveLength(1);
  });

  it("an old lead whose phone was never put in E.164 is read with the salon's country, saved, and converts (Phase 14 review)", async () => {
    const s = await salon();
    const phone = mobile();
    const l = await lead(s, { name: "Old Phone", phone });
    // As a lead saved before the review: the phone as typed ("0" trunk prefix, spaces), phone_e164 never filled.
    const typed = `0${phone.slice(0, 5)} ${phone.slice(5)}`;
    await q("UPDATE leads SET phone = $2, phone_e164 = NULL WHERE id = $1", [l.id, typed]);
    const r = await call(h, "POST", `/leads/${l.id}/convert`, { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body.created).toBe(true);
    expect((await q("SELECT phone_e164 FROM clients WHERE id = $1", [r.body.clientId]))[0].phone_e164).toBe(`+91${phone}`);
    expect((await q("SELECT phone, phone_e164 FROM leads WHERE id = $1", [l.id]))[0]).toEqual({ phone: typed, phone_e164: `+91${phone}` });
    // A phone that can't be read stays null: no contact, as before.
    const bad = await lead(s, { name: "Bad Phone", phone: mobile(), email: null });
    await q("UPDATE leads SET phone = 'call me', phone_e164 = NULL WHERE id = $1", [bad.id]);
    const none = await call(h, "POST", `/leads/${bad.id}/convert`, { token: s.token });
    expect(none.body.error.code).toBe("LEAD_NO_CONTACT");
    expect((await q("SELECT phone_e164 FROM leads WHERE id = $1", [bad.id]))[0].phone_e164).toBeNull();
  });

  it("two email-only leads with one email (any case) converted at once make one client (Phase 14 review)", async () => {
    const s = await salon();
    const email = `twin.${Date.now()}@example.test`;
    const a = await lead(s, { name: "Mail One", phone: null, email });
    const b = await lead(s, { name: "Mail Two", phone: null, email: email.toUpperCase() });
    const c = await lead(s, { name: "Mail Three", phone: null, email });
    const rs = await Promise.all([a, b, c].map((l) => call(h, "POST", `/leads/${l.id}/convert`, { token: s.token })));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(rs.map((r) => r.body.clientId)).size).toBe(1);
    expect((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1 AND email = $2", [s.tenantId, email]))[0].n).toBe(1);
  });
});
