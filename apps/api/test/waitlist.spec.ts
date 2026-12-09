// The waitlist with auto-offer: CRUD /waitlist, the `waitlist.offer` job, and answering an offer (PLAN.md §C, §7, §9).
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness } from "./support";
import { at, bookIn, nextWeekday, type Salon, salonIn } from "./booking-fixtures";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const WEDNESDAY = nextWeekday(3, 3);
const salon = () => salonIn(h);
const book = bookIn(() => h);

type Entry = {
  id: string;
  status: string;
  offer: {
    startsAt: string;
    endsAt: string;
    staffId: string;
    staffName: string;
    expiresAt: string;
  } | null;
  appointment: { id: string } | null;
};

async function client(s: Salon, firstName: string) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const join = (s: Salon, body: Record<string, unknown>, token = s.token) =>
  call(h, "POST", "/waitlist", {
    token,
    body: { serviceId: s.svc.cut, dateFrom: TUESDAY, dateTo: TUESDAY, ...body },
  });
const get = async (s: Salon, id: string) =>
  (await call(h, "GET", `/waitlist/${id}`, { token: s.token })).body as Entry;

/** The offer job runs in the background: wait until the entry looks as expected (5 s at most). */
async function until(s: Salon, id: string, ok: (e: Entry) => boolean): Promise<Entry> {
  const end = Date.now() + 5000;
  let e = await get(s, id);
  while (!ok(e) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    e = await get(s, id);
  }
  return e;
}
/** Give the job a moment, then the entry as it stands (for "nothing happens" checks). */
async function settled(s: Salon, id: string) {
  await new Promise((r) => setTimeout(r, 800));
  return get(s, id);
}

/** Asha's Tuesday morning fully booked: cuts at 10:00, 10:30, 11:00 and 11:30. */
async function fullMorning(s: Salon) {
  const ids: string[] = [];
  for (const t of ["10:00", "10:30", "11:00", "11:30"]) {
    const r = await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, t),
    });
    if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
    ids.push(r.body.id);
  }
  return ids;
}
const cancel = (s: Salon, id: string) =>
  call(h, "POST", `/appointments/${id}/cancel`, { token: s.token, body: {} });

