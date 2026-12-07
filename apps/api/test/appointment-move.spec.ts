// PATCH /appointments/:id/move: the calendar's drag and drop (move, reassign, resize).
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
const WEDNESDAY = nextWeekday(3, 3);
const salon = () => salonIn(h);
const slots = slotsIn(() => h);
const book = bookIn(() => h);
const move = (s: Salon, id: string, body: unknown, token = s.token) =>
  call(h, "PATCH", `/appointments/${id}/move`, { token, body });

interface Item {
  staffId: string;
  serviceName: string;
  startsAt: string;
  endsAt: string;
  durationMin: number;
  price: string;
}
interface Appt {
  id: string;
  status: string;
  startsAt: string;
  endsAt: string;
  items: Item[];
}

async function booked(
  s: Salon,
  time = "10:00",
  staff = 0,
  serviceIds = [s.svc.cut!],
  date = TUESDAY,
) {
  const r = await book(s, { serviceIds, staffId: s.staff[staff], startsAt: at(date, time) });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as Appt;
}
const times = (a: Appt) => a.items.map((i) => [i.startsAt, i.endsAt, i.staffId]);

describe("move an appointment", () => {
  it("drags to a new time: the old time is free again, the new one taken, and it is audited", async () => {
    const s = await salon();
    const a = await booked(s, "10:00");
    const r = await move(s, a.id, { startsAt: at(TUESDAY, "12:30") });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ startsAt: at(TUESDAY, "12:30"), endsAt: at(TUESDAY, "13:00") });
    expect(r.body.items[0]).toMatchObject({ durationMin: 30, price: "500", staffId: s.staff[0] });

    const free = await slots(s, `serviceIds=${s.svc.cut}&staffId=${s.staff[0]}&date=${TUESDAY}`);
    const offered = free.body.slots.map((x: { time: string }) => x.time);
    expect(offered).toContain("10:00");
    expect(offered).not.toContain("12:30");

    const audit = await q(
      "SELECT action, diff FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [a.id],
    );
    expect(audit.map((x) => x.action)).toEqual(["appointment.create", "appointment.move"]);
    expect(audit[1].diff).toEqual({
      startsAt: { from: at(TUESDAY, "10:00"), to: at(TUESDAY, "12:30") },
      endsAt: { from: at(TUESDAY, "10:30"), to: at(TUESDAY, "13:00") },
    });
  });

  it("moves to another day, past midnight in UTC", async () => {
    const s = await salon();
    const a = await booked(s, "10:00");
    // 05:00 India is 23:30 the evening before in UTC; 10:00 Wednesday is the next calendar day
    const r = await move(s, a.id, { startsAt: at(WEDNESDAY, "10:00") });
    expect(r.status).toBe(200);
    const cal = await call(
      h,
      "GET",
      `/calendar?from=${encodeURIComponent(at(WEDNESDAY, "00:00"))}&to=${encodeURIComponent(at(WEDNESDAY, "23:59"))}`,
      { token: s.token },
    );
    expect(cal.body.appointments.map((x: Appt) => x.id)).toEqual([a.id]);
  });

  it("keeps a multi-service appointment's order and gaps, even when a service lands on its neighbour's old time", async () => {
    const s = await salon();
    const a = await booked(s, "10:00", 0, [s.svc.cut!, s.svc.colour!]);
    expect(times(a)).toEqual([
      [at(TUESDAY, "10:00"), at(TUESDAY, "10:30"), s.staff[0]],
      [at(TUESDAY, "10:30"), at(TUESDAY, "11:30"), s.staff[0]],
    ]);
    const r = await move(s, a.id, { startsAt: at(TUESDAY, "10:30") });
    expect(r.status).toBe(200);
    expect(times(r.body)).toEqual([
      [at(TUESDAY, "10:30"), at(TUESDAY, "11:00"), s.staff[0]],
      [at(TUESDAY, "11:00"), at(TUESDAY, "12:00"), s.staff[0]],
    ]);
    // and back earlier, over its own old times the other way
    expect((await move(s, a.id, { startsAt: at(TUESDAY, "10:00") })).status).toBe(200);
  });

  it("dropping it where it was changes nothing", async () => {
    const s = await salon();
    const a = await booked(s);
    const r = await move(s, a.id, { startsAt: a.startsAt, staffId: s.staff[0] });
    expect([r.status, r.body.startsAt]).toEqual([200, a.startsAt]);
    expect(await q("SELECT action FROM audit_logs WHERE entity_id = $1", [a.id])).toHaveLength(1);
  });

  it("never lands on another booking, even when forced; nothing changes", async () => {
    const s = await salon();
    const a = await booked(s, "10:00");
    await booked(s, "12:00");
    for (const force of [false, true]) {
      const r = await move(s, a.id, { startsAt: at(TUESDAY, "11:45"), force });
      expect([r.status, r.body.error.code]).toEqual([409, "SLOT_TAKEN"]);
    }
    // the colour's 15-minute clean-up counts too
    const c = await booked(s, "14:00", 1, [s.svc.colour!]);
    expect(
      (await move(s, a.id, { startsAt: at(TUESDAY, "15:00"), staffId: s.staff[1] })).status,
    ).toBe(409);
    expect(
      (await move(s, a.id, { startsAt: at(TUESDAY, "15:15"), staffId: s.staff[1] })).status,
    ).toBe(200);
    const rows = await q(
      "SELECT count(*)::int AS n FROM appointment_items WHERE appointment_id = ANY($1)",
      [[a.id, c.id]],
    );
    expect(rows[0].n).toBe(2);
  });

  it("two people dragging onto the same time at once: one wins, the other is told it's taken", async () => {
    const s = await salon();
    const a = await booked(s, "10:00", 0);
    const b = await booked(s, "11:00", 1);
    const [x, y] = await Promise.all([
      move(s, a.id, { startsAt: at(TUESDAY, "15:00") }),
      move(s, b.id, { startsAt: at(TUESDAY, "15:00"), staffId: s.staff[0] }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
  });
});

describe("reassign to another stylist", () => {
  it("hands the appointment over and keeps the price the client was quoted", async () => {
    const s = await salon();
    const a = await booked(s, "10:00", 0, [s.svc.colour!]); // Asha's colour: 2000; Bela charges 2500
    const r = await move(s, a.id, { startsAt: a.startsAt, staffId: s.staff[1] });
    expect(r.status).toBe(200);
    expect(r.body.items[0]).toMatchObject({
      staffId: s.staff[1],
      staffName: "Bela",
      price: "2000",
    });
    const audit = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'appointment.move'",
      [a.id],
    );
    expect(audit[0].diff.staffId).toEqual({ from: s.staff[0], to: s.staff[1] });
  });

  it("refuses a stylist who doesn't do the service, or who has left", async () => {
    const s = await salon();
    const a = await booked(s);
    const carla = (await call(h, "POST", "/staff", { token: s.token, body: { name: "Carla" } }))
      .body.id;
    const r = await move(s, a.id, { startsAt: a.startsAt, staffId: carla });
    expect([r.status, r.body.error.code, r.body.error.message]).toEqual([
      409,
      "STAFF_CANNOT_DO",
      "Carla doesn't do Cut",
    ]);
    await call(h, "PATCH", `/staff/${s.staff[1]}`, { token: s.token, body: { isActive: false } });
    expect(
      (await move(s, a.id, { startsAt: a.startsAt, staffId: s.staff[1] })).body.error.code,
    ).toBe("STAFF_CANNOT_DO");
    const nobody = "00000000-0000-4000-8000-000000000000";
    expect((await move(s, a.id, { startsAt: a.startsAt, staffId: nobody })).status).toBe(404);
  });

  it("with two stylists in one appointment, only the dragged stylist's part moves to the new one", async () => {
    const s = await salon();
    const a = await booked(s, "10:00", 0, [s.svc.cut!, s.svc.colour!]);
    // make it shared: Bela does the colour
    const split = await move(s, a.id, {
      startsAt: a.startsAt,
      staffId: s.staff[1],
      fromStaffId: s.staff[0],
    });
    expect(split.body.items.map((i: Item) => i.staffId)).toEqual([s.staff[1], s.staff[1]]);
    await q(
      "UPDATE appointment_items SET staff_id = $1 WHERE appointment_id = $2 AND starts_at = $3",
      [s.staff[0], a.id, at(TUESDAY, "10:00")],
    );
    const r = await move(s, a.id, { startsAt: a.startsAt, staffId: s.staff[0] });
    expect([r.status, r.body.error.fields]).toEqual([
      400,
      { fromStaffId: ["Pick the stylist whose services move"] },
    ]);
    const nobody = "00000000-0000-4000-8000-000000000000";
    expect(
      (await move(s, a.id, { startsAt: a.startsAt, staffId: s.staff[0], fromStaffId: nobody }))
        .status,
    ).toBe(400);
  });
});

