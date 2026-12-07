// The public booking page's data (PLAN.md §D, §7 "Public"): GET /public/:slug and GET /public/:slug/availability, no sign-in.
import { nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const slugOf = async (s: Salon) =>
  (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
const get = (url: string) => call(h, "GET", url, { origin: null });

describe("GET /public/:slug", () => {
  it("the salon page: services with who does them and their prices, staff without private details, hours, booking rules", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    await call(h, "PATCH", `/staff/${s.staff[0]}`, {
      token: s.token,
      body: { phone: "+919800000001", email: "asha@example.test", title: "Senior stylist" },
    });
    // hidden: not bookable online, inactive, a stylist who isn't bookable, a service only they do
    const hidden = (
      await call(h, "POST", "/services", {
        token: s.token,
        body: { name: "Staff only", durationMin: 30, price: "100", onlineBookable: false },
      })
    ).body.id;
    const off = (
      await call(h, "POST", "/services", {
        token: s.token,
        body: { name: "Old", durationMin: 30, price: "100" },
      })
    ).body.id;
    await call(h, "PATCH", `/services/${off}`, { token: s.token, body: { isActive: false } });
    const ghost = (
      await call(h, "POST", "/staff", {
        token: s.token,
        body: { name: "Chitra", isBookable: false },
      })
    ).body.id;
    const lonely = (
      await call(h, "POST", "/services", {
        token: s.token,
        body: { name: "Only Chitra", durationMin: 30, price: "100" },
      })
    ).body.id;
    await call(h, "PUT", `/staff/${ghost}/services`, {
      token: s.token,
      body: { services: [{ serviceId: lonely }, { serviceId: hidden }] },
    });

    const r = await get(`/public/${slug.toUpperCase()}`);
    expect(r.status).toBe(200);
    expect(r.body.salon).toMatchObject({
      slug,
      currency: expect.any(String),
      timezone: "Asia/Kolkata",
      takesBookings: true,
    });
    expect(r.body.services.map((x: { name: string }) => x.name).sort()).toEqual([
      "Colour",
      "Cut",
      "Group class",
    ]);
    const colour = r.body.services.find((x: { name: string }) => x.name === "Colour");
    expect(colour).toMatchObject({ durationMin: 60, price: "2000", priceType: "fixed" });
    expect(colour.staff).toEqual(
      expect.arrayContaining([
        { id: s.staff[0], price: "2000", durationMin: 60 },
        { id: s.staff[1], price: "2500", durationMin: 60 },
      ]),
    );
    expect(r.body.staff.map((x: { name: string }) => x.name)).toEqual(["Asha", "Bela"]);
    expect(r.body.staff[0]).toMatchObject({ name: "Asha", title: "Senior stylist" });
    const text = JSON.stringify(r.body);
    for (const secret of [
      "9800000001",
      "asha@example.test",
      "commission",
      "Chitra",
      "Staff only",
      "internal",
    ])
      expect(text).not.toContain(secret);
    expect(r.body.branches).toHaveLength(1);
    expect(r.body.branches[0].hours).toHaveLength(7);
    expect(
      r.body.branches[0].hours.find((x: { weekday: number }) => x.weekday === 0),
    ).toMatchObject({ isClosed: true });
    expect(r.body.booking).toMatchObject({
      allowAnyStaff: true,
      requireOtp: false,
      minNoticeMin: 60,
      maxAdvanceDays: 60,
      depositMode: "none",
      turnstileSiteKey: null,
    });
  });

  it("unknown, malformed, removed, suspended and bookings-off salons are 404; a read-only salon shows but takes no bookings", async () => {
    for (const bad of ["no-such-salon-here", "a", "../etc", "%00", "x".repeat(80)])
      expect((await get(`/public/${bad}`)).status).toBe(404);
    const s = await salonIn(h);
    const slug = await slugOf(s);
    await q("UPDATE tenants SET status = 'read_only' WHERE id = $1", [s.tenantId]);
    expect((await get(`/public/${slug}`)).body.salon.takesBookings).toBe(false);
    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [s.tenantId]);
    expect((await get(`/public/${slug}`)).status).toBe(404);
    await q("UPDATE tenants SET status = 'active', enabled_modules = '{crm}' WHERE id = $1", [
      s.tenantId,
    ]);
    const r = await get(`/public/${slug}`);
    expect(r.status).toBe(404);
    expect(r.body.error.message).toBe("This booking page doesn't exist");
    await q("UPDATE tenants SET enabled_modules = '{bookings}', deleted_at = now() WHERE id = $1", [
      s.tenantId,
    ]);
    expect((await get(`/public/${slug}`)).status).toBe(404);
  });

  it("a verified custom domain finds the salon; an unverified one doesn't", async () => {
    const s = await salonIn(h);
    const host = `book-${Date.now()}.example.test`;
    await q("UPDATE tenants SET custom_domain = $2 WHERE id = $1", [s.tenantId, host]);
    expect((await get(`/public/${host}`)).status).toBe(404);
    await q("UPDATE tenants SET domain_verified_at = now() WHERE id = $1", [s.tenantId]);
    expect((await get(`/public/${host.toUpperCase()}`)).body.salon.slug).toBe(await slugOf(s));
  });
});

