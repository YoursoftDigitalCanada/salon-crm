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
const salon = (over: Record<string, unknown> = {}) => salonIn(h, over);
const slots = slotsIn(() => h);
const book = bookIn(() => h);
const act = (s: Salon, id: string, action: string, body?: unknown, token = s.token) =>
  call(h, "POST", `/appointments/${id}/${action}`, { token, body });
const calendar = (s: Salon, query: string, token = s.token) =>
  call(h, "GET", `/calendar?${query}`, { token });
const dayRange = (date: string) =>
  `from=${encodeURIComponent(at(date, "00:00"))}&to=${encodeURIComponent(at(date, "23:59"))}`;

async function booked(s: Salon, time = "10:00", staff = 0, date = TUESDAY) {
  const r = await book(s, {
    serviceIds: [s.svc.cut],
    staffId: s.staff[staff],
    startsAt: at(date, time),
  });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; status: string };
}

describe("status flow", () => {
  it("walks the whole way: check-in → start → complete, each step audited", async () => {
    const s = await salon();
    const a = await booked(s);
    expect(a.status).toBe("confirmed");
    for (const [action, status] of [
      ["check-in", "checked_in"],
      ["start", "in_progress"],
      ["complete", "completed"],
    ] as const) {
      const r = await act(s, a.id, action);
      expect([action, r.status, r.body.status, r.body.items[0].status]).toEqual([
        action,
        200,
        status,
        status,
      ]);
    }
    const audit = await q(
      "SELECT action, diff FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [a.id],
    );
    expect(audit.map((x) => x.action)).toEqual([
      "appointment.create",
      "appointment.check-in",
      "appointment.start",
      "appointment.complete",
    ]);
    expect(audit[3].diff).toEqual({ status: { from: "in_progress", to: "completed" } });
  });

  it("may skip steps forward but never go back; final states stay final", async () => {
    const s = await salon();
    const a = await booked(s);
    expect((await act(s, a.id, "complete")).body.status).toBe("completed");
    for (const action of ["confirm", "check-in", "start", "cancel", "no-show"]) {
      const r = await act(s, a.id, action);
      expect([action, r.status, r.body.error.code]).toEqual([action, 409, "INVALID_STATUS"]);
    }
    const b = await booked(s, "11:00");
    expect((await act(s, b.id, "start")).body.status).toBe("in_progress");
    expect((await act(s, b.id, "check-in")).status).toBe(409);
    expect((await act(s, b.id, "cancel")).status).toBe(409);
  });

  it("pressing the same button twice is harmless", async () => {
    const s = await salon();
    const a = await booked(s);
    expect((await act(s, a.id, "check-in")).status).toBe(200);
    const again = await act(s, a.id, "check-in");
    expect([again.status, again.body.status]).toEqual([200, "checked_in"]);
    expect(
      (
        await q(
          "SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = $1 AND action = 'appointment.check-in'",
          [a.id],
        )
      )[0].n,
    ).toBe(1);
  });

  it("cancelling records who and why, and frees the time for someone else", async () => {
    const s = await salon();
    const a = await booked(s);
    const r = await act(s, a.id, "cancel", { reason: "Client is unwell" });
    expect([r.status, r.body.status]).toEqual([200, "cancelled"]);
    const row = (
      await q("SELECT cancel_reason, cancelled_by FROM appointments WHERE id = $1", [a.id])
    )[0];
    expect(row.cancel_reason).toBe("Client is unwell");
    expect(row.cancelled_by).toEqual(expect.any(String));
    // the slot comes straight back (the cache was cleared) and can be booked again
    const free = (await slots(s, `serviceIds=${s.svc.cut}&staffId=${s.staff[0]}&date=${TUESDAY}`))
      .body.slots;
    expect(free[0].time).toBe("10:00");
    expect((await booked(s)).status).toBe("confirmed");
  });

  it("a no-show can only be recorded once the time has passed", async () => {
    const s = await salon();
    const a = await booked(s);
    const early = await act(s, a.id, "no-show");
    expect([early.status, early.body.error.code]).toEqual([409, "INVALID_STATUS"]);
    // move it into the past directly (the API never books the past)
    await q(
      "UPDATE appointments SET starts_at = starts_at - interval '30 days', ends_at = ends_at - interval '30 days' WHERE id = $1",
      [a.id],
    );
    expect((await act(s, a.id, "no-show")).body.status).toBe("no_show");
  });

  it("two people pressing different buttons at once: one wins, the other sees the result", async () => {
    const s = await salon();
    const a = await booked(s);
    const [x, y] = await Promise.all([act(s, a.id, "complete"), act(s, a.id, "cancel")]);
    const statuses = [x.status, y.status].sort();
    expect(statuses).toEqual([200, 409]);
    const final = (await call(h, "GET", `/appointments/${a.id}`, { token: s.token })).body.status;
    expect(["completed", "cancelled"]).toContain(final);
  });

  it("rejects unknown actions, bad ids and long reasons; needs sign-in and access", async () => {
    const s = await salon();
    const a = await booked(s);
    expect((await act(s, a.id, "teleport")).status).toBe(404);
    expect((await act(s, "not-a-uuid", "cancel")).status).toBe(400);
    const long = await act(s, a.id, "cancel", { reason: "x".repeat(501) });
    expect([long.status, Object.keys(long.body.error.fields)]).toEqual([400, ["reason"]]);
    expect((await call(h, "POST", `/appointments/${a.id}/cancel`, {})).status).toBe(401);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await act(s, a.id, "cancel", undefined, stylist.token)).status).toBe(403);
  });

  it("a removed appointment can't change status", async () => {
    const s = await salon();
    const a = await booked(s);
    await q("UPDATE appointments SET deleted_at = now() WHERE id = $1", [a.id]);
    expect((await act(s, a.id, "check-in")).status).toBe(404);
  });
});

