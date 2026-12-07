import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;

/** A weekday at least two days ahead: new salons open Monday–Saturday 10:00–20:00, closed on Sunday. */
function nextWeekday(weekday: number, minDaysAhead = 2): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + minDaysAhead);
  while (d.getUTCDay() !== weekday) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const TUESDAY = nextWeekday(2);
const SUNDAY = nextWeekday(0);

interface Salon {
  token: string;
  tenantId: string;
  staff: string[];
  svc: Record<string, string>;
}

/** A salon with two stylists who both do a 30-minute cut and a 60-minute colour (15 min clean-up after it). */
async function salon(over: Record<string, unknown> = {}): Promise<Salon> {
  const o = await register(h, over);
  const token = o.token;
  const tenantId =
    (await call(h, "GET", "/me", { token })).body.tenant?.id ??
    (
      await q(
        "SELECT tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1",
        [o.email],
      )
    )[0].tenant_id;
  const svc: Record<string, string> = {};
  for (const [key, body] of Object.entries({
    cut: { name: "Cut", durationMin: 30, price: "500" },
    colour: { name: "Colour", durationMin: 60, bufferAfterMin: 15, price: "2000" },
    yoga: { name: "Group class", durationMin: 60, price: "300", capacity: 2 },
  })) {
    const r = await call(h, "POST", "/services", { token, body });
    if (r.status !== 201) throw new Error(`service: ${r.status} ${JSON.stringify(r.body)}`);
    svc[key] = r.body.id;
  }
  const staff: string[] = [];
  for (const name of ["Asha", "Bela"]) {
    const s = await call(h, "POST", "/staff", { token, body: { name } });
    staff.push(s.body.id);
    const put = await call(h, "PUT", `/staff/${s.body.id}/services`, {
      token,
      body: {
        services: [
          { serviceId: svc.cut },
          { serviceId: svc.colour, priceOverride: name === "Bela" ? "2500" : null },
          { serviceId: svc.yoga },
        ],
      },
    });
    if (put.status !== 200)
      throw new Error(`staff services: ${put.status} ${JSON.stringify(put.body)}`);
  }
  return { token, tenantId, staff, svc };
}

const slots = async (s: Salon, query: string, token = s.token) =>
  call(h, "GET", `/availability?${query}`, { token });
const at = (date: string, hhmm: string, offset = "+05:30") =>
  new Date(`${date}T${hhmm}:00${offset}`).toISOString();
const book = (
  s: Salon,
  body: Record<string, unknown>,
  opts: { token?: string; key?: string } = {},
) =>
  call(h, "POST", "/appointments", {
    token: opts.token ?? s.token,
    body,
    headers: opts.key ? { "idempotency-key": opts.key } : {},
  });