describe("resize", () => {
  it("stretches or shortens the last service", async () => {
    const s = await salon();
    const a = await booked(s, "10:00", 0, [s.svc.cut!, s.svc.colour!]);
    const r = await move(s, a.id, { startsAt: a.startsAt, endsAt: at(TUESDAY, "12:00") });
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: Item) => i.durationMin)).toEqual([30, 90]);
    expect(r.body.endsAt).toBe(at(TUESDAY, "12:00"));
    const shorter = await move(s, a.id, { startsAt: a.startsAt, endsAt: at(TUESDAY, "11:00") });
    expect(shorter.body.items.map((i: Item) => i.durationMin)).toEqual([30, 30]);
  });

  it("explains impossible lengths", async () => {
    const s = await salon();
    const a = await booked(s, "10:00", 0, [s.svc.cut!, s.svc.colour!]);
    const short = await move(s, a.id, { startsAt: a.startsAt, endsAt: at(TUESDAY, "10:32") });
    expect([short.status, Object.keys(short.body.error.fields)]).toEqual([400, ["endsAt"]]);
    const before = await move(s, a.id, { startsAt: a.startsAt, endsAt: at(TUESDAY, "09:00") });
    expect([before.status, before.body.error.fields.endsAt]).toEqual([
      400,
      ["The end must be after the start"],
    ]);
    const long = await move(s, a.id, { startsAt: a.startsAt, endsAt: at(WEDNESDAY, "11:00") });
    expect(long.status).toBe(400);
  });

  it("an appointment in progress can run over but not move; finished ones stay put", async () => {
    const s = await salon();
    const a = await booked(s);
    await call(h, "POST", `/appointments/${a.id}/start`, { token: s.token });
    const moved = await move(s, a.id, { startsAt: at(TUESDAY, "11:00") });
    expect([moved.status, moved.body.error.code]).toEqual([409, "INVALID_STATUS"]);
    expect(
      (await move(s, a.id, { startsAt: a.startsAt, endsAt: at(TUESDAY, "10:45") })).status,
    ).toBe(200);
    await call(h, "POST", `/appointments/${a.id}/complete`, { token: s.token });
    const done = await move(s, a.id, { startsAt: a.startsAt, endsAt: at(TUESDAY, "11:00") });
    expect([done.status, done.body.error.code]).toEqual([409, "INVALID_STATUS"]);

    const c = await booked(s, "12:00");
    await call(h, "POST", `/appointments/${c.id}/cancel`, { token: s.token, body: {} });
    expect((await move(s, c.id, { startsAt: at(TUESDAY, "13:00") })).status).toBe(409);
  });
});