describe("calendar", () => {
  it("lists the range's appointments in order, with items, client and time off", async () => {
    const s = await salon();
    const late = await booked(s, "15:00", 1);
    const early = await booked(s, "10:00", 0);
    await booked(s, "10:00", 0, WEDNESDAY);
    const off = await call(h, "POST", `/staff/${s.staff[1]}/time-off`, {
      token: s.token,
      body: { startsAt: at(TUESDAY, "17:00"), endsAt: at(TUESDAY, "19:00"), reason: "Dentist" },
    });
    expect(off.status).toBe(201);
    const r = await calendar(s, dayRange(TUESDAY));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ timezone: "Asia/Kolkata", truncated: false });
    expect(r.body.appointments.map((x: { id: string }) => x.id)).toEqual([early.id, late.id]);
    expect(r.body.appointments[0].items[0]).toMatchObject({
      staffName: "Asha",
      serviceName: "Cut",
    });
    expect(r.body.timeOff).toEqual([
      {
        id: off.body.id,
        staffId: s.staff[1],
        startsAt: at(TUESDAY, "17:00"),
        endsAt: at(TUESDAY, "19:00"),
        reason: "Dentist",
      },
    ]);
  });

  it("filters by stylist, and hides cancelled ones unless asked", async () => {
    const s = await salon();
    const a = await booked(s, "10:00", 0);
    const b = await booked(s, "11:00", 1);
    await act(s, a.id, "cancel");
    const ids = async (extra: string) =>
      (await calendar(s, `${dayRange(TUESDAY)}${extra}`)).body.appointments.map(
        (x: { id: string }) => x.id,
      );
    expect(await ids("")).toEqual([b.id]);
    expect(await ids("&includeCancelled=true")).toEqual([a.id, b.id]);
    expect(await ids(`&staffIds=${s.staff[0]}&includeCancelled=true`)).toEqual([a.id]);
    expect(await ids(`&staffIds=${s.staff[0]}`)).toEqual([]);
  });

  it("includes an appointment that crosses the edge of the range", async () => {
    const s = await salon();
    const a = await booked(s, "19:30");
    const r = await calendar(
      s,
      `from=${encodeURIComponent(at(TUESDAY, "19:45"))}&to=${encodeURIComponent(at(TUESDAY, "21:00"))}`,
    );
    expect(r.body.appointments.map((x: { id: string }) => x.id)).toEqual([a.id]);
    const after = await calendar(
      s,
      `from=${encodeURIComponent(at(TUESDAY, "20:00"))}&to=${encodeURIComponent(at(TUESDAY, "21:00"))}`,
    );
    expect(after.body.appointments).toEqual([]);
  });

  it("validates the range", async () => {
    const s = await salon();
    const backwards = await calendar(
      s,
      `from=${encodeURIComponent(at(TUESDAY, "12:00"))}&to=${encodeURIComponent(at(TUESDAY, "11:00"))}`,
    );
    expect([backwards.status, Object.keys(backwards.body.error.fields)]).toEqual([400, ["to"]]);
    const tooLong = await calendar(s, `from=2027-01-01T00:00:00Z&to=2027-03-01T00:00:00Z`);
    expect(tooLong.body.error.fields.to[0]).toMatch(/42 days/);
    expect((await calendar(s, "from=yesterday&to=today")).status).toBe(400);
    expect((await call(h, "GET", `/calendar?${dayRange(TUESDAY)}`, {})).status).toBe(401);
  });

  it("a stylist sees only their own column, and not why colleagues are off", async () => {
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
    await booked(s, "10:00", 1);
    await call(h, "POST", `/staff/${s.staff[0]}/time-off`, {
      token: s.token,
      body: { startsAt: at(TUESDAY, "17:00"), endsAt: at(TUESDAY, "18:00"), reason: "Private" },
    });
    // asking for a colleague's column still gives only their own
    const r = await calendar(s, `${dayRange(TUESDAY)}&staffIds=${s.staff[1]}`, stylist.token);
    expect(r.body.appointments.map((x: { id: string }) => x.id)).toEqual([mine.id]);
    expect(r.body.timeOff.map((t: { reason: string | null }) => t.reason)).toEqual([null]);
    // and they can move their own appointment along
    expect((await act(s, mine.id, "check-in", undefined, stylist.token)).status).toBe(200);
  });

  it("another salon gets 404 for this salon's ids", async () => {
    const s = await salon();
    const other = await salon();
    const a = await booked(s);
    await expectIsolated(h, other.token, [
      ...["confirm", "check-in", "start", "complete", "cancel", "no-show"].map((action) => ({
        method: "POST" as const,
        url: `/appointments/${a.id}/${action}`,
      })),
      {
        method: "GET",
        url: `/calendar?${dayRange(TUESDAY)}&branchId=${(await q("SELECT branch_id FROM appointments WHERE id = $1", [a.id]))[0].branch_id}`,
      },
    ]);
    // and its own calendar doesn't show them
    expect((await calendar(other, dayRange(TUESDAY))).body.appointments).toEqual([]);
  });
});
