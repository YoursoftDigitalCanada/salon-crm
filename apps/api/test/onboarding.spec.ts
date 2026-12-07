import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const week = (open = "10:00", close = "20:00") =>
  Array.from({ length: 7 }, (_, weekday) => ({ weekday, isClosed: weekday === 0, openTime: weekday === 0 ? null : open, closeTime: weekday === 0 ? null : close }));
const business = (over: Record<string, unknown> = {}) => ({
  name: "Glow & Go",
  businessType: "salon",
  phone: "+919876543210",
  address: "12 MG Road",
  city: "Bengaluru",
  country: "IN",
  currency: "INR",
  timezone: "Asia/Kolkata",
  locale: "en",
  ...over,
});
const patch = (token: string, step: string, data?: unknown) => call(h, "PATCH", "/onboarding", { token, body: data === undefined ? { step } : { step, data } });

describe("onboarding wizard", () => {
  it("a new salon starts at step 0 with the preset: hours Mon–Sat 10–20, starter services priced 0", async () => {
    const o = await register(h, { businessName: "Fresh Start" });
    expect(o.body.tenant.onboarded).toBe(false);
    const s = await call(h, "GET", "/onboarding", { token: o.token });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ step: 0, done: false, steps: ["business", "hours", "services", "team", "branding"] });
    expect(s.body.business).toMatchObject({ name: "Fresh Start", slug: "fresh-start", businessType: "salon", country: "IN", currency: "INR", timezone: "Asia/Kolkata" });
    expect(s.body.hours).toHaveLength(7);
    expect(s.body.hours[0]).toMatchObject({ weekday: 0, isClosed: true, openTime: null });
    expect(s.body.hours[1]).toMatchObject({ weekday: 1, isClosed: false, openTime: "10:00", closeTime: "20:00" });
    expect(s.body.services.length).toBeGreaterThan(0);
    expect(s.body.services.every((x: { price: string }) => x.price === "0.00")).toBe(true);
    expect(s.body.branding).toEqual({ brandColor: null });
  });

  it("walks all five steps; the session then says onboarded and carries the salon's settings", async () => {
    const o = await register(h);
    const b = await patch(o.token, "business", business({ name: "Velvet Room", currency: "inr" }));
    expect(b.status).toBe(200);
    expect(b.body.step).toBe(1);
    expect(b.body.business).toMatchObject({ name: "Velvet Room", phone: "+919876543210", city: "Bengaluru", currency: "INR" });

    const days = week("09:30", "21:00");
    days[2] = { ...days[2]!, breakStart: "13:00", breakEnd: "14:00" } as (typeof days)[number];
    const hrs = await patch(o.token, "hours", { days });
    expect(hrs.status).toBe(200);
    expect(hrs.body.hours[2]).toMatchObject({ openTime: "09:30", closeTime: "21:00", breakStart: "13:00", breakEnd: "14:00" });

    const current = hrs.body.services as { id: string; name: string; durationMin: number; price: string }[];
    const [first, , ...rest] = current;
    const svc = await patch(o.token, "services", {
      services: [
        { id: first!.id, name: first!.name, durationMin: 45, price: "499.5" },
        { name: "बाल कटवाना ✂️", category: "Hair", durationMin: 30, price: 250 },
        ...rest.map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin, price: "100" })),
      ],
    });
    expect(svc.status).toBe(200);
    expect(svc.body.services).toHaveLength(current.length);
    expect(svc.body.services[0]).toMatchObject({ id: first!.id, durationMin: 45, price: "499.50" });
    expect(svc.body.services[1]).toMatchObject({ name: "बाल कटवाना ✂️", category: "Hair", price: "250.00" });
    // The left-out service is soft-deleted, not destroyed.
    const removed = await h.owner.query(`SELECT deleted_at FROM services WHERE id = $1`, [current[1]!.id]);
    expect(removed.rows[0].deleted_at).not.toBeNull();

    expect((await patch(o.token, "team")).body.step).toBe(4);
    const done = await patch(o.token, "branding", { brandColor: "#7C5CFF" });
    expect(done.body).toMatchObject({ step: 5, done: true, branding: { brandColor: "#7c5cff" } });

    const session = await call(h, "POST", "/auth/refresh", { cookie: o.cookie });
    expect(session.body.tenant).toMatchObject({ name: "Velvet Room", onboarded: true, brandColor: "#7c5cff", currency: "INR", timezone: "Asia/Kolkata" });

    // Revisiting an early step never moves the counter back.
    expect((await patch(o.token, "business", business({ name: "Velvet Room 2" }))).body).toMatchObject({ step: 5, done: true });

    const audit = await h.owner.query(`SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'onboarding.%' ORDER BY created_at`, [o.body.tenant.id]);
    expect(audit.rows.map((r: { action: string }) => r.action)).toEqual([
      "onboarding.business",
      "onboarding.hours",
      "onboarding.services",
      "onboarding.team",
      "onboarding.branding",
      "onboarding.business",
    ]);
  });

  it("changing the business type switches the module set (and the session follows at once)", async () => {
    const o = await register(h);
    expect(o.body.tenant.modules).toContain("inventory");
    const r = await patch(o.token, "business", business({ businessType: "spa" }));
    expect(r.status).toBe(200);
    const s = await call(h, "POST", "/auth/refresh", { cookie: o.cookie });
    expect(s.body.tenant.businessType).toBe("spa");
    expect(s.body.tenant.modules).toEqual(["bookings", "crm", "pos", "notifications"]);
  });

  it("validation errors name the field", async () => {
    const o = await register(h);
    const bad = await patch(o.token, "business", business({ name: "", phone: "12345", timezone: "Mars/Base" }));
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["data.name", "data.phone", "data.timezone"]);

    const days = week();
    days[3] = { weekday: 3, isClosed: false, openTime: "18:00", closeTime: "09:00" };
    const hrs = await patch(o.token, "hours", { days });
    expect(hrs.status).toBe(400);
    expect(Object.keys(hrs.body.error.fields)).toEqual(["data.days.3.closeTime"]);

    expect((await patch(o.token, "hours", { days: week().slice(0, 5) })).status).toBe(400);
    expect((await patch(o.token, "services", { services: [{ name: "A", durationMin: 30, price: "-5" }] })).status).toBe(400);
    expect((await patch(o.token, "branding", { brandColor: "red" })).status).toBe(400);
    expect((await patch(o.token, "billing", {})).status).toBe(400);
    // Nothing above moved the wizard.
    expect((await call(h, "GET", "/onboarding", { token: o.token })).body.step).toBe(0);
  });

  it("an empty service list is allowed (add services later)", async () => {
    const o = await register(h);
    const r = await patch(o.token, "services", { services: [] });
    expect(r.status).toBe(200);
    expect(r.body.services).toEqual([]);
  });

  it("only people who manage settings may run it; staff get 403, strangers 401", async () => {
    const o = await register(h);
    const staff = await joinAs(h, o.token, "staff");
    const receptionist = await joinAs(h, o.token, "receptionist");
    const manager = await joinAs(h, o.token, "manager");
    expect((await call(h, "GET", "/onboarding", { token: staff.token })).status).toBe(403);
    expect((await call(h, "GET", "/onboarding", { token: receptionist.token })).status).toBe(403);
    expect((await patch(staff.token, "team")).status).toBe(403);
    expect((await call(h, "GET", "/onboarding", { token: manager.token })).status).toBe(200);
    expect((await call(h, "GET", "/onboarding")).status).toBe(401);
    expect((await call(h, "GET", "/onboarding", { token: "x.y.z" })).status).toBe(401);
  });

  it("salon B can't read or touch salon A's services through the wizard", async () => {
    const a = await register(h);
    const b = await register(h);
    const aServices = (await call(h, "GET", "/onboarding", { token: a.token })).body.services as { id: string; name: string; durationMin: number }[];
    const bState = (await call(h, "GET", "/onboarding", { token: b.token })).body;
    const aIds = new Set(aServices.map((s) => s.id));
    expect(bState.services.some((s: { id: string }) => aIds.has(s.id))).toBe(false);

    const steal = await patch(b.token, "services", { services: [{ id: aServices[0]!.id, name: "Hijacked", durationMin: 30, price: "1" }] });
    expect(steal.status).toBe(404);
    // Neither salon changed: A's service is intact, B kept its own list (the whole request rolled back).
    const aAfter = (await call(h, "GET", "/onboarding", { token: a.token })).body.services;
    expect(aAfter.map((s: { id: string }) => s.id)).toEqual(aServices.map((s) => s.id));
    expect(aAfter.find((s: { id: string }) => s.id === aServices[0]!.id).name).toBe(aServices[0]!.name);
    expect((await call(h, "GET", "/onboarding", { token: b.token })).body.services).toHaveLength(bState.services.length);
  });

  it("parallel saves of the hours step all succeed and leave exactly one row per weekday", async () => {
    const o = await register(h);
    const results = await Promise.all(["08:00", "09:00", "10:00", "11:00", "12:00"].map((open) => patch(o.token, "hours", { days: week(open, "20:00") })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const rows = await h.owner.query(`SELECT weekday, count(*)::int AS n FROM business_hours WHERE tenant_id = $1 GROUP BY weekday ORDER BY weekday`, [o.body.tenant.id]);
    expect(rows.rows).toHaveLength(7);
    expect(rows.rows.every((r: { n: number }) => r.n === 1)).toBe(true);
  });
});