describe("GET /public/:slug/availability", () => {
  it("free times under the online rules: minimum notice and how far ahead", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    const r = await get(`/public/${slug}/availability?serviceIds=${s.svc.cut}&date=${TUESDAY}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ date: TUESDAY, timezone: "Asia/Kolkata", reason: null });
    expect(r.body.slots[0]).toMatchObject({
      time: "10:00",
      staffIds: expect.arrayContaining(s.staff),
    });
    // further than the salon's 60 days (signed-in staff may book further)
    const far = new Date(Date.now() + 70 * 86_400_000).toISOString().slice(0, 10);
    const tooFar = await get(`/public/${slug}/availability?serviceIds=${s.svc.cut}&date=${far}`);
    expect(tooFar.body.slots).toEqual([]);
    expect(tooFar.body.reason).toBe("too_far");
    expect(
      (
        await call(h, "GET", `/availability?serviceIds=${s.svc.cut}&date=${far}`, {
          token: s.token,
        })
      ).body.slots.length,
    ).toBeGreaterThan(0);
    // one stylist
    const one = await get(
      `/public/${slug}/availability?serviceIds=${s.svc.cut}&staffId=${s.staff[1]}&date=${TUESDAY}`,
    );
    expect(
      one.body.slots.every((x: { staffIds: string[] }) => x.staffIds.join() === s.staff[1]),
    ).toBe(true);
  });

  it("what can't be asked: bad query (400 with fields), staff-only or another salon's service, hidden or other salon's stylist, 'any' when the salon wants a choice", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const slug = await slugOf(s);
    const bad = await get(`/public/${slug}/availability?serviceIds=nope&date=tomorrow`);
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["date", "serviceIds.0"]);
    const hidden = (
      await call(h, "POST", "/services", {
        token: s.token,
        body: { name: "Staff only", durationMin: 30, price: "100", onlineBookable: false },
      })
    ).body.id;
    const ghost = (
      await call(h, "POST", "/staff", {
        token: s.token,
        body: { name: "Chitra", isBookable: false },
      })
    ).body.id;
    for (const url of [
      `serviceIds=${hidden}&date=${TUESDAY}`,
      `serviceIds=${other.svc.cut}&date=${TUESDAY}`,
      `serviceIds=${s.svc.cut},${other.svc.cut}&date=${TUESDAY}`,
      `serviceIds=${s.svc.cut}&staffId=${ghost}&date=${TUESDAY}`,
      `serviceIds=${s.svc.cut}&staffId=${other.staff[0]}&date=${TUESDAY}`,
      `serviceIds=${s.svc.cut}&branchId=${(await call(h, "GET", "/branches", { token: other.token })).body.data[0].id}&date=${TUESDAY}`,
    ])
      expect([url, (await get(`/public/${slug}/availability?${url}`)).status]).toEqual([url, 404]);
    await q("UPDATE booking_settings SET allow_any_staff = false WHERE tenant_id = $1", [
      s.tenantId,
    ]);
    expect(
      (await get(`/public/${slug}/availability?serviceIds=${s.svc.cut}&date=${TUESDAY}`)).status,
    ).toBe(404);
    expect(
      (
        await get(
          `/public/${slug}/availability?serviceIds=${s.svc.cut}&staffId=${s.staff[0]}&date=${TUESDAY}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (await get(`/public/no-such-salon-here/availability?serviceIds=${s.svc.cut}&date=${TUESDAY}`))
        .status,
    ).toBe(404);
  });
});