describe("availability", () => {
  it("lists the day's start times with who can take each one", async () => {
    const s = await salon();
    const r = await slots(s, `serviceIds=${s.svc.cut}&date=${TUESDAY}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ date: TUESDAY, timezone: "Asia/Kolkata", reason: null });
    // 10:00–20:00 on a 15-minute grid, a 30-minute cut: 10:00 … 19:30
    expect(r.body.slots).toHaveLength(39);
    expect(r.body.slots[0]).toEqual({
      time: "10:00",
      startsAt: at(TUESDAY, "10:00"),
      endsAt: at(TUESDAY, "10:30"),
      staffIds: s.staff,
    });
    expect(r.body.slots.at(-1).time).toBe("19:30");
  });

  it("chains several services, with the clean-up time in between", async () => {
    const s = await salon();
    const r = await slots(s, `serviceIds=${s.svc.colour},${s.svc.cut}&date=${TUESDAY}`);
    // 60 + 15 + 30 = 105 minutes must end by 20:00: the last start is 18:15
    expect(r.body.slots.at(-1)).toMatchObject({ time: "18:15", endsAt: at(TUESDAY, "20:00") });
  });

  it("says why a day has nothing: closed, or nobody does the service", async () => {
    const s = await salon();
    expect((await slots(s, `serviceIds=${s.svc.cut}&date=${SUNDAY}`)).body).toMatchObject({
      reason: "closed",
      slots: [],
    });
    const lone = (
      await call(h, "POST", "/services", {
        token: s.token,
        body: { name: "Nobody does this", durationMin: 30, price: "1" },
      })
    ).body.id;
    expect((await slots(s, `serviceIds=${lone}&date=${TUESDAY}`)).body).toMatchObject({
      reason: "no_staff",
      slots: [],
    });
  });

  it("follows a closure", async () => {
    const s = await salon();
    expect(
      (
        await call(h, "POST", "/closures", {
          token: s.token,
          body: { startsOn: TUESDAY, endsOn: TUESDAY, reason: "Diwali" },
        })
      ).status,
    ).toBe(201);
    expect((await slots(s, `serviceIds=${s.svc.cut}&date=${TUESDAY}`)).body.reason).toBe("closed");
  });

  it("converts with the branch's time zone, daylight saving included", async () => {
    const s = await salon({ timezone: "America/New_York", country: "US" });
    const winter = nextWeekday(2, 2);
    const r = await slots(s, `serviceIds=${s.svc.cut}&date=${winter}`);
    expect(r.body.timezone).toBe("America/New_York");
    const first = r.body.slots[0];
    // 10:00 in New York is 15:00 UTC in winter (EST) and 14:00 UTC in summer (EDT)
    const offset = new Date(first.startsAt).getUTCHours() - 10;
    expect([4, 5]).toContain(offset);
    expect(first.time).toBe("10:00");
  });

  it("validates the query", async () => {
    const s = await salon();
    const r = await slots(s, `serviceIds=nope&date=2026-02-30`);
    expect(r.status).toBe(400);
    // field keys follow the input path, as everywhere else: the first id of the list is serviceIds.0
    expect(Object.keys(r.body.error.fields).sort()).toEqual(["date", "serviceIds.0"]);
    expect((await slots(s, `date=${TUESDAY}`)).status).toBe(400);
    expect(
      (await slots(s, `serviceIds=00000000-0000-4000-8000-000000000000&date=${TUESDAY}`)).status,
    ).toBe(404);
  });

  it("needs a signed-in member with appointment access", async () => {
    const s = await salon();
    expect(
      (await call(h, "GET", `/availability?serviceIds=${s.svc.cut}&date=${TUESDAY}`)).status,
    ).toBe(401);
    // a stylist login with no staff profile linked has no diary of their own
    const stylist = await joinAs(h, s.token, "staff");
    expect((await slots(s, `serviceIds=${s.svc.cut}&date=${TUESDAY}`, stylist.token)).status).toBe(
      403,
    );
  });
});

describe("booking", () => {
  it("books a slot: 201 with a reference, the items and prices, an audit entry; the slot is gone", async () => {
    const s = await salon();
    const client = (
      await call(h, "POST", "/clients", {
        token: s.token,
        body: { firstName: "रीना", lastName: "शर्मा", phone: "+919811100001" },
      })
    ).body;
    const r = await book(s, {
      serviceIds: [s.svc.colour],
      staffId: s.staff[1],
      startsAt: at(TUESDAY, "11:00"),
      clientId: client.id,
      notes: "Prefers warm tones",
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      refCode: expect.stringMatching(/^A\d{5}$/),
      status: "confirmed",
      source: "staff",
      startsAt: at(TUESDAY, "11:00"),
      endsAt: at(TUESDAY, "12:00"),
      notes: "Prefers warm tones",
      client: { id: client.id, name: "रीना शर्मा" },
      total: "2500.00",
    });
    expect(r.body.items).toEqual([
      expect.objectContaining({
        serviceName: "Colour",
        staffId: s.staff[1],
        staffName: "Bela",
        price: "2500",
        durationMin: 60,
      }),
    ]);
    expect((await call(h, "GET", `/appointments/${r.body.id}`, { token: s.token })).body.id).toBe(
      r.body.id,
    );

    const audit = await q(
      "SELECT action, entity_id FROM audit_logs WHERE tenant_id = $1 AND action = 'appointment.create'",
      [s.tenantId],
    );
    expect(audit).toEqual([{ action: "appointment.create", entity_id: r.body.id }]);

    // Bela is busy 11:00–12:15 (clean-up included); Asha is still free
    const after = (await slots(s, `serviceIds=${s.svc.cut}&date=${TUESDAY}`)).body.slots as {
      time: string;
      staffIds: string[];
    }[];
    for (const t of ["11:00", "11:30", "12:00"])
      expect(after.find((x) => x.time === t)!.staffIds).toEqual([s.staff[0]]);
    expect(after.find((x) => x.time === "12:15")!.staffIds).toEqual(s.staff);
  });

  it("books several services in a row as one appointment", async () => {
    const s = await salon();
    const r = await book(s, {
      serviceIds: [s.svc.colour, s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "10:00"),
    });
    expect(r.status).toBe(201);
    expect(
      r.body.items.map((i: { serviceName: string; startsAt: string; endsAt: string }) => [
        i.serviceName,
        i.startsAt,
        i.endsAt,
      ]),
    ).toEqual([
      ["Colour", at(TUESDAY, "10:00"), at(TUESDAY, "11:00")],
      ["Cut", at(TUESDAY, "11:15"), at(TUESDAY, "11:45")],
    ]);
    expect(r.body).toMatchObject({ endsAt: at(TUESDAY, "11:45"), total: "2500.00" });
  });

  it("'any stylist' goes to whoever is least busy that day", async () => {
    const s = await salon();
    expect(
      (
        await book(s, {
          serviceIds: [s.svc.cut],
          staffId: s.staff[0],
          startsAt: at(TUESDAY, "10:00"),
        })
      ).status,
    ).toBe(201);
    const r = await book(s, {
      serviceIds: [s.svc.cut],
      staffId: "any",
      startsAt: at(TUESDAY, "15:00"),
    });
    expect(r.body.items[0].staffId).toBe(s.staff[1]);
    const r2 = await book(s, { serviceIds: [s.svc.cut], startsAt: at(TUESDAY, "15:00") });
    expect(r2.body.items[0].staffId).toBe(s.staff[0]);
    expect(
      (await book(s, { serviceIds: [s.svc.cut], startsAt: at(TUESDAY, "15:00") })).body.error.code,
    ).toBe("SLOT_TAKEN");
  });

  it("refuses a taken time, a time off the grid, and a closed day with 409 SLOT_TAKEN", async () => {
    const s = await salon();
    expect(
      (
        await book(s, {
          serviceIds: [s.svc.cut],
          staffId: s.staff[0],
          startsAt: at(TUESDAY, "10:00"),
        })
      ).status,
    ).toBe(201);
    for (const startsAt of [
      at(TUESDAY, "10:15"),
      at(TUESDAY, "10:07"),
      at(TUESDAY, "19:45"),
      at(SUNDAY, "12:00"),
      at(TUESDAY, "09:00"),
    ]) {
      const r = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt });
      expect([startsAt, r.status, r.body.error?.code]).toEqual([startsAt, 409, "SLOT_TAKEN"]);
    }
  });

  it("two bookings for the same slot at the same moment: exactly one 201 and one 409", async () => {
    const s = await salon();
    for (const staffId of [s.staff[0], "any"]) {
      const startsAt = at(TUESDAY, staffId === "any" ? "16:00" : "13:00");
      // with "any" there are two stylists, so three requests: two win, one loses
      const n = staffId === "any" ? 3 : 2;
      const rs = await Promise.all(
        Array.from({ length: n }, () => book(s, { serviceIds: [s.svc.cut], staffId, startsAt })),
      );
      expect(rs.map((r) => r.status).sort()).toEqual(
        staffId === "any" ? [201, 201, 409] : [201, 409],
      );
      expect(rs.find((r) => r.status === 409)!.body.error.code).toBe("SLOT_TAKEN");
    }
    const rows = await q("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1", [
      s.tenantId,
    ]);
    expect(rows[0].n).toBe(3);
  });

  it("the database still refuses an overlap that skips the API", async () => {
    const s = await salon();
    const a = (
      await book(s, {
        serviceIds: [s.svc.cut],
        staffId: s.staff[0],
        startsAt: at(TUESDAY, "10:00"),
      })
    ).body;
    await expect(
      q(
        `INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min)
         VALUES ($1, $2, $3, $4, $5, $6, 30)`,
        [s.tenantId, a.id, s.svc.cut, s.staff[0], at(TUESDAY, "10:15"), at(TUESDAY, "10:45")],
      ),
    ).rejects.toMatchObject({ code: "23P01" });
  });

  it("group classes take bookings up to their capacity", async () => {
    const s = await salon();
    const body = { serviceIds: [s.svc.yoga], staffId: s.staff[0], startsAt: at(TUESDAY, "17:00") };
    expect((await book(s, body)).status).toBe(201);
    expect((await book(s, body)).status).toBe(201);
    expect((await book(s, body)).body.error.code).toBe("SLOT_TAKEN");
    // and a one-to-one booking can't go over the class
    expect(
      (
        await book(s, {
          serviceIds: [s.svc.cut],
          staffId: s.staff[0],
          startsAt: at(TUESDAY, "17:30"),
        })
      ).status,
    ).toBe(409);
  });

  it("the same Idempotency-Key gives the same booking once; reused for another body it is refused", async () => {
    const s = await salon();
    const body = { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "12:00") };
    const one = await book(s, body, { key: "tap-1" });
    const two = await book(s, body, { key: "tap-1" });
    expect(one.status).toBe(201);
    expect(two.body.id).toBe(one.body.id);
    expect(
      (await q("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1", [s.tenantId]))[0]
        .n,
    ).toBe(1);
    const other = await book(s, { ...body, startsAt: at(TUESDAY, "12:30") }, { key: "tap-1" });
    expect([other.status, other.body.error.code]).toEqual([409, "IDEMPOTENCY_KEY_REUSED"]);
    // a failed request doesn't burn its key
    const failed = await book(s, { ...body, startsAt: at(SUNDAY, "12:00") }, { key: "tap-2" });
    expect(failed.status).toBe(409);
    expect(
      (await book(s, { ...body, startsAt: at(SUNDAY, "12:00") }, { key: "tap-2" })).status,
    ).toBe(409);
  });

  it("validates the body", async () => {
    const s = await salon();
    const r = await book(s, {
      serviceIds: [],
      startsAt: "tomorrow",
      staffId: "nobody",
      notes: "x".repeat(2001),
    });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields).sort()).toEqual([
      "notes",
      "serviceIds",
      "staffId",
      "startsAt",
    ]);
    expect(
      (
        await book(s, {
          serviceIds: [s.svc.cut],
          startsAt: at(TUESDAY, "10:00"),
          clientId: "00000000-0000-4000-8000-000000000000",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(h, "POST", "/appointments", {
          body: { serviceIds: [s.svc.cut], startsAt: at(TUESDAY, "10:00") },
        })
      ).status,
    ).toBe(401);
  });

  it("a stylist books only into their own diary", async () => {
    const s = await salon();
    const stylist = await joinAs(h, s.token, "staff");
    const member = (
      (await call(h, "GET", "/members", { token: s.token })).body.data as {
        id: string;
        email: string;
      }[]
    ).find((m) => m.email === stylist.email)!.id;
    expect(
      (
        await call(h, "PATCH", `/staff/${s.staff[0]}`, {
          token: s.token,
          body: { memberId: member },
        })
      ).status,
    ).toBe(200);
    const mine = await book(
      s,
      { serviceIds: [s.svc.cut], startsAt: at(TUESDAY, "10:00") },
      { token: stylist.token },
    );
    expect(mine.status).toBe(201);
    expect(mine.body.items[0].staffId).toBe(s.staff[0]);
    expect(
      (
        await book(
          s,
          { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "11:00") },
          { token: stylist.token },
        )
      ).status,
    ).toBe(403);
    const theirs = (
      await book(s, {
        serviceIds: [s.svc.cut],
        staffId: s.staff[1],
        startsAt: at(TUESDAY, "11:00"),
      })
    ).body;
    expect(
      (await call(h, "GET", `/appointments/${theirs.id}`, { token: stylist.token })).status,
    ).toBe(404);
    expect(
      (await call(h, "GET", `/appointments/${mine.body.id}`, { token: stylist.token })).status,
    ).toBe(200);
    // availability for a stylist is their own
    const r = await slots(s, `serviceIds=${s.svc.cut}&date=${TUESDAY}`, stylist.token);
    expect(new Set(r.body.slots.flatMap((x: { staffIds: string[] }) => x.staffIds))).toEqual(
      new Set([s.staff[0]]),
    );
  });

  it("a removed appointment is invisible and frees its time", async () => {
    const s = await salon();
    const a = (
      await book(s, {
        serviceIds: [s.svc.cut],
        staffId: s.staff[0],
        startsAt: at(TUESDAY, "10:00"),
      })
    ).body;
    await q("UPDATE appointments SET deleted_at = now() WHERE id = $1", [a.id]);
    await q("UPDATE appointment_items SET deleted_at = now() WHERE appointment_id = $1", [a.id]);
    expect((await call(h, "GET", `/appointments/${a.id}`, { token: s.token })).status).toBe(404);
    expect(
      (
        await book(s, {
          serviceIds: [s.svc.cut],
          staffId: s.staff[0],
          startsAt: at(TUESDAY, "10:00"),
        })
      ).status,
    ).toBe(201);
  });

  it("another salon gets 404 for every id of this one", async () => {
    const s = await salon();
    const other = await salon();
    const a = (
      await book(s, {
        serviceIds: [s.svc.cut],
        staffId: s.staff[0],
        startsAt: at(TUESDAY, "10:00"),
      })
    ).body;
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/appointments/${a.id}` },
      { method: "GET", url: `/availability?serviceIds=${s.svc.cut}&date=${TUESDAY}` },
      {
        method: "GET",
        url: `/availability?serviceIds=${other.svc.cut}&staffId=${s.staff[0]}&date=${TUESDAY}`,
      },
      {
        method: "POST",
        url: "/appointments",
        body: { serviceIds: [s.svc.cut], startsAt: at(TUESDAY, "11:00") },
      },
      {
        method: "POST",
        url: "/appointments",
        body: { serviceIds: [other.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "11:00") },
      },
      {
        method: "POST",
        url: "/appointments",
        body: {
          serviceIds: [other.svc.cut],
          clientId:
            a.client?.id ??
            (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Isha" } }))
              .body.id,
          startsAt: at(TUESDAY, "11:00"),
        },
      },
    ]);
  });
});
