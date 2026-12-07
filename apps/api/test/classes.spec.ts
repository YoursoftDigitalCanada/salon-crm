// Group classes: CRUD /classes and the clients in each (PLAN.md §5 class_sessions / class_attendees, §7).
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness } from "./support";
import { at, bookIn, nextWeekday, type Salon, salonIn, slotsIn } from "./booking-fixtures";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const salon = () => salonIn(h); // "Group class": 60 min, 2 places, 300
const book = bookIn(() => h);
const slots = slotsIn(() => h);

const newClass = (s: Salon, body: Record<string, unknown> = {}, token = s.token) =>
  call(h, "POST", "/classes", {
    token,
    body: { serviceId: s.svc.yoga, staffId: s.staff[0], startsAt: at(TUESDAY, "11:00"), ...body },
  });
const join = (s: Salon, id: string, clientId: string, token = s.token) =>
  call(h, "POST", `/classes/${id}/attendees`, { token, body: { clientId } });
async function client(s: Salon, firstName: string) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const range = `from=${encodeURIComponent(at(TUESDAY, "00:00"))}&to=${encodeURIComponent(at(TUESDAY, "23:59"))}`;

describe("classes", () => {
  it("schedules a class: the service's places and length, audited, on the calendar and in the list", async () => {
    const s = await salon();
    const r = await newClass(s);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      serviceName: "Group class",
      staffName: "Asha",
      startsAt: at(TUESDAY, "11:00"),
      endsAt: at(TUESDAY, "12:00"),
      capacity: 2,
      booked: 0,
      spotsLeft: 2,
      attendees: [],
    });
    const audit = await q("SELECT action, diff FROM audit_logs WHERE entity_id = $1", [r.body.id]);
    expect(audit).toEqual([
      {
        action: "class.create",
        diff: {
          serviceId: s.svc.yoga,
          staffId: s.staff[0],
          startsAt: at(TUESDAY, "11:00"),
          capacity: 2,
        },
      },
    ]);
    const cal = await call(h, "GET", `/calendar?${range}`, { token: s.token });
    expect(cal.body.classes.map((c: { id: string }) => c.id)).toEqual([r.body.id]);
    const list = await call(h, "GET", `/classes?${range}`, { token: s.token });
    expect(list.body.map((c: { spotsLeft: number }) => c.spotsLeft)).toEqual([2]);
  });

  it("takes the stylist's time: no booking, class or drag on top of it, and not over a booking", async () => {
    const s = await salon();
    const c = (await newClass(s)).body;
    const free = await slots(s, `serviceIds=${s.svc.cut}&staffId=${s.staff[0]}&date=${TUESDAY}`);
    const times = free.body.slots.map((x: { time: string }) => x.time);
    expect(times).not.toContain("11:00");
    expect(times).not.toContain("11:30");
    expect(times).toContain("12:00");
    const clash = await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "11:30"),
    });
    expect([clash.status, clash.body.error.code]).toEqual([409, "SLOT_TAKEN"]);
    expect((await newClass(s, { startsAt: at(TUESDAY, "11:30") })).status).toBe(409);
    // the group service itself can't be booked one by one beside the class
    const group = await book(s, {
      serviceIds: [s.svc.yoga],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "11:00"),
    });
    expect(group.status).toBe(409);

    const a = (
      await book(s, {
        serviceIds: [s.svc.cut],
        staffId: s.staff[0],
        startsAt: at(TUESDAY, "15:00"),
      })
    ).body;
    const drag = await call(h, "PATCH", `/appointments/${a.id}/move`, {
      token: s.token,
      body: { startsAt: at(TUESDAY, "11:15"), force: true },
    });
    expect([drag.status, drag.body.error.code]).toEqual([409, "SLOT_TAKEN"]);
    expect((await newClass(s, { startsAt: at(TUESDAY, "14:30") })).status).toBe(409); // over the 15:00 cut
    // Bela is free then
    expect(
      (await newClass(s, { staffId: s.staff[1], startsAt: at(TUESDAY, "11:00") })).status,
    ).toBe(201);
    expect(c.id).toBeTruthy();
  });

  it("explains what can't be a class", async () => {
    const s = await salon();
    const cut = await newClass(s, { serviceId: s.svc.cut });
    expect([cut.status, cut.body.error.fields]).toEqual([
      400,
      { serviceId: ["Pick a group service"] },
    ]);
    const big = await newClass(s, { capacity: 3 });
    expect([big.status, big.body.error.fields]).toEqual([400, { capacity: ["At most 2"] }]);
    const carla = (await call(h, "POST", "/staff", { token: s.token, body: { name: "Carla" } }))
      .body.id;
    expect((await newClass(s, { staffId: carla })).body.error.code).toBe("STAFF_CANNOT_DO");
    const bad = await call(h, "POST", "/classes", { token: s.token, body: { capacity: 1 } });
    expect([bad.status, Object.keys(bad.body.error.fields).sort()]).toEqual([
      400,
      ["capacity", "serviceId", "staffId", "startsAt"],
    ]);
    const late = await newClass(s, { startsAt: at(TUESDAY, "19:30") });
    expect([late.status, late.body.error.code, late.body.error.details.reason]).toEqual([
      409,
      "OUTSIDE_HOURS",
      "hours",
    ]);
    expect((await newClass(s, { startsAt: at(TUESDAY, "19:30"), force: true })).status).toBe(201);
    expect((await call(h, "POST", "/classes", { body: {} })).status).toBe(401);
  });
});

