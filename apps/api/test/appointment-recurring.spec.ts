// Repeating appointments: POST /appointments with `repeat`, and cancelling "this and the following".
import { expectIsolated } from "./isolation";
import { call, type Harness, openHarness } from "./support";
import { at, bookIn, nextWeekday, type Salon, salonIn } from "./booking-fixtures";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const salon = () => salonIn(h);
const book = bookIn(() => h);
const plusDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

interface Series {
  id: string;
  rule: string;
  booked: { id: string; startsAt: string }[];
  skipped: { date: string; reason: string }[];
}
async function series(s: Salon, body: Record<string, unknown>, key?: string) {
  const r = await book(
    s,
    { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00"), ...body },
    { key },
  );
  return r as {
    status: number;
    body: {
      id: string;
      recurrenceId: string | null;
      series: Series;
      error?: { code: string; fields: Record<string, string[]> };
    };
  };
}

describe("book a series", () => {
  it("books every week at the same time with the same stylist, linked to one rule", async () => {
    const s = await salon();
    const r = await series(s, { repeat: { every: 1, unit: "week", count: 4 } });
    expect(r.status).toBe(201);
    expect(r.body.series.rule).toBe("FREQ=WEEKLY;INTERVAL=1;COUNT=4");
    expect(r.body.series.booked.map((b) => b.startsAt)).toEqual(
      [0, 7, 14, 21].map((n) => at(plusDays(TUESDAY, n), "10:00")),
    );
    expect(r.body.series.skipped).toEqual([]);
    expect(r.body.recurrenceId).toBe(r.body.series.id);
    const rows = await q(
      `SELECT a.recurrence_id, a.ref_code, i.staff_id FROM appointments a JOIN appointment_items i ON i.appointment_id = a.id
        WHERE a.recurrence_id = $1 ORDER BY a.starts_at`,
      [r.body.series.id],
    );
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((x) => x.staff_id))).toEqual(new Set([s.staff[0]]));
    expect(new Set(rows.map((x) => x.ref_code)).size).toBe(4);
    const rec = await q("SELECT rule, until FROM recurrences WHERE id = $1", [r.body.series.id]);
    expect(rec[0].until.toISOString()).toBe(at(plusDays(TUESDAY, 21), "10:00"));
    const audit = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'appointment.create'",
      [r.body.id],
    );
    expect(audit[0].diff.series.booked).toHaveLength(4);
  });

  it("skips the times that aren't free and says why; the rest are booked", async () => {
    const s = await salon();
    // week 2 is taken, week 3 the salon is closed, week 4 Asha is off
    await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(plusDays(TUESDAY, 7), "10:00"),
    });
    const closed = await call(h, "POST", "/closures", {
      token: s.token,
      body: { startsOn: plusDays(TUESDAY, 14), endsOn: plusDays(TUESDAY, 14), reason: "Diwali" },
    });
    expect(closed.status).toBe(201);
    await call(h, "POST", `/staff/${s.staff[0]}/time-off`, {
      token: s.token,
      body: {
        startsAt: at(plusDays(TUESDAY, 21), "09:00"),
        endsAt: at(plusDays(TUESDAY, 21), "12:00"),
      },
    });
    const r = await series(s, { repeat: { every: 1, unit: "week", count: 5 } });
    expect(r.status).toBe(201);
    expect(r.body.series.booked.map((b) => b.startsAt)).toEqual([
      at(TUESDAY, "10:00"),
      at(plusDays(TUESDAY, 28), "10:00"),
    ]);
    expect(r.body.series.skipped).toEqual([
      { date: plusDays(TUESDAY, 7), reason: "unavailable" },
      { date: plusDays(TUESDAY, 14), reason: "closed" },
      { date: plusDays(TUESDAY, 21), reason: "unavailable" },
    ]);
  });

  it("monthly on the 31st skips the months without one", async () => {
    const s = await salon();
    // the next 31st (not a Sunday) followed by a 30-day month
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + 3);
    let first = "";
    for (let i = 0; i < 400 && !first; i++, d.setUTCDate(d.getUTCDate() + 1)) {
      const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).getUTCDate();
      if (d.getUTCDate() === 31 && d.getUTCDay() !== 0 && next < 31)
        first = d.toISOString().slice(0, 10);
    }
    const r = await series(s, {
      startsAt: at(first, "11:00"),
      repeat: { every: 1, unit: "month", count: 2 },
    });
    expect(r.status).toBe(201);
    expect(r.body.series.booked).toHaveLength(1);
    const month = new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)), 1))
      .toISOString()
      .slice(0, 7);
    expect(r.body.series.skipped).toEqual([{ date: month, reason: "no_such_day" }]);
  });

  it("with any stylist, the whole series stays with whoever takes the first", async () => {
    const s = await salon();
    // Bela is free next week, Asha isn't: still Asha's series, so next week is skipped
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "09:00") });
    await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(plusDays(TUESDAY, 7), "10:00"),
    });
    const r = await series(s, { staffId: "any", repeat: { every: 1, unit: "week", count: 2 } });
    expect(r.status).toBe(201);
    const who = await q("SELECT staff_id FROM appointment_items WHERE appointment_id = $1", [
      r.body.id,
    ]);
    expect(who[0].staff_id).toBe(s.staff[0]); // the less busy one that day
    expect(r.body.series.skipped).toEqual([{ date: plusDays(TUESDAY, 7), reason: "unavailable" }]);
  });

  it("the first time must be free: otherwise nothing is booked", async () => {
    const s = await salon();
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00") });
    const r = await series(s, { repeat: { every: 1, unit: "week", count: 3 } });
    expect([r.status, r.body.error!.code]).toEqual([409, "SLOT_TAKEN"]);
    expect(await q("SELECT id FROM recurrences WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
  });

  it("rejects series that are too short, too long or of an unknown kind", async () => {
    const s = await salon();
    for (const [repeat, field] of [
      [{ every: 1, unit: "week", count: 1 }, "repeat.count"],
      [{ every: 4, unit: "week", count: 30 }, "repeat.count"], // 116 weeks: past two years
      [{ every: 1, unit: "month", count: 26 }, "repeat.count"],
      [{ every: 0, unit: "week", count: 3 }, "repeat.every"],
      [{ every: 1, unit: "day", count: 3 }, "repeat.unit"],
    ] as const) {
      const r = await series(s, { repeat });
      expect([r.status, Object.keys(r.body.error!.fields)]).toEqual([400, [field]]);
    }
    expect((await series(s, { repeat: { every: 4, unit: "week", count: 27 } })).status).toBe(201); // 104 weeks
  });

  it("the same Idempotency-Key books the series once", async () => {
    const s = await salon();
    const body = { repeat: { every: 2, unit: "week", count: 3 } };
    const [a, b] = [await series(s, body, "series-1"), await series(s, body, "series-1")];
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.series.id).toBe(a.body.series.id);
    expect(await q("SELECT id FROM appointments WHERE tenant_id = $1", [s.tenantId])).toHaveLength(
      3,
    );
  });
});