describe("waitlist: offers", () => {
  it("offers the first free time that fits straight away, held for 2 hours, audited", async () => {
    const s = await salon();
    const ann = await client(s, "Ann");
    const r = await join(s, {
      clientId: ann,
      staffId: s.staff[0],
      timePref: "afternoon",
      notes: "Short please",
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      clientName: "Ann",
      serviceName: "Cut",
      staffName: "Asha",
      dateFrom: TUESDAY,
      dateTo: TUESDAY,
      timePref: "afternoon",
      notes: "Short please",
    });
    const e = await until(s, r.body.id, (x) => x.status === "offered");
    expect(e.offer).toMatchObject({
      startsAt: at(TUESDAY, "12:00"),
      endsAt: at(TUESDAY, "12:30"),
      staffId: s.staff[0],
      staffName: "Asha",
    });
    const held = Date.parse(e.offer!.expiresAt) - Date.now();
    expect(held).toBeGreaterThan(110 * 60_000);
    expect(held).toBeLessThanOrEqual(120 * 60_000);
    const audit = await q(
      "SELECT action, user_id, diff FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [r.body.id],
    );
    expect(audit.map((x) => x.action)).toEqual(["waitlist.create", "waitlist.offer"]);
    expect(audit[1].user_id).toBeNull();
    expect(audit[1].diff).toMatchObject({
      startsAt: at(TUESDAY, "12:00"),
      staffId: s.staff[0],
    });
  });

  it("waits while nothing fits, then offers time that frees up to the oldest entry first", async () => {
    const s = await salon();
    const booked = await fullMorning(s);
    const ann = (
      await join(s, { clientId: await client(s, "Ann"), staffId: s.staff[0], timePref: "morning" })
    ).body;
    const ben = (
      await join(s, { clientId: await client(s, "Ben"), staffId: s.staff[0], timePref: "morning" })
    ).body;
    expect((await settled(s, ann.id)).status).toBe("waiting");

    expect((await cancel(s, booked[1]!)).status).toBe(200); // 10:30 is free again
    const a = await until(s, ann.id, (x) => x.status === "offered");
    expect(a.offer?.startsAt).toBe(at(TUESDAY, "10:30"));
    // held for Ann, so Ben isn't offered the same time
    expect((await settled(s, ben.id)).status).toBe("waiting");

    // a booking moved away frees 11:30 for Ben
    const moved = await call(h, "PATCH", `/appointments/${booked[3]!}/move`, {
      token: s.token,
      body: { startsAt: at(TUESDAY, "15:00") },
    });
    expect(moved.status).toBe(200);
    const b = await until(s, ben.id, (x) => x.status === "offered");
    expect(b.offer?.startsAt).toBe(at(TUESDAY, "11:30"));
  });

  it("anyone free when no stylist is asked for; a whole day off and a day off for the stylist", async () => {
    const s = await salon();
    await fullMorning(s);
    const e = (await join(s, { clientId: await client(s, "Ann"), timePref: "morning" })).body;
    const o = await until(s, e.id, (x) => x.status === "offered");
    expect(o.offer).toMatchObject({ startsAt: at(TUESDAY, "10:00"), staffName: "Bela" });
    // a range starting later than today is looked at from its first day
    const later = (
      await join(s, { clientId: await client(s, "Cy"), dateFrom: WEDNESDAY, dateTo: WEDNESDAY })
    ).body;
    const l = await until(s, later.id, (x) => x.status === "offered");
    expect(l.offer?.startsAt.slice(0, 10)).toBe(
      new Date(`${WEDNESDAY}T10:00:00+05:30`).toISOString().slice(0, 10),
    );
  });

  it("nothing is offered while the waitlist is switched off in the booking settings", async () => {
    const s = await salon();
    const settings = (await call(h, "GET", "/booking-settings", { token: s.token })).body;
    const off = await call(h, "PUT", "/booking-settings", {
      token: s.token,
      body: { ...settings, waitlistEnabled: false },
    });
    expect(off.status).toBe(200);
    const e = (await join(s, { clientId: await client(s, "Ann") })).body;
    expect((await settled(s, e.id)).status).toBe("waiting");
  });
});

