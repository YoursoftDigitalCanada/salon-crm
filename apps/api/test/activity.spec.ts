// Phase 14 Activity feed (PLAN.md §2K, §6 GET /activity): the salon's audit trail as the theme's events (deal,
// contact, email, task, system) with a title, newest first, a page at a time, filtered by type, text and dates; sign-ins
// left out; a change's diff never shown (only a name, a title or a stage); owners and managers only; one salon's trail
// never in another's.
import { describe as describeAction, factsOf, typeOf, withClientName } from "../src/modules/activity/activity.service";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { token: o.token, tenantId, email: o.email };
}
type Item = { id: string; type: string; title: string; body: string; action: string; who: { name: string } | null; at: string };
const feed = async (token: string, qs = "") => {
  const r = await call(h, "GET", `/activity${qs}`, { token });
  expect(r.status).toBe(200);
  return r.body as { data: Item[]; next: string | null };
};

describe("activity mapping", () => {
  it("maps audit actions to the theme's types", () => {
    expect(typeOf("lead.stage")).toBe("deal");
    expect(typeOf("client.create")).toBe("contact");
    expect(typeOf("whatsapp.connect")).toBe("email");
    expect(typeOf("task.complete")).toBe("task");
    expect(typeOf("tenant.update")).toBe("system");
  });
  it("reads only a name, a stage and its kind out of a diff", () => {
    expect(factsOf({ name: "Asha", to: "Booked", kind: "won", token: "secret", phone: "+91" })).toEqual({ name: "Asha", to: "Booked", kind: "won" });
    expect(factsOf("nope")).toEqual({ name: null, to: null, kind: null });
    expect(describeAction("lead.stage", "lead", { name: "Asha", to: "Booked", kind: "won" })).toMatchObject({ title: "Lead won", body: "Asha moved to Booked", tone: "green" });
    expect(describeAction("service.create", "service", { name: "Cut", to: null, kind: null }).title).toBe("Service created");
  });
});

describe("GET /activity", () => {
  it("shows what happened newest first, with who did it, and never sign-ins or a diff", async () => {
    const s = await salon();
    const lead = await call(h, "POST", "/leads", { token: s.token, body: { name: "Asha Rao", phone: "9812300001" } });
    const won = (await call(h, "GET", "/lead-stages", { token: s.token })).body.data.find((x: { kind: string }) => x.kind === "won");
    await call(h, "PATCH", `/leads/${lead.body.id}/stage`, { token: s.token, body: { stageId: won.id } });
    await call(h, "POST", "/tasks", { token: s.token, body: { title: "Send price list" } });
    const r = await feed(s.token);
    const titles = r.data.map((x) => x.title);
    expect(titles.slice(0, 3)).toEqual(["Task created", "Lead won", "Lead created"]);
    expect(r.data[1]).toMatchObject({ type: "deal", body: "Asha Rao moved to Booked", who: { name: "Test Owner" } });
    expect(r.data.some((x) => x.action.startsWith("auth."))).toBe(false);
    expect(JSON.stringify(r.data)).not.toMatch(/"diff"|9812300001/);
  });

  it("filters by type, text and dates, and pages with a cursor", async () => {
    const s = await salon();
    for (const name of ["One", "Two", "Three"]) await call(h, "POST", "/leads", { token: s.token, body: { name } });
    await call(h, "POST", "/tasks", { token: s.token, body: { title: "Ring Two" } });
    expect((await feed(s.token, "?type=deal")).data.every((x) => x.type === "deal")).toBe(true);
    expect((await feed(s.token, "?type=task")).data.map((x) => x.body)).toEqual(["Ring Two"]);
    expect((await feed(s.token, "?q=two")).data.map((x) => x.body).sort()).toEqual(["Ring Two", "Two"]);
    expect((await feed(s.token, "?q=%25")).data).toHaveLength(0);
    expect((await feed(s.token, `?from=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).data).toHaveLength(0);
    const p1 = await feed(s.token, "?type=deal&limit=2");
    expect(p1.data).toHaveLength(2);
    const p2 = await feed(s.token, `?type=deal&limit=2&cursor=${p1.next}`);
    expect(p2.data.map((x) => x.body)).toEqual(["One"]);
    expect(p2.next).toBeNull();
    expect((await call(h, "GET", "/activity?cursor=bad", { token: s.token })).status).toBe(400);
    expect((await call(h, "GET", "/activity?type=nope", { token: s.token })).status).toBe(400);
  });

  it("owners and managers only; another salon's trail never shows", async () => {
    const s = await salon();
    await call(h, "POST", "/leads", { token: s.token, body: { name: "Private lead" } });
    const rec = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/activity", { token: rec.token })).status).toBe(403);
    const mgr = await joinAs(h, s.token, "manager");
    expect((await feed(mgr.token)).data.some((x) => x.body === "Private lead")).toBe(true);
    const other = await salon();
    expect((await feed(other.token, "?q=Private")).data).toHaveLength(0);
  });
});

describe("New client rows (Phase 14 review)", () => {
  it("a diff without a name falls back to the client's current name", () => {
    expect(withClientName({ name: null, to: null, kind: null }, "Asha Rao").name).toBe("Asha Rao");
    expect(withClientName({ name: "From diff", to: null, kind: null }, "Asha Rao").name).toBe("From diff");
    expect(withClientName({ name: null, to: null, kind: null }, null).name).toBeNull();
  });

  it("shows the client's name, still after the client is removed; the audit row is not changed", async () => {
    const s = await salon();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Imogen", lastName: "Vale", phone: `+9198${String(Date.now() % 100_000_000).padStart(8, "0")}` } });
    expect(c.status).toBe(201);
    const before = (await q("SELECT id, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'client.create' AND entity_id = $2", [s.tenantId, c.body.id]))[0];
    const row = () => feed(s.token, "?type=contact").then((r) => r.data.find((x) => x.action === "client.create")!);
    expect(await row()).toMatchObject({ title: "New client", body: "Imogen Vale" });
    expect((await call(h, "DELETE", `/clients/${c.body.id}`, { token: s.token })).status).toBeLessThan(300);
    expect(await row()).toMatchObject({ title: "New client", body: "Imogen Vale" });
    const after = (await q("SELECT diff FROM audit_logs WHERE id = $1", [before.id]))[0];
    expect(after.diff).toEqual(before.diff);
  });

  it("another salon's client with the same id-shaped entity never lends its name", async () => {
    const s = await salon();
    const other = await salon();
    const c = await call(h, "POST", "/clients", { token: other.token, body: { firstName: "Secret", lastName: "Name", phone: `+9197${String(Date.now() % 100_000_000).padStart(8, "0")}` } });
    expect(c.status).toBe(201);
    // An audit row in salon s that names salon other's client id (as a hand-made row could).
    await q("INSERT INTO audit_logs (tenant_id, user_id, action, entity, entity_id, diff) VALUES ($1, NULL, 'client.create', 'client', $2, '{}'::jsonb)", [s.tenantId, c.body.id]);
    const r = await feed(s.token, "?type=contact");
    expect(JSON.stringify(r.data)).not.toMatch(/Secret/);
  });
});
