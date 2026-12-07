// The client's manage link (PLAN.md §D "a link to cancel or reschedule", §7 "Public"): GET and PATCH
// /public/bookings/:ref?token=, and the confirmation email that carries the link.
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness, waitForMail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const WEDNESDAY = nextWeekday(3);
const slugOf = async (s: Salon) =>
  (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
let phoneN = 0;
const localPhone = () =>
  `97${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++phoneN % 100).padStart(2, "0")}`;

interface Booked {
  ref: string;
  token: string;
  status: string;
}
async function book(s: Salon, over: Record<string, unknown> = {}): Promise<Booked> {
  const r = await call(h, "POST", `/public/${await slugOf(s)}/bookings`, {
    origin: null,
    ip: freshIp(),
    body: {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "10:00"),
      firstName: "Ann",
      phone: localPhone(),
      ...over,
    },
  });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  const url = new URL(r.body.manageUrl as string);
  return { ref: r.body.ref, token: url.searchParams.get("token")!, status: r.body.status };
}
const view = (b: { ref: string; token: string }, ip = freshIp()) =>
  call(h, "GET", `/public/bookings/${b.ref}?token=${encodeURIComponent(b.token)}`, {
    origin: null,
    ip,
  });
const change = (b: { ref: string; token: string }, body: Record<string, unknown>, ip = freshIp()) =>
  call(h, "PATCH", `/public/bookings/${b.ref}?token=${encodeURIComponent(b.token)}`, {
    origin: null,
    ip,
    body,
  });
const freeAt = async (s: Salon, date: string, time: string, staffId = s.staff[0]) =>
  (
    await call(
      h,
      "GET",
      `/public/${await slugOf(s)}/availability?serviceIds=${s.svc.cut}&staffId=${staffId}&date=${date}`,
      { origin: null },
    )
  ).body.slots.some((x: { time: string }) => x.time === time);

describe("GET /public/bookings/:ref", () => {
  it("the client's booking: what, when, where, and what they may still change; nothing private", async () => {
    const s = await salonIn(h);
    await call(
      h,
      "PATCH",
      `/branches/${(await call(h, "GET", "/branches", { token: s.token })).body.data[0].id}`,
      {
        token: s.token,
        body: { address: "12 MG Road", city: "Pune", phone: "+912012345678" },
      },
    );
    const b = await book(s, { notes: "Window seat" });
    const r = await view(b);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      ref: b.ref,
      status: "confirmed",
      startsAt: at(TUESDAY, "10:00"),
      firstName: "Ann",
      salon: { slug: await slugOf(s), currency: expect.any(String) },
      branch: { address: "12 MG Road, Pune", phone: "+912012345678", timezone: "Asia/Kolkata" },
      items: [{ serviceName: "Cut", staffName: "Asha", price: "500" }],
      total: "500.00",
      staffId: s.staff[0],
      canCancel: true,
      canReschedule: true,
    });
    // windows: 4 hours before by default
    expect(Date.parse(r.body.startsAt) - Date.parse(r.body.cancelBefore)).toBe(4 * 3_600_000);
    const text = JSON.stringify(r.body);
    for (const secret of [b.token, "phone_e164", "internal", "manage_token", s.tenantId])
      expect(text).not.toContain(secret);
    // the ref is read in any case
    expect((await view({ ...b, ref: b.ref.toLowerCase() })).status).toBe(200);
  });

  it("a wrong, foreign or malformed link is the same 404 (or 400 for a token that can't be one); removed bookings and closed salons too", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const b = await book(s);
    const b2 = await book(s, { startsAt: at(TUESDAY, "11:00") });
    const o = await book(other);
    const wrongToken = `${b.token.slice(0, -2)}${b.token.endsWith("AA") ? "BB" : "AA"}`;
    for (const bad of [
      { ref: b.ref, token: wrongToken },
      { ref: b2.ref, token: b.token }, // someone else's ref with my token
      { ref: "Z99999", token: b.token },
    ]) {
      const r = await view(bad);
      expect([bad.ref, r.status, r.body.error?.message]).toEqual([
        bad.ref,
        404,
        "We couldn't find that booking",
      ]);
      expect((await change(bad, { action: "cancel" })).status).toBe(404);
    }
    // Refs repeat between salons (each counts from A00001): the token decides whose booking it is.
    expect(o.ref).toBe(b.ref);
    expect((await view({ ref: b.ref, token: o.token })).body.salon.slug).toBe(await slugOf(other));
    expect((await view(b)).body.salon.slug).toBe(await slugOf(s));
    const malformed = await call(h, "GET", `/public/bookings/${b.ref}?token=short`, {
      origin: null,
    });
    expect(malformed.status).toBe(400);
    expect(Object.keys(malformed.body.error.fields)).toEqual(["token"]);
    expect((await call(h, "GET", `/public/bookings/${b.ref}`, { origin: null })).status).toBe(400);

    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [s.tenantId]);
    expect((await view(b)).status).toBe(404);
    await q("UPDATE tenants SET status = 'active' WHERE id = $1", [s.tenantId]);
    await q("UPDATE appointments SET deleted_at = now() WHERE tenant_id = $1 AND ref_code = $2", [
      s.tenantId,
      b.ref,
    ]);
    expect((await view(b)).status).toBe(404);
  });

  it("60 looks an address in 10 minutes, then 429 with Retry-After", async () => {
    const s = await salonIn(h);
    const b = await book(s);
    const ip = freshIp();
    for (let i = 0; i < 60; i++) expect((await view(b, ip)).status).toBe(200);
    const r = await view(b, ip);
    expect(r.status).toBe(429);
    expect(r.headers["retry-after"]).toBeDefined();
    expect((await view(b)).status).toBe(200); // another address
  });
});