describe("waitlist: answering an offer", () => {
  it("yes books the time for the client with that stylist; asking twice books once", async () => {
    const s = await salon();
    const ann = await client(s, "Ann");
    const e = (await join(s, { clientId: ann, staffId: s.staff[1] })).body;
    const o = await until(s, e.id, (x) => x.status === "offered");
    const r = await call(h, "POST", `/waitlist/${e.id}/book`, { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body.entry).toMatchObject({
      status: "booked",
      offer: null,
      appointment: { id: r.body.appointment.id },
    });
    expect(r.body.appointment).toMatchObject({
      client: { id: ann },
      startsAt: o.offer!.startsAt,
      status: "confirmed",
    });
    expect(r.body.appointment.items[0]).toMatchObject({
      staffId: s.staff[1],
      serviceId: s.svc.cut,
    });
    const again = await call(h, "POST", `/waitlist/${e.id}/book`, { token: s.token });
    expect([again.status, again.body.entry.appointment.id, again.body.appointment]).toEqual([
      200,
      r.body.appointment.id,
      null,
    ]);
    const n = await q("SELECT count(*)::int AS n FROM appointments WHERE client_id = $1", [ann]);
    expect(n[0].n).toBe(1);
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [e.id],
    );
    expect(audit.map((x) => x.action)).toEqual([
      "waitlist.create",
      "waitlist.offer",
      "waitlist.book",
    ]);
    // booked entries leave the open list
    const list = await call(h, "GET", "/waitlist", { token: s.token });
    expect(list.body.map((x: Entry) => x.id)).not.toContain(e.id);
    const done = await call(h, "GET", "/waitlist?status=booked", { token: s.token });
    expect(done.body.map((x: Entry) => x.id)).toEqual([e.id]);
  });

  it("two yeses at once: one appointment", async () => {
    const s = await salon();
    const ann = await client(s, "Ann");
    const e = (await join(s, { clientId: ann, staffId: s.staff[0] })).body;
    await until(s, e.id, (x) => x.status === "offered");
    const both = await Promise.all([
      call(h, "POST", `/waitlist/${e.id}/book`, { token: s.token }),
      call(h, "POST", `/waitlist/${e.id}/book`, { token: s.token }),
    ]);
    expect(both.filter((r) => r.status === 200 && r.body.appointment)).toHaveLength(1);
    for (const r of both) expect([200, 409]).toContain(r.status);
    const n = await q("SELECT count(*)::int AS n FROM appointments WHERE client_id = $1", [ann]);
    expect(n[0].n).toBe(1);
  });

  it("no passes the time to the next client, and it isn't offered to the first again", async () => {
    const s = await salon();
    const booked = await fullMorning(s);
    const ann = (
      await join(s, { clientId: await client(s, "Ann"), staffId: s.staff[0], timePref: "morning" })
    ).body;
    const ben = (
      await join(s, { clientId: await client(s, "Ben"), staffId: s.staff[0], timePref: "morning" })
    ).body;
    expect((await cancel(s, booked[0]!)).status).toBe(200);
    await until(s, ann.id, (x) => x.status === "offered");
    const no = await call(h, "POST", `/waitlist/${ann.id}/decline`, { token: s.token });
    expect([no.status, no.body.status, no.body.offer]).toEqual([200, "waiting", null]);
    const b = await until(s, ben.id, (x) => x.status === "offered");
    expect(b.offer?.startsAt).toBe(at(TUESDAY, "10:00"));
    // Ben says no too: Ann already turned 10:00 down, so it stays free
    await call(h, "POST", `/waitlist/${ben.id}/decline`, { token: s.token });
    expect((await settled(s, ann.id)).status).toBe("waiting");
    expect((await get(s, ben.id)).status).toBe("waiting");
    // answering when there's nothing to answer
    const none = await call(h, "POST", `/waitlist/${ann.id}/decline`, { token: s.token });
    expect([none.status, none.body.error.code]).toEqual([409, "INVALID_STATUS"]);
    const nobook = await call(h, "POST", `/waitlist/${ann.id}/book`, { token: s.token });
    expect([nobook.status, nobook.body.error.code]).toEqual([409, "INVALID_STATUS"]);
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [ann.id],
    );
    expect(audit.map((x) => x.action)).toContain("waitlist.decline");
  });

  it("an offer that runs out goes to the next client; a run-out offer can't be booked", async () => {
    const s = await salon();
    const booked = await fullMorning(s);
    const ann = (
      await join(s, { clientId: await client(s, "Ann"), staffId: s.staff[0], timePref: "morning" })
    ).body;
    await cancel(s, booked[2]!);
    await until(s, ann.id, (x) => x.status === "offered");
    await q("UPDATE waitlist SET offer_expires_at = now() - interval '1 minute' WHERE id = $1", [
      ann.id,
    ]);
    const late = await call(h, "POST", `/waitlist/${ann.id}/book`, { token: s.token });
    // Refused either way. If the background offer pass (started by the cancel) ran in between, it has already moved
    // the run-out offer on, so the entry is no longer "offered" and the refusal says so instead.
    if (late.body.error?.code === "INVALID_STATUS") {
      const [row] = await q("SELECT status FROM waitlist WHERE id = $1", [ann.id]);
      expect([late.status, row.status === "offered"]).toEqual([409, false]);
    } else {
      expect([late.status, late.body.error.code]).toEqual([409, "OFFER_EXPIRED"]);
    }
    // the next pass (any change starts one) moves it on
    const ben = (
      await join(s, { clientId: await client(s, "Ben"), staffId: s.staff[0], timePref: "morning" })
    ).body;
    const b = await until(s, ben.id, (x) => x.status === "offered");
    expect(b.offer?.startsAt).toBe(at(TUESDAY, "11:00"));
    expect((await get(s, ann.id)).status).toBe("waiting");
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [ann.id],
    );
    expect(audit.map((x) => x.action)).toEqual([
      "waitlist.create",
      "waitlist.offer",
      "waitlist.offer_expired",
    ]);
  });

  it("booked by someone else meanwhile: SLOT_TAKEN and the client keeps waiting", async () => {
    const s = await salon();
    const booked = await fullMorning(s);
    const ann = await client(s, "Ann");
    const e = (await join(s, { clientId: ann, staffId: s.staff[0], timePref: "morning" })).body;
    await cancel(s, booked[1]!);
    const o = await until(s, e.id, (x) => x.status === "offered");
    // the front desk books 10:30 for a walk-in
    expect(
      (await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: o.offer!.startsAt }))
        .status,
    ).toBe(201);
    const r = await call(h, "POST", `/waitlist/${e.id}/book`, { token: s.token });
    expect([r.status, r.body.error.code]).toEqual([409, "SLOT_TAKEN"]);
    expect((await settled(s, e.id)).status).toBe("waiting");
    const n = await q("SELECT count(*)::int AS n FROM appointments WHERE client_id = $1", [ann]);
    expect(n[0].n).toBe(0);
  });

  it("entries whose last day has gone by are marked expired", async () => {
    const s = await salon();
    await fullMorning(s);
    const e = (
      await join(s, { clientId: await client(s, "Ann"), staffId: s.staff[0], timePref: "morning" })
    ).body;
    await settled(s, e.id);
    await q(
      "UPDATE waitlist SET date_from = current_date - 3, date_to = current_date - 2 WHERE id = $1",
      [e.id],
    );
    await join(s, { clientId: await client(s, "Ben") }); // starts a pass
    expect((await until(s, e.id, (x) => x.status === "expired")).status).toBe("expired");
    expect(
      (await call(h, "PATCH", `/waitlist/${e.id}`, { token: s.token, body: { timePref: "any" } }))
        .body.error.code,
    ).toBe("INVALID_STATUS");
  });
});

