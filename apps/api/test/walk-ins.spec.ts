// The walk-in queue: CRUD /walk-ins, serving someone (an appointment from now), finishing and giving up (PLAN.md §C, §7).
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness } from "./support";
import { type Salon, salonIn } from "./booking-fixtures";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const salon = () => salonIn(h);

type WalkIn = {
  id: string;
  place: number | null;
  name: string;
  status: string;
  staffName: string | null;
  serviceName: string | null;
  appointment: { id: string; status: string } | null;
};

const add = (s: Salon, body: Record<string, unknown>, token = s.token) =>
  call(h, "POST", "/walk-ins", { token, body });
const line = async (s: Salon, query = "") =>
  (await call(h, "GET", `/walk-ins${query}`, { token: s.token })).body as WalkIn[];
const serve = (s: Salon, id: string, body: Record<string, unknown> = {}) =>
  call(h, "POST", `/walk-ins/${id}/serve`, { token: s.token, body });
async function client(s: Salon, firstName: string, phone?: string) {
  const r = await call(h, "POST", "/clients", {
    token: s.token,
    body: { firstName, ...(phone ? { phone } : {}) },
  });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}

describe("walk-ins: the line", () => {
  it("people join in order and get the next place; a client's name and phone come from their record; audited", async () => {
    const s = await salon();
    const ann = await client(s, "Ann", "+919812345678");
    const a = await add(s, { clientId: ann, serviceId: s.svc.cut });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({
      place: 1,
      name: "Ann",
      phone: "+919812345678",
      serviceName: "Cut",
      status: "waiting",
    });
    const b = await add(s, {
      name: "Ravi",
      phone: "98111 22233",
      staffId: s.staff[1],
      notes: "Beard trim too",
    });
    expect(b.body).toMatchObject({
      place: 2,
      name: "Ravi",
      staffName: "Bela",
      serviceName: null,
      notes: "Beard trim too",
    });
    expect((await line(s)).map((w) => [w.name, w.place])).toEqual([
      ["Ann", 1],
      ["Ravi", 2],
    ]);
    const audit = await q("SELECT action, diff FROM audit_logs WHERE entity_id = $1", [a.body.id]);
    expect(audit).toEqual([
      expect.objectContaining({
        action: "walk_in.create",
        diff: expect.objectContaining({ name: "Ann", clientId: ann }),
      }),
    ]);
  });

  it("ten arrive at once: places 1 to 10, none twice", async () => {
    const s = await salon();
    const all = await Promise.all(
      Array.from({ length: 10 }, (_, i) => add(s, { name: `Guest ${i}` })),
    );
    expect(all.every((r) => r.status === 201)).toBe(true);
    expect((await line(s)).map((w) => w.place)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const pos = await q(
      "SELECT position FROM walk_in_queue WHERE tenant_id = $1 ORDER BY position",
      [s.tenantId],
    );
    expect(new Set(pos.map((p) => p.position)).size).toBe(10);
  });

  it("move someone up the line; change their details", async () => {
    const s = await salon();
    const ids: string[] = [];
    for (const n of ["A", "B", "C"]) ids.push((await add(s, { name: n })).body.id);
    const up = await call(h, "PATCH", `/walk-ins/${ids[2]}`, {
      token: s.token,
      body: { position: 1, name: "Cara", serviceId: s.svc.colour, staffId: s.staff[0] },
    });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({
      place: 1,
      name: "Cara",
      serviceName: "Colour",
      staffName: "Asha",
    });
    expect((await line(s)).map((w) => w.name)).toEqual(["Cara", "A", "B"]);
    await call(h, "PATCH", `/walk-ins/${ids[0]}`, { token: s.token, body: { position: 99 } });
    expect((await line(s)).map((w) => w.name)).toEqual(["Cara", "B", "A"]);
  });

  it("gives up waiting: leaves the line, shown with ?all=true", async () => {
    const s = await salon();
    const a = (await add(s, { name: "A" })).body;
    const b = (await add(s, { name: "B" })).body;
    const left = await call(h, "POST", `/walk-ins/${a.id}/leave`, { token: s.token });
    expect([left.status, left.body.status, left.body.place]).toEqual([200, "left", null]);
    expect((await call(h, "POST", `/walk-ins/${a.id}/leave`, { token: s.token })).status).toBe(200); // twice is fine
    expect((await line(s)).map((w) => [w.name, w.place])).toEqual([["B", 1]]);
    expect((await line(s, "?all=true")).map((w) => [w.name, w.status])).toEqual([
      ["B", "waiting"],
      ["A", "left"],
    ]);
    expect(
      (
        await call(h, "POST", `/walk-ins/${a.id}/serve`, {
          token: s.token,
          body: { serviceId: s.svc.cut },
        })
      ).body.error.code,
    ).toBe("INVALID_STATUS");
    expect(b.id).toBeTruthy();
  });

  it("yesterday's line isn't today's", async () => {
    const s = await salon();
    const old = (await add(s, { name: "Old" })).body;
    await q("UPDATE walk_in_queue SET joined_at = now() - interval '2 days' WHERE id = $1", [
      old.id,
    ]);
    const fresh = await add(s, { name: "New" });
    expect(fresh.body.place).toBe(1);
    expect((await line(s, "?all=true")).map((w) => w.name)).toEqual(["New"]);
  });
});

describe("walk-ins: serving", () => {
  it("serving starts an in-progress walk-in appointment from now; done completes it", async () => {
    const s = await salon();
    const ann = await client(s, "Ann");
    const w = (await add(s, { clientId: ann, serviceId: s.svc.cut, staffId: s.staff[1] })).body;
    const before = Date.now();
    const r = await serve(s, w.id);
    expect(r.status).toBe(200);
    expect(r.body.walkIn).toMatchObject({
      status: "serving",
      place: null,
      staffName: "Bela",
      appointment: { id: r.body.appointment.id },
    });
    expect(r.body.appointment).toMatchObject({
      status: "in_progress",
      source: "walk_in",
      client: { id: ann },
    });
    expect(r.body.appointment.items[0]).toMatchObject({
      staffId: s.staff[1],
      serviceId: s.svc.cut,
      price: "500",
    });
    const start = Date.parse(r.body.appointment.startsAt);
    expect(start).toBeGreaterThan(before - 61_000);
    expect(Date.parse(r.body.appointment.endsAt) - start).toBe(30 * 60_000);
    expect((await line(s)).map((x) => x.status)).toEqual(["serving"]);

    const done = await call(h, "POST", `/walk-ins/${w.id}/done`, { token: s.token });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: "done", appointment: { status: "completed" } });
    expect(done.body.finishedAt).toBeTruthy();
    expect((await call(h, "POST", `/walk-ins/${w.id}/done`, { token: s.token })).status).toBe(200); // twice is fine
    expect((await line(s)).length).toBe(0);
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [w.id],
    );
    expect(audit.map((x) => x.action)).toEqual(["walk_in.create", "walk_in.serve", "walk_in.done"]);
  });

  it("anyone free: a busy stylist is skipped; nobody free is SLOT_TAKEN and they keep their place", async () => {
    const s = await salon();
    const a = (await add(s, { name: "A", serviceId: s.svc.colour, staffId: s.staff[0] })).body;
    const b = (await add(s, { name: "B", serviceId: s.svc.cut })).body;
    const c = (await add(s, { name: "C", serviceId: s.svc.cut })).body;
    expect((await serve(s, a.id)).body.walkIn.staffName).toBe("Asha");
    // Asha is in the middle of a colour: B goes to Bela
    expect((await serve(s, b.id)).body.walkIn.staffName).toBe("Bela");
    const busy = await serve(s, c.id);
    expect([busy.status, busy.body.error.code]).toEqual([409, "SLOT_TAKEN"]);
    const asha = await serve(s, c.id, { staffId: s.staff[0] });
    expect([asha.status, asha.body.error.code]).toEqual([409, "SLOT_TAKEN"]);
    expect((await line(s)).find((x) => x.name === "C")).toMatchObject({
      status: "waiting",
      place: 1,
    });
  });

  it("two clicks on serve: one appointment", async () => {
    const s = await salon();
    const w = (await add(s, { name: "A", serviceId: s.svc.cut })).body;
    const both = await Promise.all([serve(s, w.id), serve(s, w.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const n = await q("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1", [
      s.tenantId,
    ]);
    expect(n[0].n).toBe(1);
  });

  it("explains what can't be served", async () => {
    const s = await salon();
    const w = (await add(s, { name: "A" })).body;
    const none = await serve(s, w.id);
    expect([none.status, none.body.error.fields]).toEqual([400, { serviceId: ["Pick a service"] }]);
    const carla = (await call(h, "POST", "/staff", { token: s.token, body: { name: "Carla" } }))
      .body.id;
    const cannot = await serve(s, w.id, { serviceId: s.svc.cut, staffId: carla });
    expect([cannot.status, cannot.body.error.code]).toEqual([409, "STAFF_CANNOT_DO"]);
    expect(
      (await call(h, "POST", `/walk-ins/${w.id}/done`, { token: s.token })).body.error.code,
    ).toBe("INVALID_STATUS");
    // a stylist on time off now isn't there to serve
    await call(h, "POST", `/staff/${s.staff[0]}/time-off`, {
      token: s.token,
      body: {
        startsAt: new Date(Date.now() - 3_600_000).toISOString(),
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
        reason: "Doctor",
      },
    });
    const off = await serve(s, w.id, { serviceId: s.svc.cut, staffId: s.staff[0] });
    expect([off.status, off.body.error.code]).toEqual([409, "SLOT_TAKEN"]);
    expect((await serve(s, w.id, { serviceId: s.svc.cut })).body.walkIn.staffName).toBe("Bela");
  });
});

describe("walk-ins: CRUD rules", () => {
  it("field errors, unknown ids, cannot-do, and changing someone already served", async () => {
    const s = await salon();
    const bad = await add(s, { serviceId: "nope", phone: "x".repeat(40) });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["phone", "serviceId"]);
    expect((await add(s, { name: "   " })).body.error.fields).toEqual({
      name: ["Pick a client or type a name"],
    });
    const ghost = "00000000-0000-4000-8000-000000000000";
    expect((await add(s, { clientId: ghost })).status).toBe(404);
    expect((await add(s, { name: "A", serviceId: ghost })).status).toBe(404);
    expect((await add(s, { name: "A", staffId: ghost })).status).toBe(404);
    const carla = (await call(h, "POST", "/staff", { token: s.token, body: { name: "Carla" } }))
      .body.id;
    expect(
      (await add(s, { name: "A", serviceId: s.svc.cut, staffId: carla })).body.error.code,
    ).toBe("STAFF_CANNOT_DO");
    expect(
      (await call(h, "PATCH", `/walk-ins/${ghost}`, { token: s.token, body: { name: "B" } }))
        .status,
    ).toBe(404);

    const w = (await add(s, { name: "A", serviceId: s.svc.cut })).body;
    expect(
      (await call(h, "PATCH", `/walk-ins/${w.id}`, { token: s.token, body: { position: 0 } }))
        .status,
    ).toBe(400);
    await serve(s, w.id);
    const late = await call(h, "PATCH", `/walk-ins/${w.id}`, {
      token: s.token,
      body: { name: "B" },
    });
    expect([late.status, late.body.error.code]).toEqual([409, "INVALID_STATUS"]);
    expect((await call(h, "DELETE", `/walk-ins/${w.id}`, { token: s.token })).body.error.code).toBe(
      "INVALID_STATUS",
    );
  });

  it("delete hides a mistake; removed rows are gone everywhere", async () => {
    const s = await salon();
    const w = (await add(s, { name: "Oops" })).body;
    expect((await call(h, "DELETE", `/walk-ins/${w.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `/walk-ins/${w.id}`, { token: s.token })).status).toBe(404);
    expect(await line(s, "?all=true")).toEqual([]);
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [w.id],
    );
    expect(audit.map((x) => x.action)).toEqual(["walk_in.create", "walk_in.delete"]);
  });
});

describe("walk-ins: who may", () => {
  it("front desk yes, stylists no, signed-out 401, another salon 404", async () => {
    const s = await salon();
    expect((await call(h, "GET", "/walk-ins")).status).toBe(401);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/walk-ins", { token: stylist.token })).status).toBe(403);
    expect((await add(s, { name: "A" }, stylist.token)).status).toBe(403);
    const desk = await joinAs(h, s.token, "receptionist");
    const w = await add(s, { name: "A", serviceId: s.svc.cut }, desk.token);
    expect(w.status).toBe(201);

    const other = await salon();
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/walk-ins/${w.body.id}` },
      { method: "PATCH", url: `/walk-ins/${w.body.id}`, body: { name: "B" } },
      { method: "DELETE", url: `/walk-ins/${w.body.id}` },
      { method: "POST", url: `/walk-ins/${w.body.id}/serve`, body: {} },
      { method: "POST", url: `/walk-ins/${w.body.id}/done` },
      { method: "POST", url: `/walk-ins/${w.body.id}/leave` },
    ]);
    expect(await line(other)).toEqual([]);
    expect((await add(s, { clientId: await client(other, "Zed") })).status).toBe(404);
    expect((await add(s, { name: "A", serviceId: other.svc.cut })).status).toBe(404);
    expect(
      (
        await add(s, {
          name: "A",
          branchId: (await call(h, "GET", "/branches", { token: other.token })).body.data[0].id,
        })
      ).status,
    ).toBe(404);
  });
});