describe("PATCH /public/bookings/:ref", () => {
  it("cancel: the booking is cancelled with the reason, audited without a user, the time is free again; pressing twice is fine", async () => {
    const s = await salonIn(h);
    const b = await book(s);
    expect(await freeAt(s, TUESDAY, "10:00")).toBe(false);
    const ip = freshIp();
    const r = await change(b, { action: "cancel", reason: "Feeling unwell" }, ip);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "cancelled", canCancel: false, canReschedule: false });
    const row = (
      await q("SELECT status, cancel_reason, cancelled_by FROM appointments WHERE tenant_id = $1", [
        s.tenantId,
      ])
    )[0];
    expect(row).toEqual({
      status: "cancelled",
      cancel_reason: "Feeling unwell",
      cancelled_by: null,
    });
    const audit = await q(
      "SELECT user_id, ip FROM audit_logs WHERE tenant_id = $1 AND action = 'appointment.cancel'",
      [s.tenantId],
    );
    expect(audit).toEqual([{ user_id: null, ip }]);
    expect(await freeAt(s, TUESDAY, "10:00")).toBe(true);
    expect((await change(b, { action: "cancel" })).body.status).toBe("cancelled");
    expect(
      (
        await q(
          "SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'appointment.cancel'",
          [s.tenantId],
        )
      )[0].n,
    ).toBe(1);
    // and a cancelled booking can't be moved
    const moved = await change(b, { action: "reschedule", startsAt: at(TUESDAY, "11:00") });
    expect([moved.status, moved.body.error.code]).toEqual([409, "TOO_LATE"]);
  });

  it("reschedule: another free time (and stylist); the old time is free; audited; the same time is a no-op", async () => {
    const s = await salonIn(h);
    const b = await book(s);
    const r = await change(b, { action: "reschedule", startsAt: at(WEDNESDAY, "11:30") });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      status: "confirmed",
      startsAt: at(WEDNESDAY, "11:30"),
      items: [{ staffName: "Asha" }],
    });
    expect(await freeAt(s, TUESDAY, "10:00")).toBe(true);
    expect(await freeAt(s, WEDNESDAY, "11:30")).toBe(false);
    const to = await change(b, {
      action: "reschedule",
      startsAt: at(WEDNESDAY, "11:30"),
      staffId: s.staff[1],
    });
    expect(to.status).toBe(200);
    expect(to.body).toMatchObject({ staffId: s.staff[1], items: [{ staffName: "Bela" }] });
    // a small shift into its own old time works (its old time doesn't count against it)
    expect(
      (await change(b, { action: "reschedule", startsAt: at(WEDNESDAY, "11:45") })).status,
    ).toBe(200);
    // the same time again: nothing to do
    expect(
      (await change(b, { action: "reschedule", startsAt: at(WEDNESDAY, "11:45") })).status,
    ).toBe(200);
    const audit = await q(
      "SELECT user_id FROM audit_logs WHERE tenant_id = $1 AND action = 'appointment.move'",
      [s.tenantId],
    );
    expect(audit).toHaveLength(3);
    expect(audit.every((x: { user_id: string | null }) => x.user_id === null)).toBe(true);
  });

  it("a new time the booking page wouldn't offer is 409 SLOT_TAKEN: taken, too soon, too far, off the grid, closed; hidden or other salon's stylist is 404", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const b = await book(s);
    await book(s, { startsAt: at(TUESDAY, "11:00") });
    const far = new Date(Date.now() + 70 * 86_400_000);
    while (far.getUTCDay() === 0) far.setUTCDate(far.getUTCDate() + 1);
    for (const startsAt of [
      at(TUESDAY, "11:00"), // someone else's
      new Date(Date.now() + 10 * 60_000).toISOString(),
      at(far.toISOString().slice(0, 10), "10:00"),
      at(TUESDAY, "10:07"),
      at(TUESDAY, "21:00"),
    ]) {
      const r = await change(b, { action: "reschedule", startsAt });
      expect([startsAt, r.status, r.body.error?.code]).toEqual([startsAt, 409, "SLOT_TAKEN"]);
    }
    const ghost = (
      await call(h, "POST", "/staff", {
        token: s.token,
        body: { name: "Chitra", isBookable: false },
      })
    ).body.id;
    for (const staffId of [ghost, other.staff[0]])
      expect(
        (await change(b, { action: "reschedule", startsAt: at(TUESDAY, "12:00"), staffId })).status,
      ).toBe(404);
    // nothing moved
    expect(
      (
        await q("SELECT starts_at FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [
          s.tenantId,
          b.ref,
        ])
      )[0].starts_at.toISOString(),
    ).toBe(new Date(at(TUESDAY, "10:00")).toISOString());
  });

  it("the salon's windows: too close to the time is 409 TOO_LATE; read-only salons can cancel but not move", async () => {
    const s = await salonIn(h);
    const b = await book(s);
    await q(
      "UPDATE booking_settings SET cancel_window_h = 1000, reschedule_window_h = 1000 WHERE tenant_id = $1",
      [s.tenantId],
    );
    expect((await view(b)).body).toMatchObject({ canCancel: false, canReschedule: false });
    for (const body of [
      { action: "cancel" },
      { action: "reschedule", startsAt: at(TUESDAY, "12:00") },
    ]) {
      const r = await change(b, body);
      expect([r.status, r.body.error.code]).toEqual([409, "TOO_LATE"]);
      expect(r.body.error.message).toMatch(/call the salon/);
    }
    await q(
      "UPDATE booking_settings SET cancel_window_h = 4, reschedule_window_h = 4 WHERE tenant_id = $1",
      [s.tenantId],
    );
    await q("UPDATE tenants SET status = 'read_only' WHERE id = $1", [s.tenantId]);
    expect((await view(b)).body).toMatchObject({ canCancel: true, canReschedule: false });
    expect((await change(b, { action: "reschedule", startsAt: at(TUESDAY, "12:00") })).status).toBe(
      409,
    );
    expect((await change(b, { action: "cancel" })).status).toBe(200);
  });

  it("validation: 400 with fields", async () => {
    const s = await salonIn(h);
    const b = await book(s);
    for (const [body, fields] of [
      [{ action: "delete" }, ["action"]],
      [{ action: "reschedule" }, ["startsAt"]],
      [{ action: "reschedule", startsAt: "tomorrow", staffId: "x" }, ["staffId", "startsAt"]],
      [{ action: "cancel", reason: "x".repeat(501) }, ["reason"]],
    ] as const) {
      const r = await change(b, body);
      expect([
        JSON.stringify(body).slice(0, 40),
        r.status,
        Object.keys(r.body.error.fields ?? {}).sort(),
      ]).toEqual([JSON.stringify(body).slice(0, 40), 400, [...fields]]);
    }
  });

  it("two clients moving to the same free time at once: one 200, one 409; a cancel and a move at once end consistently", async () => {
    const s = await salonIn(h);
    const a1 = await book(s);
    const a2 = await book(s, { startsAt: at(TUESDAY, "11:00") });
    const both = await Promise.all([
      change(a1, { action: "reschedule", startsAt: at(TUESDAY, "14:00") }),
      change(a2, { action: "reschedule", startsAt: at(TUESDAY, "14:00") }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const at14 = await q(
      "SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1 AND starts_at = $2 AND status <> 'cancelled'",
      [s.tenantId, at(TUESDAY, "14:00")],
    );
    expect(at14[0].n).toBe(1);

    const b = await book(s, { startsAt: at(TUESDAY, "16:00") });
    const race = await Promise.all([
      change(b, { action: "cancel" }),
      change(b, { action: "reschedule", startsAt: at(TUESDAY, "17:00") }),
    ]);
    expect(race[0].status).toBe(200);
    expect([200, 409]).toContain(race[1].status);
    expect((await view(b)).body.status).toBe("cancelled");
  });
});

describe("the confirmation email", () => {
  it("Pronto's 'Booking confirmed': service, date, time, stylist, address, the manage link and Add to Google Calendar", async () => {
    const s = await salonIn(h);
    const email = `ann-${Date.now()}@example.test`;
    const b = await book(s, { email });
    const m = (await waitForMail(h, email, "booking_confirmation")) as unknown as {
      link: string;
      subject: string;
      text: string;
    };
    expect(m.subject).toBe("Booking confirmed — Cut at 10:00");
    expect(new URL(m.link).pathname).toBe(`/manage/${b.ref}`);
    expect(new URL(m.link).searchParams.get("token")).toBe(b.token);
    const weekday = new Date(at(TUESDAY, "10:00")).toLocaleDateString("en-US", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone: "Asia/Kolkata",
    });
    for (const part of [
      "Booking confirmed!",
      "Hi Ann, your appointment is confirmed.",
      weekday,
      "Asha",
      b.ref,
      "Manage booking",
    ])
      expect(m.text).toContain(part);
    expect(m.text).toContain(
      "Add to Google Calendar: https://calendar.google.com/calendar/render?action=TEMPLATE",
    );
  });

  it("'Booking received' when the salon confirms by hand; a returning client who gives no email gets it at the one on file", async () => {
    const s = await salonIn(h);
    await q("UPDATE booking_settings SET auto_confirm = false WHERE tenant_id = $1", [s.tenantId]);
    const email = `bea-${Date.now()}@example.test`;
    const phone = localPhone();
    const first = await book(s, { email, firstName: "Bea", phone });
    const m = await waitForMail(h, email, "booking_confirmation");
    expect(m.subject).toBe("Booking request — Cut at 10:00");
    const again = await book(s, { phone, startsAt: at(TUESDAY, "11:00") });
    const m2 = await waitForMail(h, email, "booking_confirmation", m.link);
    expect(new URL(m2.link).pathname).toBe(`/manage/${again.ref}`);
    expect(again.ref).not.toBe(first.ref);
  });
});