describe("outside working time", () => {
  it("past closing, on time off or on a closed day it asks first; force books it anyway", async () => {
    const s = await salon();
    const a = await booked(s);
    const late = await move(s, a.id, { startsAt: at(TUESDAY, "19:45") });
    expect([late.status, late.body.error.code, late.body.error.details]).toEqual([
      409,
      "OUTSIDE_HOURS",
      { staffId: s.staff[0], reason: "hours", canForce: true },
    ]);
    expect(late.body.error.message).toBe("Asha doesn't work then.");

    await call(h, "POST", `/staff/${s.staff[0]}/time-off`, {
      token: s.token,
      body: { startsAt: at(TUESDAY, "14:00"), endsAt: at(TUESDAY, "15:00"), reason: "Dentist" },
    });
    const off = await move(s, a.id, { startsAt: at(TUESDAY, "13:45") });
    expect([off.body.error.details.reason, off.body.error.message]).toEqual([
      "time_off",
      "Asha is off then.",
    ]);

    const sunday = nextWeekday(0);
    const closed = await move(s, a.id, { startsAt: at(sunday, "11:00") });
    expect([closed.body.error.details.reason, closed.body.error.message]).toEqual([
      "closed",
      "The salon is closed then.",
    ]);

    const forced = await move(s, a.id, { startsAt: at(TUESDAY, "19:45"), force: true });
    expect([forced.status, forced.body.endsAt]).toEqual([200, at(TUESDAY, "20:15")]);
    const audit = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'appointment.move'",
      [a.id],
    );
    expect(audit[0].diff.forced).toBe(true);
  });
});

