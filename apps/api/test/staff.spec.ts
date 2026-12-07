import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const memberId = async (ownerToken: string, email: string) =>
  ((await call(h, "GET", "/members", { token: ownerToken })).body.data as { id: string; email: string }[]).find((m) => m.email === email)!.id;
const person = (over: Record<string, unknown> = {}) => ({ name: "Priya Sharma", title: "Senior stylist", ...over });

describe("staff profiles", () => {
  it("creates a profile with pay; only settings managers see pay", async () => {
    const o = await register(h);
    const r = await call(h, "POST", "/staff", {
      token: o.token,
      body: person({ phone: "+919800000001", email: "Priya@Example.test", color: "#AA33FF", commissionServicePct: "12.5", commissionProductPct: 5 }),
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "Priya Sharma", email: "priya@example.test", color: "#aa33ff", commissionServicePct: "12.5", commissionProductPct: "5", isBookable: true, memberId: null });
    const recep = await joinAs(h, o.token, "receptionist");
    const seen = (await call(h, "GET", "/staff", { token: recep.token })).body.data.find((s: { id: string }) => s.id === r.body.id);
    expect(seen.name).toBe("Priya Sharma");
    expect(seen.commissionServicePct).toBeUndefined();
  });

  it("validates fields", async () => {
    const o = await register(h);
    const r = await call(h, "POST", "/staff", { token: o.token, body: { name: "", email: "nope", phone: "123", color: "red", commissionServicePct: "101" } });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields).sort()).toEqual(["color", "commissionServicePct", "email", "name", "phone"]);
    expect((await call(h, "POST", "/staff", { token: o.token, body: person({ branchId: "00000000-0000-4000-8000-000000000000" }) })).status).toBe(404);
  });

  it("links a team member's login: one login per profile, the link moves on request, and removing the profile unlinks it", async () => {
    const o = await register(h);
    const stylist = await joinAs(h, o.token, "staff");
    const mid = await memberId(o.token, stylist.email);
    const a = (await call(h, "POST", "/staff", { token: o.token, body: person({ name: "A", memberId: mid }) })).body;
    expect(a.memberId).toBe(mid);
    expect((await q("SELECT staff_id FROM memberships WHERE id = $1", [mid]))[0].staff_id).toBe(a.id);

    const b = (await call(h, "POST", "/staff", { token: o.token, body: person({ name: "B" }) })).body;
    const clash = await call(h, "PATCH", `/staff/${b.id}`, { token: o.token, body: { memberId: mid } });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("MEMBER_LINKED");

    expect((await call(h, "PATCH", `/staff/${a.id}`, { token: o.token, body: { memberId: null } })).body.memberId).toBeNull();
    expect((await call(h, "PATCH", `/staff/${b.id}`, { token: o.token, body: { memberId: mid } })).body.memberId).toBe(mid);
    expect((await call(h, "DELETE", `/staff/${b.id}`, { token: o.token })).status).toBe(204);
    expect((await q("SELECT staff_id FROM memberships WHERE id = $1", [mid]))[0].staff_id).toBeNull();
    expect((await call(h, "GET", `/staff/${b.id}`, { token: o.token })).status).toBe(404);
  });

  it("two profiles grabbing the same login at once: exactly one wins", async () => {
    const o = await register(h);
    const m = await joinAs(h, o.token, "staff");
    const mid = await memberId(o.token, m.email);
    const rs = await Promise.all(["X", "Y", "Z"].map((name) => call(h, "POST", "/staff", { token: o.token, body: person({ name, memberId: mid }) })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it("filters by branch (branchless staff work everywhere) and active", async () => {
    const o = await register(h);
    const main = (await call(h, "GET", "/branches", { token: o.token })).body.data[0];
    const other = (await call(h, "POST", "/branches", { token: o.token, body: { name: "Other", timezone: "Asia/Kolkata" } })).body;
    await call(h, "POST", "/staff", { token: o.token, body: person({ name: "Floater" }) });
    await call(h, "POST", "/staff", { token: o.token, body: person({ name: "Main only", branchId: main.id }) });
    await call(h, "POST", "/staff", { token: o.token, body: person({ name: "Other only", branchId: other.id }) });
    await call(h, "POST", "/staff", { token: o.token, body: person({ name: "On leave", isActive: false }) });
    const names = (await call(h, "GET", `/staff?branchId=${main.id}&active=true`, { token: o.token })).body.data.map((s: { name: string }) => s.name);
    expect(names).toEqual(["Floater", "Main only"]);
  });
});

describe("shifts", () => {
  it("sets a week with a split shift, a break and a seasonal rota", async () => {
    const o = await register(h);
    const s = (await call(h, "POST", "/staff", { token: o.token, body: person() })).body;
    const shifts = [
      { weekday: 1, startTime: "09:00", endTime: "13:00" },
      { weekday: 1, startTime: "15:00", endTime: "19:00" },
      { weekday: 2, startTime: "10:00", endTime: "18:00", breakStart: "13:00", breakEnd: "13:30" },
      // Two rotas for the same hours on different dates don't clash.
      { weekday: 6, startTime: "10:00", endTime: "16:00", validFrom: "2027-01-01", validTo: "2027-03-31" },
      { weekday: 6, startTime: "10:00", endTime: "20:00", validFrom: "2027-04-01" },
    ];
    const r = await call(h, "PUT", `/staff/${s.id}/shifts`, { token: o.token, body: { shifts } });
    expect(r.status).toBe(200);
    expect(r.body.shifts).toHaveLength(5);
    expect(r.body.shifts[4]).toMatchObject({ weekday: 6, validFrom: "2027-04-01", validTo: null });
    // Replacing with an empty week clears them.
    expect((await call(h, "PUT", `/staff/${s.id}/shifts`, { token: o.token, body: { shifts: [] } })).body.shifts).toEqual([]);
    expect((await call(h, "GET", `/staff/${s.id}`, { token: o.token })).body.shifts).toEqual([]);
  });

  it("refuses overlapping shifts, backwards times and breaks outside the shift", async () => {
    const o = await register(h);
    const s = (await call(h, "POST", "/staff", { token: o.token, body: person() })).body;
    const put = (shifts: unknown[]) => call(h, "PUT", `/staff/${s.id}/shifts`, { token: o.token, body: { shifts } });
    const overlap = await put([
      { weekday: 3, startTime: "09:00", endTime: "14:00" },
      { weekday: 3, startTime: "13:00", endTime: "18:00" },
    ]);
    expect(overlap.status).toBe(400);
    expect(overlap.body.error.fields["shifts.1.startTime"]).toEqual(["Overlaps another shift that day"]);
    // Touching ends (14:00 / 14:00) is not an overlap.
    expect((await put([{ weekday: 3, startTime: "09:00", endTime: "14:00" }, { weekday: 3, startTime: "14:00", endTime: "18:00" }])).status).toBe(200);
    expect((await put([{ weekday: 3, startTime: "18:00", endTime: "09:00" }])).status).toBe(400);
    expect((await put([{ weekday: 3, startTime: "09:00", endTime: "17:00", breakStart: "08:30", breakEnd: "09:30" }])).status).toBe(400);
    expect((await put([{ weekday: 7, startTime: "09:00", endTime: "17:00" }])).status).toBe(400);
    expect((await put([{ weekday: 3, startTime: "09:00", endTime: "17:00", validFrom: "2027-05-01", validTo: "2027-04-01" }])).status).toBe(400);
  });
});

describe("services they do", () => {
  it("sets the list with own prices and durations; replacing drops the rest; unknown services are 404", async () => {
    const o = await register(h);
    const s = (await call(h, "POST", "/staff", { token: o.token, body: person() })).body;
    const [x, y] = (await call(h, "GET", "/services", { token: o.token })).body.data as { id: string }[];
    const r = await call(h, "PUT", `/staff/${s.id}/services`, { token: o.token, body: { services: [{ serviceId: x!.id, priceOverride: "799", durationOverride: 50 }, { serviceId: y!.id }] } });
    expect(r.status).toBe(200);
    expect(r.body.services).toEqual([
      { serviceId: x!.id, priceOverride: "799.00", durationOverride: 50 },
      { serviceId: y!.id, priceOverride: null, durationOverride: null },
    ]);
    expect((await call(h, "PUT", `/staff/${s.id}/services`, { token: o.token, body: { services: [{ serviceId: y!.id }] } })).body.services.map((v: { serviceId: string }) => v.serviceId)).toEqual([y!.id]);
    const ghost = await call(h, "PUT", `/staff/${s.id}/services`, { token: o.token, body: { services: [{ serviceId: "00000000-0000-4000-8000-000000000000" }] } });
    expect(ghost.status).toBe(404);
    expect(ghost.body.error.fields.services).toBeDefined();
    expect((await call(h, "PUT", `/staff/${s.id}/services`, { token: o.token, body: { services: [{ serviceId: y!.id }, { serviceId: y!.id }] } })).status).toBe(400);
    // A removed service drops out of their list.
    await call(h, "DELETE", `/services/${y!.id}`, { token: o.token });
    expect((await call(h, "GET", `/staff/${s.id}`, { token: o.token })).body.services).toEqual([]);
  });
});

describe("time off", () => {
  it("adds, lists from a time, edits one end and removes; times keep their instant across time zones", async () => {
    const o = await register(h);
    const s = (await call(h, "POST", "/staff", { token: o.token, body: person() })).body;
    const add = await call(h, "POST", `/staff/${s.id}/time-off`, { token: o.token, body: { startsAt: "2027-03-10T09:00:00+05:30", endsAt: "2027-03-12T18:00:00+05:30", reason: "Wedding" } });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ startsAt: "2027-03-10T03:30:00.000Z", endsAt: "2027-03-12T12:30:00.000Z", reason: "Wedding", approvedBy: o.body.user.id });
    await call(h, "POST", `/staff/${s.id}/time-off`, { token: o.token, body: { startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-02T00:00:00Z" } });
    const later = (await call(h, "GET", `/staff/${s.id}/time-off?from=2027-02-01T00:00:00Z`, { token: o.token })).body.data;
    expect(later.map((t: { id: string }) => t.id)).toEqual([add.body.id]);
    const bad = await call(h, "PATCH", `/staff/${s.id}/time-off/${add.body.id}`, { token: o.token, body: { endsAt: "2027-03-09T00:00:00Z" } });
    expect(bad.status).toBe(400);
    expect((await call(h, "PATCH", `/staff/${s.id}/time-off/${add.body.id}`, { token: o.token, body: { endsAt: "2027-03-13T00:00:00Z" } })).body.endsAt).toBe("2027-03-13T00:00:00.000Z");
    expect((await call(h, "DELETE", `/staff/${s.id}/time-off/${add.body.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/staff/${s.id}/time-off/${add.body.id}`, { token: o.token })).status).toBe(404);
  });

  it("needs a time zone, ends after it starts, at most a year (DST-crossing ranges are fine)", async () => {
    const o = await register(h);
    const s = (await call(h, "POST", "/staff", { token: o.token, body: person() })).body;
    const post = (startsAt: string, endsAt: string) => call(h, "POST", `/staff/${s.id}/time-off`, { token: o.token, body: { startsAt, endsAt } });
    expect((await post("2027-03-10T09:00:00", "2027-03-10T18:00:00")).status).toBe(400);
    expect((await post("2027-03-10T09:00:00Z", "2027-03-10T09:00:00Z")).status).toBe(400);
    expect((await post("2027-01-01T00:00:00Z", "2028-01-02T00:00:01Z")).status).toBe(400);
    // Europe's clocks go forward on 2027-03-28: the stored instants are exact.
    const dst = await post("2027-03-27T09:00:00+01:00", "2027-03-29T09:00:00+02:00");
    expect(dst.status).toBe(201);
    expect(dst.body).toMatchObject({ startsAt: "2027-03-27T08:00:00.000Z", endsAt: "2027-03-29T07:00:00.000Z" });
  });

  it("another staff member's time off can't be reached through this profile", async () => {
    const o = await register(h);
    const [s1, s2] = await Promise.all(["One", "Two"].map(async (name) => (await call(h, "POST", "/staff", { token: o.token, body: person({ name }) })).body));
    const off = (await call(h, "POST", `/staff/${s1.id}/time-off`, { token: o.token, body: { startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-02T00:00:00Z" } })).body;
    expect((await call(h, "PATCH", `/staff/${s2.id}/time-off/${off.id}`, { token: o.token, body: { reason: "x" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/staff/${s2.id}/time-off/${off.id}`, { token: o.token })).status).toBe(404);
  });
});

describe("access", () => {
  it("everyone reads the team; staff and receptionists can't change it; no token is 401; changes are audited", async () => {
    const o = await register(h);
    const s = (await call(h, "POST", "/staff", { token: o.token, body: person() })).body;
    for (const role of ["staff", "receptionist"]) {
      const m = await joinAs(h, o.token, role);
      for (const url of ["/staff", `/staff/${s.id}`, `/staff/${s.id}/time-off`]) expect((await call(h, "GET", url, { token: m.token })).status).toBe(200);
      const writes = await Promise.all([
        call(h, "POST", "/staff", { token: m.token, body: person() }),
        call(h, "PATCH", `/staff/${s.id}`, { token: m.token, body: { name: "x" } }),
        call(h, "PUT", `/staff/${s.id}/shifts`, { token: m.token, body: { shifts: [] } }),
        call(h, "PUT", `/staff/${s.id}/services`, { token: m.token, body: { services: [] } }),
        call(h, "POST", `/staff/${s.id}/time-off`, { token: m.token, body: { startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-02T00:00:00Z" } }),
      ]);
      expect(writes.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    }
    expect((await call(h, "GET", "/staff")).status).toBe(401);
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'staff.create'", [o.body.tenant.id]))[0].n).toBe(1);
  });

  it("another salon gets 404 for every id of this salon and can't link this salon's members", async () => {
    const a = await register(h);
    const b = await register(h);
    const s = (await call(h, "POST", "/staff", { token: a.token, body: person() })).body;
    const off = (await call(h, "POST", `/staff/${s.id}/time-off`, { token: a.token, body: { startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-02T00:00:00Z" } })).body;
    const am = await joinAs(h, a.token, "staff");
    const aMember = await memberId(a.token, am.email);
    const aService = (await call(h, "GET", "/services", { token: a.token })).body.data[0].id;
    const bStaff = (await call(h, "POST", "/staff", { token: b.token, body: person() })).body;
    await expectIsolated(h, b.token, [
      { method: "GET", url: `/staff/${s.id}` },
      { method: "PATCH", url: `/staff/${s.id}`, body: { name: "x" } },
      { method: "DELETE", url: `/staff/${s.id}` },
      { method: "PUT", url: `/staff/${s.id}/shifts`, body: { shifts: [] } },
      { method: "PUT", url: `/staff/${s.id}/services`, body: { services: [] } },
      { method: "GET", url: `/staff/${s.id}/time-off` },
      { method: "POST", url: `/staff/${s.id}/time-off`, body: { startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-02T00:00:00Z" } },
      { method: "PATCH", url: `/staff/${s.id}/time-off/${off.id}`, body: { reason: "x" } },
      { method: "DELETE", url: `/staff/${s.id}/time-off/${off.id}` },
      { method: "PATCH", url: `/staff/${bStaff.id}`, body: { memberId: aMember } },
      { method: "PUT", url: `/staff/${bStaff.id}/services`, body: { services: [{ serviceId: aService }] } },
    ]);
    expect((await call(h, "GET", `/staff/${s.id}`, { token: a.token })).body.name).toBe("Priya Sharma");
  });
});