describe("GET /public/:slug/ics/:ref", () => {
  it("the booking as an .ics file from the manage link; cancelled ones come marked; wrong salon, token or ref is 404", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const slug = await slugOf(s);
    const b = await book(s);
    const url = (sl: string, ref: string, token: string) =>
      `/public/${sl}/ics/${ref}?token=${encodeURIComponent(token)}`;
    const f = await call(h, "GET", url(slug, `${b.ref}.ics`, b.token), {
      origin: null,
      ip: freshIp(),
    });
    expect(f.status).toBe(200);
    expect(f.headers["content-type"]).toMatch(/^text\/calendar/);
    expect(f.headers["content-disposition"]).toBe(`attachment; filename="${b.ref}.ics"`);
    expect(f.body).toContain("BEGIN:VCALENDAR");
    expect(f.body).toContain("SUMMARY:Cut at ");
    expect(f.body).toContain(`Booking ${b.ref}`);
    expect(f.body).not.toContain("STATUS:CANCELLED");
    for (const [sl, ref, token] of [
      [await slugOf(other), b.ref, b.token], // the other salon's page
      ["no-such-salon-here", b.ref, b.token],
      [slug, b.ref, `${b.token.slice(0, -1)}${b.token.endsWith("A") ? "B" : "A"}`],
      [slug, "Z99999", b.token],
    ])
      expect([
        sl,
        (await call(h, "GET", url(sl!, ref!, token!), { origin: null, ip: freshIp() })).status,
      ]).toEqual([sl, 404]);
    expect((await call(h, "GET", `/public/${slug}/ics/${b.ref}`, { origin: null })).status).toBe(
      400,
    );
    await change(b, { action: "cancel" });
    expect(
      (await call(h, "GET", url(slug, b.ref, b.token), { origin: null, ip: freshIp() })).body,
    ).toContain("STATUS:CANCELLED");
  });
});
