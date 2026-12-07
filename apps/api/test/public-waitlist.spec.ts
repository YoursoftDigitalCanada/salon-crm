// The public waitlist (PLAN.md §7 "Public" POST /public/:slug/waitlist, §B "waitlist with auto-offer").
import { nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const slugOf = async (s: Salon) =>
  (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
let phoneN = 0;
const localPhone = () =>
  `96${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++phoneN % 100).padStart(2, "0")}`;
const plus = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

async function join(
  s: Salon,
  over: Record<string, unknown> = {},
  opts: { ip?: string; key?: string; slug?: string } = {},
) {
  return call(h, "POST", `/public/${opts.slug ?? (await slugOf(s))}/waitlist`, {
    origin: null,
    ip: opts.ip ?? freshIp(),
    headers: opts.key ? { "idempotency-key": opts.key } : {},
    body: {
      serviceId: s.svc.cut,
      dateFrom: TUESDAY,
      dateTo: plus(TUESDAY, 6),
      timePref: "evening",
      firstName: "Ann",
      phone: localPhone(),
      ...over,
    },
  });
}

describe("POST /public/:slug/waitlist", () => {
  it("joins with a name and a phone: the client is found or added, the salon sees the entry, audited without a user", async () => {
    const s = await salonIn(h);
    const phone = localPhone();
    const ip = freshIp();
    const r = await join(s, { phone, staffId: s.staff[1], notes: "After work" }, { ip });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      status: "waiting",
      serviceName: "Cut",
      dateFrom: TUESDAY,
      dateTo: plus(TUESDAY, 6),
      timePref: "evening",
    });
    const list = await call(h, "GET", "/waitlist", { token: s.token });
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({
      clientName: "Ann",
      clientPhone: `+91${phone}`,
      staffName: "Bela",
      notes: "After work",
    });
    expect(
      await q(
        "SELECT user_id, ip FROM audit_logs WHERE tenant_id = $1 AND action = 'waitlist.create'",
        [s.tenantId],
      ),
    ).toEqual([{ user_id: null, ip }]);
    // a client who booked before is the same client
    const again = await join(s, { phone, serviceId: s.svc.colour, firstName: "Someone else" });
    expect(again.status).toBe(201);
    const clients = await q("SELECT first_name FROM clients WHERE tenant_id = $1", [s.tenantId]);
    expect(clients).toEqual([{ first_name: "Ann" }]);
  });

  it("once per service: twice is 409 ALREADY_WAITING; a repeated Idempotency-Key joins once", async () => {
    const s = await salonIn(h);
    const phone = localPhone();
    expect((await join(s, { phone })).status).toBe(201);
    const twice = await join(s, { phone });
    expect([twice.status, twice.body.error.code]).toEqual([409, "ALREADY_WAITING"]);
    const key = `wl-${Date.now()}`;
    const p2 = localPhone();
    const [a, b] = [await join(s, { phone: p2 }, { key }), await join(s, { phone: p2 }, { key })];
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(
      (await q("SELECT count(*)::int AS n FROM waitlist WHERE tenant_id = $1", [s.tenantId]))[0].n,
    ).toBe(2);
  });

  it("validation: 400 with fields (days, time of day, phone, a last day gone by)", async () => {
    const s = await salonIn(h);
    for (const [over, fields] of [
      [{ dateTo: plus(TUESDAY, -1) }, ["dateTo"]],
      [{ dateTo: plus(TUESDAY, 40) }, ["dateTo"]],
      [{ timePref: "night", serviceId: "x" }, ["serviceId", "timePref"]],
      [{ phone: "12" }, ["phone"]],
      [{ phone: "abcdefgh" }, ["phone"]],
      [{ dateFrom: "2020-01-01", dateTo: "2020-01-05" }, ["dateTo"]],
      [{ firstName: "" }, ["firstName"]],
    ] as const) {
      const r = await join(s, over);
      expect([
        JSON.stringify(over),
        r.status,
        Object.keys(r.body.error.fields ?? {}).sort(),
      ]).toEqual([JSON.stringify(over), 400, [...fields]]);
    }
  });

  it("what can't be asked: staff-only or another salon's service, hidden or other salon's stylist, a salon without a waitlist (404); read-only (403); unknown salon (404)", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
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
    for (const over of [
      { serviceId: hidden },
      { serviceId: other.svc.cut },
      { staffId: ghost },
      { staffId: other.staff[0] },
    ])
      expect([JSON.stringify(over), (await join(s, over)).status]).toEqual([
        JSON.stringify(over),
        404,
      ]);
    await q("UPDATE booking_settings SET waitlist_enabled = false WHERE tenant_id = $1", [
      s.tenantId,
    ]);
    expect((await join(s)).status).toBe(404);
    await q("UPDATE booking_settings SET waitlist_enabled = true WHERE tenant_id = $1", [
      s.tenantId,
    ]);
    await q("UPDATE tenants SET status = 'read_only' WHERE id = $1", [s.tenantId]);
    const ro = await join(s);
    expect([ro.status, ro.body.error.code]).toEqual([403, "BOOKINGS_CLOSED"]);
    expect((await join(s, {}, { slug: "no-such-salon-here" })).status).toBe(404);
    expect(
      (await q("SELECT count(*)::int AS n FROM waitlist WHERE tenant_id = $1", [s.tenantId]))[0].n,
    ).toBe(0);
  });

  it("when the salon asks for codes, one is needed here too; 10 tries an address per 10 minutes", async () => {
    const s = await salonIn(h);
    await q("UPDATE booking_settings SET require_otp = true WHERE tenant_id = $1", [s.tenantId]);
    const r = await join(s);
    expect([r.status, r.body.error.code, Object.keys(r.body.error.fields)]).toEqual([
      400,
      "OTP_REQUIRED",
      ["otpCode"],
    ]);
    await q("UPDATE booking_settings SET require_otp = false WHERE tenant_id = $1", [s.tenantId]);
    const ip = freshIp();
    for (let i = 0; i < 10; i++) expect((await join(s, {}, { ip })).status).toBe(201);
    const last = await join(s, {}, { ip });
    expect(last.status).toBe(429);
    expect(last.headers["retry-after"]).toBeDefined();
  });
});