describe("cancel this and the following", () => {
  it("cancels the chosen one and the later ones still open; earlier and finished ones stay", async () => {
    const s = await salon();
    const r = await series(s, { repeat: { every: 1, unit: "week", count: 4 } });
    const [w1, w2, w3, w4] = r.body.series.booked.map((b) => b.id);
    await call(h, "POST", `/appointments/${w4}/complete`, { token: s.token });
    const c = await call(h, "POST", `/appointments/${w2}/cancel`, {
      token: s.token,
      body: { reason: "Moving away", scope: "following" },
    });
    expect([c.status, c.body.status, c.body.alsoCancelled]).toEqual([200, "cancelled", [w3]]);
    const rows = await q(
      "SELECT id, status, cancel_reason FROM appointments WHERE recurrence_id = $1 ORDER BY starts_at",
      [r.body.series.id],
    );
    expect(rows.map((x) => [x.id, x.status])).toEqual([
      [w1, "confirmed"],
      [w2, "cancelled"],
      [w3, "cancelled"],
      [w4, "completed"],
    ]);
    expect(rows[2].cancel_reason).toBe("Moving away");
    const audit = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'appointment.cancel'",
      [w3],
    );
    expect(audit[0].diff.withSeriesFrom).toBe(w2);
    // the freed times can be booked again
    const again = await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: r.body.series.booked[2]!.startsAt,
    });
    expect(again.status).toBe(201);
  });

  it("asking again after cancelling just one still takes the later ones; one-off appointments are fine too", async () => {
    const s = await salon();
    const r = await series(s, { repeat: { every: 1, unit: "week", count: 3 } });
    const [w1, w2, w3] = r.body.series.booked.map((b) => b.id);
    await call(h, "POST", `/appointments/${w1}/cancel`, { token: s.token, body: {} });
    const c = await call(h, "POST", `/appointments/${w1}/cancel`, {
      token: s.token,
      body: { scope: "following" },
    });
    expect([c.status, c.body.alsoCancelled]).toEqual([200, [w2, w3]]);
    const single = (
      await book(s, {
        serviceIds: [s.svc.cut],
        staffId: s.staff[1],
        startsAt: at(TUESDAY, "15:00"),
      })
    ).body;
    const one = await call(h, "POST", `/appointments/${single.id}/cancel`, {
      token: s.token,
      body: { scope: "following" },
    });
    expect([one.status, one.body.alsoCancelled]).toEqual([200, []]);
  });

  it("only cancelling takes a scope", async () => {
    const s = await salon();
    const r = await series(s, { repeat: { every: 1, unit: "week", count: 2 } });
    const c = await call(h, "POST", `/appointments/${r.body.id}/confirm`, {
      token: s.token,
      body: { scope: "following" },
    });
    expect([c.status, c.body.error.fields]).toEqual([400, { scope: ["Only with cancel"] }]);
    const bad = await call(h, "POST", `/appointments/${r.body.id}/cancel`, {
      token: s.token,
      body: { scope: "all" },
    });
    expect(bad.status).toBe(400);
  });

  it("moving one appointment keeps it in its series; another salon can't reach it", async () => {
    const s = await salon();
    const other = await salon();
    const r = await series(s, { repeat: { every: 1, unit: "week", count: 2 } });
    const m = await call(h, "PATCH", `/appointments/${r.body.id}/move`, {
      token: s.token,
      body: { startsAt: at(TUESDAY, "12:00") },
    });
    expect([m.status, m.body.recurrenceId]).toEqual([200, r.body.series.id]);
    await expectIsolated(h, other.token, [
      { method: "POST", url: `/appointments/${r.body.id}/cancel`, body: { scope: "following" } },
    ]);
  });
});
