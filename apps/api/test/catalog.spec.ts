import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const count = async (sql: string, params: unknown[]) => Number((await h.owner.query(sql, params)).rows[0].n);
const svc = (over: Record<string, unknown> = {}) => ({ name: "Blow-dry", durationMin: 45, price: "650", ...over });
type Svc = { id: string; name: string; sort: number };

describe("categories", () => {
  it("creates, renames and orders categories; names are unique ignoring case", async () => {
    const o = await register(h);
    const before = (await call(h, "GET", "/service-categories", { token: o.token })).body.data.length;
    const c = await call(h, "POST", "/service-categories", { token: o.token, body: { name: "Bridal 💍" } });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: "Bridal 💍", sort: before });
    const dup = await call(h, "POST", "/service-categories", { token: o.token, body: { name: "bridal 💍" } });
    expect(dup.status).toBe(409);
    expect(dup.body.error.fields.name).toBeDefined();
    expect((await call(h, "PATCH", `/service-categories/${c.body.id}`, { token: o.token, body: { name: "BRIDAL 💍", sort: 0 } })).body).toMatchObject({ name: "BRIDAL 💍", sort: 0 });
  });

  it("two requests creating the same name at once give one category", async () => {
    const o = await register(h);
    const rs = await Promise.all([1, 2, 3].map(() => call(h, "POST", "/service-categories", { token: o.token, body: { name: "Kids" } })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it("removing a category keeps its services, without a category", async () => {
    const o = await register(h);
    const c = (await call(h, "POST", "/service-categories", { token: o.token, body: { name: "Temp" } })).body;
    const s = (await call(h, "POST", "/services", { token: o.token, body: svc({ categoryId: c.id }) })).body;
    expect(s.category).toBe("Temp");
    expect((await call(h, "DELETE", `/service-categories/${c.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", `/services/${s.id}`, { token: o.token })).body).toMatchObject({ categoryId: null, category: null });
    // The name is free again.
    expect((await call(h, "POST", "/service-categories", { token: o.token, body: { name: "Temp" } })).status).toBe(201);
  });
});

describe("services", () => {
  it("creates a full service: default tax rate, resources, deposit override, SAC code; Hindi name", async () => {
    const o = await register(h);
    const chair = (await call(h, "POST", "/resources", { token: o.token, body: { name: "Colour chair", type: "chair" } })).body;
    const tax = (await call(h, "GET", "/tax-rates", { token: o.token })).body.data.find((t: { isDefault: boolean }) => t.isDefault);
    const r = await call(h, "POST", "/services", {
      token: o.token,
      body: svc({
        name: "बालों का रंग",
        description: "Global colour",
        durationMin: 120,
        bufferAfterMin: 15,
        price: 2499.5,
        priceType: "from",
        color: "#FF66AA",
        depositOverride: { mode: "percent", value: "25" },
        sacCode: "999721",
        rebookIntervalDays: 42,
        resourceIds: [chair.id],
      }),
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      name: "बालों का रंग",
      price: "2499.50",
      priceType: "from",
      taxRateId: tax.id,
      color: "#ff66aa",
      depositOverride: { mode: "percent", value: "25" },
      sacCode: "999721",
      rebookIntervalDays: 42,
      resourceIds: [chair.id],
      bufferAfterMin: 15,
      isActive: true,
    });
    const list = (await call(h, "GET", "/services", { token: o.token })).body.data as Svc[];
    expect(list.at(-1)!.id).toBe(r.body.id);
  });

  it("a free service always costs 0; explicit null tax means none", async () => {
    const o = await register(h);
    expect((await call(h, "POST", "/services", { token: o.token, body: svc({ priceType: "free", price: "10" }) })).status).toBe(400);
    const free = await call(h, "POST", "/services", { token: o.token, body: svc({ priceType: "free", price: 0, taxRateId: null }) });
    expect(free.body).toMatchObject({ price: "0.00", taxRateId: null });
    const paid = (await call(h, "POST", "/services", { token: o.token, body: svc() })).body;
    expect((await call(h, "PATCH", `/services/${paid.id}`, { token: o.token, body: { priceType: "free" } })).body.price).toBe("0.00");
  });

  it("validates every field it can", async () => {
    const o = await register(h);
    const r = await call(h, "POST", "/services", {
      token: o.token,
      body: { name: "", durationMin: 3, price: "1.234", color: "pink", capacity: 0, sacCode: "12345", bufferBeforeMin: 300, depositOverride: { mode: "percent", value: "0" }, resourceIds: ["x"] },
    });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields).sort()).toEqual(
      ["bufferBeforeMin", "capacity", "color", "depositOverride.value", "durationMin", "name", "price", "resourceIds.0", "sacCode"].sort(),
    );
    expect((await call(h, "POST", "/services", { token: o.token, body: svc({ durationMin: 721 }) })).status).toBe(400);
    expect((await call(h, "POST", "/services", { token: o.token, body: svc({ price: "10000000.01" }) })).status).toBe(400);
  });

  it("unknown category, tax rate or resource ids are 404 with the field named", async () => {
    const o = await register(h);
    const ghost = "00000000-0000-4000-8000-000000000000";
    for (const [field, body] of [
      ["categoryId", svc({ categoryId: ghost })],
      ["taxRateId", svc({ taxRateId: ghost })],
      ["resourceIds", svc({ resourceIds: [ghost] })],
    ] as const) {
      const r = await call(h, "POST", "/services", { token: o.token, body });
      expect(r.status).toBe(404);
      expect(r.body.error.fields[field]).toBeDefined();
    }
  });

  it("updates replace the resource list; removed services leave the menu but not their history", async () => {
    const o = await register(h);
    const [r1, r2] = await Promise.all(["Room 1", "Room 2"].map(async (name) => (await call(h, "POST", "/resources", { token: o.token, body: { name } })).body));
    const s = (await call(h, "POST", "/services", { token: o.token, body: svc({ resourceIds: [r1.id] }) })).body;
    expect((await call(h, "PATCH", `/services/${s.id}`, { token: o.token, body: { resourceIds: [r2.id] } })).body.resourceIds).toEqual([r2.id]);
    expect((await call(h, "PATCH", `/services/${s.id}`, { token: o.token, body: { resourceIds: [] } })).body.resourceIds).toEqual([]);
    expect((await call(h, "DELETE", `/services/${s.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", `/services/${s.id}`, { token: o.token })).status).toBe(404);
    expect(((await call(h, "GET", "/services", { token: o.token })).body.data as Svc[]).some((x) => x.id === s.id)).toBe(false);
    expect(await count("SELECT count(*) AS n FROM services WHERE id = $1 AND deleted_at IS NOT NULL", [s.id])).toBe(1);
  });

  it("filters by category and active", async () => {
    const o = await register(h);
    // (Not "Nails": the salon preset already has that category.)
    const c = (await call(h, "POST", "/service-categories", { token: o.token, body: { name: "Nail art" } })).body;
    await call(h, "POST", "/services", { token: o.token, body: svc({ name: "Gel", categoryId: c.id }) });
    await call(h, "POST", "/services", { token: o.token, body: svc({ name: "Old gel", categoryId: c.id, isActive: false }) });
    const active = (await call(h, "GET", `/services?categoryId=${c.id}&active=true`, { token: o.token })).body.data as Svc[];
    expect(active.map((s) => s.name)).toEqual(["Gel"]);
    expect((await call(h, "GET", "/services?active=maybe", { token: o.token })).status).toBe(400);
  });

  it("reorders the menu: listed first, the rest keep their order after", async () => {
    const o = await register(h);
    const all = (await call(h, "GET", "/services", { token: o.token })).body.data as Svc[];
    expect(all.length).toBeGreaterThan(2);
    const last = all.at(-1)!;
    const r = await call(h, "PATCH", "/services/reorder", { token: o.token, body: { ids: [last.id] } });
    expect(r.status).toBe(200);
    const after = (await call(h, "GET", "/services", { token: o.token })).body.data as Svc[];
    expect(after.map((s) => s.id)).toEqual([last.id, ...all.slice(0, -1).map((s) => s.id)]);
    expect(after.map((s) => s.sort)).toEqual(after.map((_, i) => i));
    expect((await call(h, "PATCH", "/services/reorder", { token: o.token, body: { ids: [last.id, last.id] } })).status).toBe(400);
    expect((await call(h, "PATCH", "/services/reorder", { token: o.token, body: { ids: [] } })).status).toBe(400);
  });
});

describe("resources", () => {
  it("per-branch and shared resources; removing one unlinks it from services", async () => {
    const o = await register(h);
    const branch = (await call(h, "GET", "/branches", { token: o.token })).body.data[0];
    const other = (await call(h, "POST", "/branches", { token: o.token, body: { name: "Other", timezone: "Asia/Kolkata" } })).body;
    const shared = (await call(h, "POST", "/resources", { token: o.token, body: { name: "Laser" } })).body;
    const own = (await call(h, "POST", "/resources", { token: o.token, body: { name: "Spa room", type: "room", branchId: branch.id } })).body;
    await call(h, "POST", "/resources", { token: o.token, body: { name: "Their room", branchId: other.id } });
    const forMain = (await call(h, "GET", `/resources?branchId=${branch.id}`, { token: o.token })).body.data.map((r: { name: string }) => r.name);
    expect(forMain).toEqual(["Laser", "Spa room"]);
    const s = (await call(h, "POST", "/services", { token: o.token, body: svc({ resourceIds: [shared.id, own.id] }) })).body;
    expect((await call(h, "DELETE", `/resources/${shared.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", `/services/${s.id}`, { token: o.token })).body.resourceIds).toEqual([own.id]);
    expect((await call(h, "POST", "/services", { token: o.token, body: svc({ resourceIds: [shared.id] }) })).status).toBe(404);
    expect((await call(h, "POST", "/resources", { token: o.token, body: { name: "X", branchId: "00000000-0000-4000-8000-000000000000" } })).status).toBe(404);
  });
});

describe("access", () => {
  it("everyone reads; staff and receptionists can't change; no token is 401; changes are audited", async () => {
    const o = await register(h);
    const s = (await call(h, "GET", "/services", { token: o.token })).body.data[0] as Svc;
    for (const role of ["staff", "receptionist"]) {
      const m = await joinAs(h, o.token, role);
      for (const url of ["/services", `/services/${s.id}`, "/service-categories", "/resources"]) expect((await call(h, "GET", url, { token: m.token })).status).toBe(200);
      const writes = await Promise.all([
        call(h, "POST", "/services", { token: m.token, body: svc() }),
        call(h, "PATCH", `/services/${s.id}`, { token: m.token, body: { price: "1" } }),
        call(h, "PATCH", "/services/reorder", { token: m.token, body: { ids: [s.id] } }),
        call(h, "POST", "/service-categories", { token: m.token, body: { name: "X" } }),
        call(h, "POST", "/resources", { token: m.token, body: { name: "X" } }),
      ]);
      expect(writes.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    }
    for (const url of ["/services", "/service-categories", "/resources"]) expect((await call(h, "GET", url)).status).toBe(401);
    await call(h, "PATCH", `/services/${s.id}`, { token: o.token, body: { price: "999" } });
    expect(await count("SELECT count(*) AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'service.update' AND entity_id = $2", [o.body.tenant.id, s.id])).toBe(1);
  });

  it("another salon gets 404 for every id of this salon and can't link to them", async () => {
    const a = await register(h);
    const b = await register(h);
    const cat = (await call(h, "POST", "/service-categories", { token: a.token, body: { name: "Mine" } })).body;
    const res = (await call(h, "POST", "/resources", { token: a.token, body: { name: "Mine" } })).body;
    const s = (await call(h, "POST", "/services", { token: a.token, body: svc({ categoryId: cat.id, resourceIds: [res.id] }) })).body;
    const tax = (await call(h, "GET", "/tax-rates", { token: a.token })).body.data[0];
    await expectIsolated(h, b.token, [
      { method: "GET", url: `/services/${s.id}` },
      { method: "PATCH", url: `/services/${s.id}`, body: { price: "1" } },
      { method: "DELETE", url: `/services/${s.id}` },
      { method: "PATCH", url: "/services/reorder", body: { ids: [s.id] } },
      { method: "PATCH", url: `/service-categories/${cat.id}`, body: { name: "x" } },
      { method: "DELETE", url: `/service-categories/${cat.id}` },
      { method: "PATCH", url: `/resources/${res.id}`, body: { name: "x" } },
      { method: "DELETE", url: `/resources/${res.id}` },
      // Linking B's new service to A's rows is refused the same way.
      { method: "POST", url: "/services", body: svc({ categoryId: cat.id }) },
      { method: "POST", url: "/services", body: svc({ taxRateId: tax.id }) },
      { method: "POST", url: "/services", body: svc({ resourceIds: [res.id] }) },
    ]);
    expect((await call(h, "GET", `/services/${s.id}`, { token: a.token })).body).toMatchObject({ price: "650.00", categoryId: cat.id, resourceIds: [res.id] });
  });
});