describe("waitlist: CRUD", () => {
  it("explains what can't go on the waitlist", async () => {
    const s = await salon();
    const ann = await client(s, "Ann");
    const bad = await call(h, "POST", "/waitlist", {
      token: s.token,
      body: {
        clientId: "nope",
        serviceId: s.svc.cut,
        dateFrom: "2026-02-30",
        dateTo: TUESDAY,
        timePref: "noon",
      },
    });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["clientId", "dateFrom", "timePref"]);
    const back = await join(s, { clientId: ann, dateFrom: WEDNESDAY, dateTo: TUESDAY });
    expect([back.status, back.body.error.fields]).toEqual([
      400,
      { dateTo: ["Must be on or after the first day"] },
    ]);
    const long = new Date(Date.parse(TUESDAY) + 31 * 86_400_000).toISOString().slice(0, 10);
    expect((await join(s, { clientId: ann, dateTo: long })).body.error.fields).toEqual({
      dateTo: ["At most 31 days"],
    });
    const past = await join(s, { clientId: ann, dateFrom: "2020-01-01", dateTo: "2020-01-02" });
    expect([past.status, past.body.error.fields]).toEqual([400, { dateTo: ["Already gone by"] }]);
    const carla = (await call(h, "POST", "/staff", { token: s.token, body: { name: "Carla" } }))
      .body.id;
    expect((await join(s, { clientId: ann, staffId: carla })).body.error.code).toBe(
      "STAFF_CANNOT_DO",
    );
    expect((await join(s, { clientId: "00000000-0000-4000-8000-000000000000" })).status).toBe(404);
    expect(
      (await join(s, { clientId: ann, serviceId: "00000000-0000-4000-8000-000000000000" })).status,
    ).toBe(404);
    expect((await join(s, { clientId: ann })).status).toBe(201);
    const twice = await join(s, { clientId: ann, dateTo: WEDNESDAY });
    expect([twice.status, twice.body.error.code]).toEqual([409, "ALREADY_WAITING"]);
  });

  it("change the wishes (an open offer is withdrawn and looked at afresh), take someone off, removed rows are gone", async () => {
    const s = await salon();
    const e = (await join(s, { clientId: await client(s, "Ann"), staffId: s.staff[0] })).body;
    await until(s, e.id, (x) => x.status === "offered");
    const r = await call(h, "PATCH", `/waitlist/${e.id}`, {
      token: s.token,
      body: { timePref: "evening", staffId: "any", notes: "After work" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ timePref: "evening", staffId: null, notes: "After work" });
    const again = await until(s, e.id, (x) => x.status === "offered");
    expect(
      Number(again.offer!.startsAt.slice(11, 13)) * 60 +
        Number(again.offer!.startsAt.slice(14, 16)) +
        330,
    ).toBeGreaterThanOrEqual(17 * 60);
    expect(
      (
        await call(h, "PATCH", `/waitlist/${e.id}`, {
          token: s.token,
          body: { dateTo: "2020-01-01" },
        })
      ).status,
    ).toBe(400);

    const del = await call(h, "DELETE", `/waitlist/${e.id}`, { token: s.token });
    expect(del.status).toBe(204);
    expect((await get(s, e.id)).status).toBe("cancelled");
    expect((await call(h, "DELETE", `/waitlist/${e.id}`, { token: s.token })).status).toBe(204); // twice is fine
    expect((await call(h, "GET", "/waitlist", { token: s.token })).body).toEqual([]);
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at",
      [e.id],
    );
    expect(audit.map((x) => x.action)).toEqual(
      expect.arrayContaining(["waitlist.update", "waitlist.cancel"]),
    );

    await q("UPDATE waitlist SET deleted_at = now() WHERE id = $1", [e.id]);
    expect((await call(h, "GET", `/waitlist/${e.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/waitlist?status=cancelled", { token: s.token })).body).toEqual(
      [],
    );
  });
});

describe("waitlist: who may", () => {
  it("front desk yes, stylists no, signed-out 401, another salon 404", async () => {
    const s = await salon();
    const ann = await client(s, "Ann");
    expect((await call(h, "GET", "/waitlist")).status).toBe(401);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/waitlist", { token: stylist.token })).status).toBe(403);
    expect((await join(s, { clientId: ann }, stylist.token)).status).toBe(403);
    const desk = await joinAs(h, s.token, "receptionist");
    const e = await join(s, { clientId: ann }, desk.token);
    expect(e.status).toBe(201);

    const other = await salon();
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/waitlist/${e.body.id}` },
      { method: "PATCH", url: `/waitlist/${e.body.id}`, body: { timePref: "any" } },
      { method: "DELETE", url: `/waitlist/${e.body.id}` },
      { method: "POST", url: `/waitlist/${e.body.id}/book` },
      { method: "POST", url: `/waitlist/${e.body.id}/decline` },
    ]);
    expect((await call(h, "GET", "/waitlist", { token: other.token })).body).toEqual([]);
    // nor can another salon's client or service be put on this list
    expect((await join(s, { clientId: await client(other, "Zed") })).status).toBe(404);
    expect((await join(s, { clientId: ann, serviceId: other.svc.cut })).status).toBe(404);
  });
});