describe("places in a class", () => {
  it("clients join until it's full; each gets an appointment of their own at the class's price", async () => {
    const s = await salon();
    const c = (await newClass(s)).body;
    const [ann, ben, cat] = [
      await client(s, "Ann"),
      await client(s, "Ben"),
      await client(s, "Cat"),
    ];
    const one = await join(s, c.id, ann);
    expect([one.status, one.body.booked, one.body.spotsLeft]).toEqual([201, 1, 1]);
    const again = await join(s, c.id, ann);
    expect([again.status, again.body.error.code]).toEqual([409, "ALREADY_IN_CLASS"]);
    expect((await join(s, c.id, ben)).body.spotsLeft).toBe(0);
    const full = await join(s, c.id, cat);
    expect([full.status, full.body.error.code]).toEqual([409, "CLASS_FULL"]);

    const appts = await q(
      `SELECT a.client_id, a.status, i.price::text, i.blocks_staff, a.starts_at FROM appointments a
         JOIN appointment_items i ON i.appointment_id = a.id WHERE a.tenant_id = $1 ORDER BY a.ref_code`,
      [s.tenantId],
    );
    expect(appts.map((x) => [x.client_id, x.status, x.price, x.blocks_staff])).toEqual([
      [ann, "confirmed", "300.00", false],
      [ben, "confirmed", "300.00", false],
    ]);
    expect(appts[0].starts_at.toISOString()).toBe(at(TUESDAY, "11:00"));
    const got = await call(h, "GET", `/classes/${c.id}`, { token: s.token });
    expect(got.body.attendees.map((x: { name: string }) => x.name)).toEqual(["Ann", "Ben"]);
  });

  it("two clients taking the last place at once: one gets it", async () => {
    const s = await salon();
    const c = (await newClass(s)).body;
    await join(s, c.id, await client(s, "Ann"));
    const [x, y] = await Promise.all([
      join(s, c.id, await client(s, "Ben")),
      join(s, c.id, await client(s, "Cat")),
    ]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
  });

  it("leaving, or cancelling the appointment, frees the place; the client can come back", async () => {
    const s = await salon();
    const c = (await newClass(s)).body;
    const ann = await client(s, "Ann");
    const ben = await client(s, "Ben");
    const placed = (await join(s, c.id, ann)).body.attendees[0];
    await join(s, c.id, ben);
    const left = await call(h, "DELETE", `/classes/${c.id}/attendees/${placed.id}`, {
      token: s.token,
    });
    expect([left.status, left.body.spotsLeft, left.body.attendees[0].status]).toEqual([
      200,
      1,
      "cancelled",
    ]);
    expect(
      (await q("SELECT status FROM appointments WHERE id = $1", [placed.appointmentId]))[0].status,
    ).toBe("cancelled");
    // pressing it twice is harmless
    expect(
      (await call(h, "DELETE", `/classes/${c.id}/attendees/${placed.id}`, { token: s.token }))
        .status,
    ).toBe(200);

    const back = await join(s, c.id, ann);
    expect([back.status, back.body.spotsLeft]).toEqual([201, 0]);
    const benPlace = back.body.attendees.find((x: { clientId: string }) => x.clientId === ben);
    await call(h, "POST", `/appointments/${benPlace.appointmentId}/cancel`, {
      token: s.token,
      body: {},
    });
    const after = await call(h, "GET", `/classes/${c.id}`, { token: s.token });
    expect(after.body.spotsLeft).toBe(1);
    // a place can't be dragged away from its class
    const annPlace = after.body.attendees.find(
      (x: { clientId: string; status: string }) => x.clientId === ann && x.status === "confirmed",
    );
    const drag = await call(h, "PATCH", `/appointments/${annPlace.appointmentId}/move`, {
      token: s.token,
      body: { startsAt: at(TUESDAY, "15:00") },
    });
    expect([drag.status, drag.body.error.code]).toEqual([409, "IN_CLASS"]);
    // a finished place stays
    await call(h, "POST", `/appointments/${annPlace.appointmentId}/complete`, { token: s.token });
    const done = await call(h, "DELETE", `/classes/${c.id}/attendees/${annPlace.id}`, {
      token: s.token,
    });
    expect([done.status, done.body.error.code]).toEqual([409, "INVALID_STATUS"]);
  });

  it("changes the number of places, never below who's in it nor above the service's", async () => {
    const s = await salon();
    await call(h, "PATCH", `/services/${s.svc.yoga}`, { token: s.token, body: { capacity: 6 } });
    const c = (await newClass(s, { capacity: 3 })).body;
    for (const n of ["Ann", "Ben", "Cat"]) await join(s, c.id, await client(s, n));
    const down = await call(h, "PATCH", `/classes/${c.id}`, {
      token: s.token,
      body: { capacity: 2 },
    });
    expect([down.status, down.body.error.code, down.body.error.details]).toEqual([
      409,
      "CAPACITY_BELOW_BOOKED",
      { booked: 3 },
    ]);
    expect(
      (await call(h, "PATCH", `/classes/${c.id}`, { token: s.token, body: { capacity: 7 } }))
        .status,
    ).toBe(400);
    const up = await call(h, "PATCH", `/classes/${c.id}`, {
      token: s.token,
      body: { capacity: 6 },
    });
    expect([up.status, up.body.spotsLeft]).toEqual([200, 3]);
    const audit = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'class.update'",
      [c.id],
    );
    expect(audit[0].diff).toEqual({ capacity: { from: 3, to: 6 } });
  });

  it("cancelling the class cancels its clients' appointments and frees the stylist", async () => {
    const s = await salon();
    const c = (await newClass(s)).body;
    const placed = (await join(s, c.id, await client(s, "Ann"))).body.attendees[0];
    expect((await call(h, "DELETE", `/classes/${c.id}`, { token: s.token })).status).toBe(204);
    const appt = await q("SELECT status, cancel_reason FROM appointments WHERE id = $1", [
      placed.appointmentId,
    ]);
    expect(appt[0]).toEqual({ status: "cancelled", cancel_reason: "Class cancelled" });
    expect((await call(h, "GET", `/classes/${c.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", `/calendar?${range}`, { token: s.token })).body.classes).toEqual(
      [],
    );
    const cut = await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "11:00"),
    });
    expect(cut.status).toBe(201);
    expect((await call(h, "DELETE", `/classes/${c.id}`, { token: s.token })).status).toBe(404);
  });
});

describe("who may", () => {
  it("a stylist sees their own classes only and can't run them; another salon gets 404", async () => {
    const s = await salon();
    const stylist = await joinAs(h, s.token, "staff");
    const member = (
      (await call(h, "GET", "/members", { token: s.token })).body.data as {
        id: string;
        email: string;
      }[]
    ).find((m) => m.email === stylist.email)!.id;
    await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { memberId: member } });
    const mine = (await newClass(s)).body;
    const theirs = (await newClass(s, { staffId: s.staff[1] })).body;
    const list = await call(h, "GET", `/classes?${range}`, { token: stylist.token });
    expect(list.body.map((c: { id: string }) => c.id)).toEqual([mine.id]);
    expect((await call(h, "GET", `/classes/${mine.id}`, { token: stylist.token })).status).toBe(
      200,
    );
    expect((await call(h, "GET", `/classes/${theirs.id}`, { token: stylist.token })).status).toBe(
      404,
    );
    expect((await newClass(s, { startsAt: at(TUESDAY, "15:00") }, stylist.token)).status).toBe(403);
    expect((await join(s, mine.id, await client(s, "Ann"), stylist.token)).status).toBe(403);

    const other = await salon();
    const ann = await client(s, "Ben");
    const placed = (await join(s, mine.id, ann)).body.attendees[0];
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/classes/${mine.id}` },
      { method: "PATCH", url: `/classes/${mine.id}`, body: { capacity: 2 } },
      { method: "DELETE", url: `/classes/${mine.id}` },
      {
        method: "POST",
        url: `/classes/${mine.id}/attendees`,
        body: { clientId: await client(other, "Zed") },
      },
      { method: "DELETE", url: `/classes/${mine.id}/attendees/${placed.id}` },
    ]);
    // nor can this salon put another salon's client in
    expect((await join(s, mine.id, await client(other, "Yan"))).status).toBe(404);
  });
});
