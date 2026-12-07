import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const week = (open = "10:00", close = "20:00") =>
  Array.from({ length: 7 }, (_, weekday) => ({ weekday, isClosed: weekday === 0, openTime: weekday === 0 ? null : open, closeTime: weekday === 0 ? null : close }));
const booking = (over: Record<string, unknown> = {}) => ({
  slotIntervalMin: 15,
  minNoticeMin: 120,
  maxAdvanceDays: 90,
  allowAnyStaff: true,
  autoConfirm: false,
  cancelWindowH: 24,
  rescheduleWindowH: 12,
  depositMode: "percent",
  depositValue: "20",
  requireOtp: true,
  waitlistEnabled: true,
  termsText: "Please arrive 5 minutes early.",
  ...over,
});
const count = async (sql: string, params: unknown[]) => Number((await h.owner.query(sql, params)).rows[0].n);
const audits = (tenantId: string, action: string) => count("SELECT count(*) AS n FROM audit_logs WHERE tenant_id = $1 AND action = $2", [tenantId, action]);
const servicesTaxed = (tenantId: string, taxRateId: string) => count("SELECT count(*) AS n FROM services WHERE tenant_id = $1 AND tax_rate_id = $2", [tenantId, taxRateId]);

describe("branches and hours", () => {
  it("a new salon has one main branch; reads work for everyone in the salon", async () => {
    const o = await register(h);
    const staff = await joinAs(h, o.token, "staff");
    const list = await call(h, "GET", "/branches", { token: staff.token });
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ isDefault: true, isActive: true });
    const one = await call(h, "GET", `/branches/${list.body.data[0].id}`, { token: staff.token });
    expect(one.status).toBe(200);
    expect(one.body.hours).toHaveLength(7);
  });

  it("adds a branch that starts with the main branch's hours; Hindi names are fine", async () => {
    const o = await register(h);
    const r = await call(h, "POST", "/branches", { token: o.token, body: { name: "कोरमंगला शाखा", city: "Bengaluru", phone: "+919812345678", timezone: "Asia/Kolkata" } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "कोरमंगला शाखा", isDefault: false, isActive: true, phone: "+919812345678" });
    const main = (await call(h, "GET", "/branches", { token: o.token })).body.data[0];
    const mainHours = (await call(h, "GET", `/branches/${main.id}`, { token: o.token })).body.hours;
    expect(r.body.hours).toEqual(mainHours);
    expect(await audits(o.body.tenant.id, "branch.create")).toBe(1);
  });

  it("making another branch the main one moves the flag; the main branch can't be closed, demoted or removed", async () => {
    const o = await register(h);
    const main = (await call(h, "GET", "/branches", { token: o.token })).body.data[0];
    const second = (await call(h, "POST", "/branches", { token: o.token, body: { name: "Second", timezone: "Asia/Kolkata" } })).body;

    expect((await call(h, "PATCH", `/branches/${main.id}`, { token: o.token, body: { isDefault: false } })).body.error.code).toBe("DEFAULT_BRANCH_REQUIRED");
    const closeMain = await call(h, "PATCH", `/branches/${main.id}`, { token: o.token, body: { isActive: false } });
    expect(closeMain.status).toBe(400);
    expect(closeMain.body.error.fields.isActive).toBeDefined();
    expect((await call(h, "DELETE", `/branches/${main.id}`, { token: o.token })).status).toBe(400);

    const promote = await call(h, "PATCH", `/branches/${second.id}`, { token: o.token, body: { isDefault: true } });
    expect(promote.status).toBe(200);
    const after = (await call(h, "GET", "/branches", { token: o.token })).body.data;
    expect(after.filter((b: { isDefault: boolean }) => b.isDefault).map((b: { id: string }) => b.id)).toEqual([second.id]);

    // The old main branch can go now; it disappears from lists and lookups.
    expect((await call(h, "DELETE", `/branches/${main.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", "/branches", { token: o.token })).body.data.map((b: { id: string }) => b.id)).toEqual([second.id]);
    expect((await call(h, "GET", `/branches/${main.id}`, { token: o.token })).status).toBe(404);
    expect((await call(h, "PUT", `/branches/${main.id}/hours`, { token: o.token, body: { days: week() } })).status).toBe(404);
  });

  it("two requests making different branches main at once leave exactly one main branch", async () => {
    const o = await register(h);
    const ids = await Promise.all(["A", "B", "C"].map(async (n) => (await call(h, "POST", "/branches", { token: o.token, body: { name: n, timezone: "Asia/Kolkata" } })).body.id as string));
    const rs = await Promise.all(ids.map((id) => call(h, "PATCH", `/branches/${id}`, { token: o.token, body: { isDefault: true } })));
    // They queue up: each one succeeds in turn, and the salon ends with exactly one main branch.
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    const mains = (await call(h, "GET", "/branches", { token: o.token })).body.data.filter((b: { isDefault: boolean }) => b.isDefault);
    expect(mains).toHaveLength(1);
  });

  it("sets hours with a break and rejects a break outside opening time", async () => {
    const o = await register(h);
    const main = (await call(h, "GET", "/branches", { token: o.token })).body.data[0];
    const days = week("09:00", "18:00");
    days[3] = { ...days[3]!, breakStart: "13:00", breakEnd: "14:00" } as (typeof days)[number];
    const ok = await call(h, "PUT", `/branches/${main.id}/hours`, { token: o.token, body: { days } });
    expect(ok.status).toBe(200);
    expect(ok.body.hours[3]).toMatchObject({ openTime: "09:00", closeTime: "18:00", breakStart: "13:00", breakEnd: "14:00" });

    days[3] = { ...days[3]!, breakStart: "17:30", breakEnd: "19:00" } as (typeof days)[number];
    const bad = await call(h, "PUT", `/branches/${main.id}/hours`, { token: o.token, body: { days } });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).some((k) => k.startsWith("days.3"))).toBe(true);
    expect((await call(h, "PUT", `/branches/${main.id}/hours`, { token: o.token, body: { days: week().slice(0, 6) } })).status).toBe(400);
  });

  it("validates branch fields", async () => {
    const o = await register(h);
    const r = await call(h, "POST", "/branches", { token: o.token, body: { name: " ", timezone: "Mars/Olympus", phone: "12345", lat: 91 } });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields).sort()).toEqual(["lat", "name", "phone", "timezone"]);
    expect((await call(h, "PATCH", `/branches/${(await call(h, "GET", "/branches", { token: o.token })).body.data[0].id}`, { token: o.token, body: {} })).status).toBe(400);
    expect((await call(h, "GET", "/branches/not-a-uuid", { token: o.token })).status).toBe(400);
  });
});

describe("closures", () => {
  it("adds salon-wide and branch closures; a branch's list includes the salon-wide ones; from= hides past ones", async () => {
    const o = await register(h);
    const main = (await call(h, "GET", "/branches", { token: o.token })).body.data[0];
    const other = (await call(h, "POST", "/branches", { token: o.token, body: { name: "Other", timezone: "Asia/Kolkata" } })).body;
    const all = await call(h, "POST", "/closures", { token: o.token, body: { startsOn: "2027-01-26", endsOn: "2027-01-26", reason: "Republic Day" } });
    expect(all.status).toBe(201);
    expect(all.body).toMatchObject({ branchId: null, startsOn: "2027-01-26", endsOn: "2027-01-26", reason: "Republic Day" });
    await call(h, "POST", "/closures", { token: o.token, body: { branchId: main.id, startsOn: "2026-12-30", endsOn: "2027-01-02" } });
    await call(h, "POST", "/closures", { token: o.token, body: { branchId: other.id, startsOn: "2027-03-01", endsOn: "2027-03-03" } });

    const forMain = (await call(h, "GET", `/closures?branchId=${main.id}`, { token: o.token })).body.data;
    expect(forMain.map((c: { startsOn: string }) => c.startsOn)).toEqual(["2026-12-30", "2027-01-26"]);
    const fromFeb = (await call(h, "GET", "/closures?from=2027-02-01", { token: o.token })).body.data;
    expect(fromFeb.map((c: { startsOn: string }) => c.startsOn)).toEqual(["2027-03-01"]);
    expect((await call(h, "GET", "/closures?from=2027-02-30", { token: o.token })).status).toBe(400);
  });

  it("dates: leap day yes, made-up day no, end before start no, over a year no", async () => {
    const o = await register(h);
    expect((await call(h, "POST", "/closures", { token: o.token, body: { startsOn: "2028-02-29", endsOn: "2028-02-29" } })).status).toBe(201);
    const fake = await call(h, "POST", "/closures", { token: o.token, body: { startsOn: "2027-02-29", endsOn: "2027-03-01" } });
    expect(fake.status).toBe(400);
    expect(fake.body.error.fields.startsOn).toBeDefined();
    const back = await call(h, "POST", "/closures", { token: o.token, body: { startsOn: "2027-05-10", endsOn: "2027-05-09" } });
    expect(back.body.error.fields.endsOn).toEqual(["Ends before it starts"]);
    // At most 366 days, counting both ends: a whole leap year fits, one day more doesn't.
    expect((await call(h, "POST", "/closures", { token: o.token, body: { startsOn: "2028-01-01", endsOn: "2028-12-31" } })).status).toBe(201);
    expect((await call(h, "POST", "/closures", { token: o.token, body: { startsOn: "2027-01-01", endsOn: "2028-01-02" } })).status).toBe(400);
  });

  it("editing one end is checked against the stored other end; removed closures vanish", async () => {
    const o = await register(h);
    const c = (await call(h, "POST", "/closures", { token: o.token, body: { startsOn: "2027-06-10", endsOn: "2027-06-12" } })).body;
    const bad = await call(h, "PATCH", `/closures/${c.id}`, { token: o.token, body: { endsOn: "2027-06-01" } });
    expect(bad.status).toBe(400);
    const ok = await call(h, "PATCH", `/closures/${c.id}`, { token: o.token, body: { endsOn: "2027-06-20", reason: "" } });
    expect(ok.body).toMatchObject({ startsOn: "2027-06-10", endsOn: "2027-06-20", reason: null });
    expect((await call(h, "DELETE", `/closures/${c.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/closures/${c.id}`, { token: o.token })).status).toBe(404);
    expect((await call(h, "GET", "/closures", { token: o.token })).body.data).toEqual([]);
  });

  it("removing a branch removes its closures", async () => {
    const o = await register(h);
    const b = (await call(h, "POST", "/branches", { token: o.token, body: { name: "Pop-up", timezone: "Asia/Kolkata" } })).body;
    await call(h, "POST", "/closures", { token: o.token, body: { branchId: b.id, startsOn: "2027-08-01", endsOn: "2027-08-02" } });
    await call(h, "DELETE", `/branches/${b.id}`, { token: o.token });
    expect((await call(h, "GET", "/closures", { token: o.token })).body.data).toEqual([]);
    expect((await call(h, "POST", "/closures", { token: o.token, body: { branchId: b.id, startsOn: "2027-08-01", endsOn: "2027-08-02" } })).status).toBe(404);
  });
});

describe("booking settings", () => {
  it("reads the defaults, saves a full policy, and reads it back", async () => {
    const o = await register(h);
    const d = await call(h, "GET", "/booking-settings", { token: o.token });
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ slotIntervalMin: 15, depositMode: "none", depositValue: "0.00", autoConfirm: true });
    const s = await call(h, "PUT", "/booking-settings", { token: o.token, body: booking() });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ minNoticeMin: 120, depositMode: "percent", depositValue: "20.00", requireOtp: true, termsText: "Please arrive 5 minutes early." });
    expect((await call(h, "GET", "/booking-settings", { token: o.token })).body).toEqual(s.body);
    expect(await audits(o.body.tenant.id, "booking_settings.update")).toBe(1);
  });

  it("a deposit amount only counts for percent and fixed; limits are enforced", async () => {
    const o = await register(h);
    expect((await call(h, "PUT", "/booking-settings", { token: o.token, body: booking({ depositMode: "full", depositValue: "50" }) })).body.depositValue).toBe("0.00");
    const bad = await call(h, "PUT", "/booking-settings", { token: o.token, body: booking({ slotIntervalMin: 7, maxAdvanceDays: 0, depositValue: "120", minNoticeMin: -1 }) });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["depositValue", "maxAdvanceDays", "minNoticeMin", "slotIntervalMin"]);
    expect((await call(h, "PUT", "/booking-settings", { token: o.token, body: booking({ depositMode: "fixed", depositValue: "0" }) })).status).toBe(400);
    expect((await call(h, "PUT", "/booking-settings", { token: o.token, body: { slotIntervalMin: 15 } })).status).toBe(400);
  });
});

describe("tax rates", () => {
  it("the preset's rate is the default; a new default replaces it; rates keep 4 decimals", async () => {
    const o = await register(h);
    const first = (await call(h, "GET", "/tax-rates", { token: o.token })).body.data;
    expect(first.filter((t: { isDefault: boolean }) => t.isDefault)).toHaveLength(1);
    const ny = await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "NYC sales tax", rate: "8.875", isInclusive: false, isDefault: true } });
    expect(ny.status).toBe(201);
    expect(ny.body).toMatchObject({ rate: "8.875", isInclusive: false, isDefault: true });
    const list = (await call(h, "GET", "/tax-rates", { token: o.token })).body.data;
    expect(list.filter((t: { isDefault: boolean }) => t.isDefault).map((t: { id: string }) => t.id)).toEqual([ny.body.id]);
  });

  it("several new default rates at once still leave exactly one default", async () => {
    const o = await register(h);
    const rs = await Promise.all(["A", "B", "C", "D"].map((name) => call(h, "POST", "/tax-rates", { token: o.token, body: { name, rate: "5", isDefault: true } })));
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const defaults = (await call(h, "GET", "/tax-rates", { token: o.token })).body.data.filter((t: { isDefault: boolean }) => t.isDefault);
    expect(defaults).toHaveLength(1);
  });

  it("rejects bad rates", async () => {
    const o = await register(h);
    for (const rate of ["101", "-1", "12.34567", "abc"]) {
      const r = await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "X", rate } });
      expect(r.status).toBe(400);
      expect(r.body.error.fields.rate).toBeDefined();
    }
    expect((await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "Zero-rated", rate: 0 } })).status).toBe(201);
  });

  it("removing a rate unlinks the services that used it", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const def = (await call(h, "GET", "/tax-rates", { token: o.token })).body.data[0];
    expect(await servicesTaxed(tenantId, def.id)).toBeGreaterThan(0);
    expect((await call(h, "DELETE", `/tax-rates/${def.id}`, { token: o.token })).status).toBe(204);
    expect(await servicesTaxed(tenantId, def.id)).toBe(0);
    expect((await call(h, "GET", "/tax-rates", { token: o.token })).body.data).toEqual([]);
    expect((await call(h, "PATCH", `/tax-rates/${def.id}`, { token: o.token, body: { name: "Back" } })).status).toBe(404);
  });
});

describe("access", () => {
  it("staff and receptionists can read but not change; managers can change; no token is 401", async () => {
    const o = await register(h);
    const main = (await call(h, "GET", "/branches", { token: o.token })).body.data[0];
    for (const role of ["staff", "receptionist"]) {
      const m = await joinAs(h, o.token, role);
      for (const url of ["/branches", "/closures", "/booking-settings", "/tax-rates"]) expect((await call(h, "GET", url, { token: m.token })).status).toBe(200);
      const writes = [
        call(h, "POST", "/branches", { token: m.token, body: { name: "X", timezone: "Asia/Kolkata" } }),
        call(h, "PUT", `/branches/${main.id}/hours`, { token: m.token, body: { days: week() } }),
        call(h, "POST", "/closures", { token: m.token, body: { startsOn: "2027-01-01", endsOn: "2027-01-01" } }),
        call(h, "PUT", "/booking-settings", { token: m.token, body: booking() }),
        call(h, "POST", "/tax-rates", { token: m.token, body: { name: "X", rate: "5" } }),
      ];
      expect((await Promise.all(writes)).map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    }
    const manager = await joinAs(h, o.token, "manager");
    expect((await call(h, "POST", "/closures", { token: manager.token, body: { startsOn: "2027-01-01", endsOn: "2027-01-01" } })).status).toBe(201);
    for (const url of ["/branches", "/closures", "/booking-settings", "/tax-rates"]) expect((await call(h, "GET", url)).status).toBe(401);
  });

  it("another salon gets 404 for every id of this salon, and nothing changes", async () => {
    const a = await register(h);
    const b = await register(h);
    const branch = (await call(h, "POST", "/branches", { token: a.token, body: { name: "A2", timezone: "Asia/Kolkata" } })).body;
    const closure = (await call(h, "POST", "/closures", { token: a.token, body: { branchId: branch.id, startsOn: "2027-02-01", endsOn: "2027-02-02" } })).body;
    const tax = (await call(h, "GET", "/tax-rates", { token: a.token })).body.data[0];
    await expectIsolated(h, b.token, [
      { method: "GET", url: `/branches/${branch.id}` },
      { method: "PATCH", url: `/branches/${branch.id}`, body: { name: "Taken" } },
      { method: "PUT", url: `/branches/${branch.id}/hours`, body: { days: week() } },
      { method: "DELETE", url: `/branches/${branch.id}` },
      { method: "POST", url: "/closures", body: { branchId: branch.id, startsOn: "2027-02-01", endsOn: "2027-02-01" } },
      { method: "PATCH", url: `/closures/${closure.id}`, body: { reason: "x" } },
      { method: "DELETE", url: `/closures/${closure.id}` },
      { method: "PATCH", url: `/tax-rates/${tax.id}`, body: { name: "x" } },
      { method: "DELETE", url: `/tax-rates/${tax.id}` },
    ]);
    // B's lists don't show A's rows, and A's rows are untouched.
    expect((await call(h, "GET", "/closures", { token: b.token })).body.data).toEqual([]);
    expect((await call(h, "GET", `/branches/${branch.id}`, { token: a.token })).body.name).toBe("A2");
    expect((await call(h, "GET", "/closures", { token: a.token })).body.data).toHaveLength(1);
  });
});