describe("access", () => {
  it("validates the body and needs sign-in", async () => {
    const s = await salon();
    const a = await booked(s);
    const bad = await move(s, a.id, { startsAt: "tomorrow", staffId: "x" });
    expect([bad.status, Object.keys(bad.body.error.fields).sort()]).toEqual([
      400,
      ["staffId", "startsAt"],
    ]);
    expect((await move(s, "not-a-uuid", { startsAt: a.startsAt })).status).toBe(400);
    expect(
      (await call(h, "PATCH", `/appointments/${a.id}/move`, { body: { startsAt: a.startsAt } }))
        .status,
    ).toBe(401);
  });

  it("a stylist may move their own appointment, but not hand it to someone else or touch a colleague's", async () => {
    const s = await salon();
    const stylist = await joinAs(h, s.token, "staff");
    const member = (
      (await call(h, "GET", "/members", { token: s.token })).body.data as {
        id: string;
        email: string;
      }[]
    ).find((m) => m.email === stylist.email)!.id;
    await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { memberId: member } });
    const mine = await booked(s, "10:00", 0);
    const theirs = await booked(s, "10:00", 1);
    expect((await move(s, mine.id, { startsAt: at(TUESDAY, "11:00") }, stylist.token)).status).toBe(
      200,
    );
    const give = await move(
      s,
      mine.id,
      { startsAt: at(TUESDAY, "11:00"), staffId: s.staff[1] },
      stylist.token,
    );
    expect([give.status, give.body.error.code]).toEqual([403, "FORBIDDEN"]);
    expect(
      (await move(s, theirs.id, { startsAt: at(TUESDAY, "12:00") }, stylist.token)).status,
    ).toBe(404);

    const reception = await joinAs(h, s.token, "receptionist");
    expect(
      (await move(s, theirs.id, { startsAt: at(TUESDAY, "12:00") }, reception.token)).status,
    ).toBe(200);
  });

  it("another salon gets 404, and soft-deleted appointments are gone", async () => {
    const s = await salon();
    const other = await salon();
    const a = await booked(s);
    await expectIsolated(h, other.token, [
      {
        method: "POST",
        url: `/appointments/${a.id}/move`,
        body: { startsAt: at(TUESDAY, "12:00") },
      },
    ]);
    await q("UPDATE appointments SET deleted_at = now() WHERE id = $1", [a.id]);
    expect((await move(s, a.id, { startsAt: at(TUESDAY, "12:00") })).status).toBe(404);
  });
});
