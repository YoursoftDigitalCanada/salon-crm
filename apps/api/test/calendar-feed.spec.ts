// Calendar links (PLAN.md §C): a stylist's ICS feed, one appointment as .ics, and the "Add to Google Calendar" link.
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
const salon = () => salonIn(h);
const book = bookIn(() => h);
const stamp = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** The path of a feed link, as the test client calls it (without the /api/v1 prefix). */
const pathOf = (url: string) => new URL(url).pathname.replace(/^\/api\/v1/, "");
const feedOf = async (s: Salon, staffId: string, token = s.token) => {
  const r = await call(h, "POST", `/staff/${staffId}/ics`, { token });
  if (r.status !== 201) throw new Error(`feed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.url as string;
};
async function client(s: Salon, firstName: string) {
  return (await call(h, "POST", "/clients", { token: s.token, body: { firstName, lastName: "Rao", phone: "+919812345678" } })).body.id as string;
}

describe("a stylist's ICS feed", () => {
  it("carries their appointments and classes, cancelled ones marked; nothing private; nobody else's", async () => {
    const s = await salon();
    const ann = await client(s, "Ann");
    const a = (
      await book(s, { clientId: ann, serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00"), notes: "Short please", internalNotes: "Pays late" })
    ).body;
    const b = (await book(s, { serviceIds: [s.svc.colour], staffId: s.staff[0], startsAt: at(TUESDAY, "12:00") })).body;
    await call(h, "POST", `/appointments/${b.id}/cancel`, { token: s.token, body: { reason: "Ill" } });
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "10:00") }); // Bela's
    await call(h, "POST", "/classes", { token: s.token, body: { serviceId: s.svc.yoga, staffId: s.staff[0], startsAt: at(TUESDAY, "15:00") } });
    const gone = (await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "17:00") })).body;
    await q("UPDATE appointments SET deleted_at = now() WHERE id = $1", [gone.id]);

    const url = await feedOf(s, s.staff[0]!);
    expect(url).toMatch(/^https?:\/\/[^/]+\/api\/v1\/ics\/[A-Za-z0-9_-]{43}\.ics$/);
    const r = await call(h, "GET", pathOf(url), { origin: null });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("text/calendar; charset=utf-8");
    const ics = r.body as string;
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics).toContain("X-WR-CALNAME:Asha · ");
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(3); // cut, cancelled colour, class
    expect(ics).toContain(`DTSTART:${stamp(at(TUESDAY, "10:00"))}`);
    expect(ics).toContain("SUMMARY:Cut · Ann Rao");
    expect(ics).toContain(`DESCRIPTION:Booking ${a.refCode}\\nShort please`);
    expect(ics).toMatch(/SUMMARY:Colour\r\n(?:.*\r\n)*?STATUS:CANCELLED/);
    expect(ics).toContain("SUMMARY:Group class (class\\, 0/2)");
    expect(ics).not.toContain("Pays late");
    expect(ics).not.toContain("9812345678");
    expect(ics).not.toContain(`DTSTART:${stamp(at(TUESDAY, "17:00"))}`);
  });

  it("a new link replaces the old one; turning it off ends it; audited", async () => {
    const s = await salon();
    const first = await feedOf(s, s.staff[0]!);
    const second = await feedOf(s, s.staff[0]!);
    expect(second).not.toBe(first);
    expect((await call(h, "GET", pathOf(first), { origin: null })).status).toBe(404);
    expect((await call(h, "GET", pathOf(second), { origin: null })).status).toBe(200);
    expect((await call(h, "GET", `/staff/${s.staff[0]}/ics`, { token: s.token })).body).toEqual({ enabled: true });
    expect((await call(h, "DELETE", `/staff/${s.staff[0]}/ics`, { token: s.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/staff/${s.staff[0]}/ics`, { token: s.token })).status).toBe(204); // twice is fine
    expect((await call(h, "GET", pathOf(second), { origin: null })).status).toBe(404);
    expect((await call(h, "GET", `/staff/${s.staff[0]}/ics`, { token: s.token })).body).toEqual({ enabled: false });
    const audit = await q("SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'staff.ics%' ORDER BY created_at", [s.staff[0]]);
    expect(audit.map((x) => x.action)).toEqual(["staff.ics_feed.create", "staff.ics_feed.rotate", "staff.ics_feed.delete"]);
    // only the hash is stored
    const row = await q("SELECT ics_token_hash FROM staff WHERE id = $1", [s.staff[0]]);
    expect(row[0].ics_token_hash).toBeNull();
  });

  it("made-up, malformed and deactivated links are 404", async () => {
    const s = await salon();
    const url = await feedOf(s, s.staff[1]!);
    for (const bad of ["/ics/nope.ics", "/ics/" + "A".repeat(43) + ".ics", "/ics/" + "A".repeat(44), "/ics/..%2F..%2Fetc.ics"])
      expect((await call(h, "GET", bad, { origin: null })).status).toBe(404);
    await call(h, "PATCH", `/staff/${s.staff[1]}`, { token: s.token, body: { isActive: false } });
    expect((await call(h, "GET", pathOf(url), { origin: null })).status).toBe(404);
  });

  it("a stylist may make their own link only; the front desk can't; another salon gets 404", async () => {
    const s = await salon();
    const stylist = await joinAs(h, s.token, "staff");
    const member = (
      (await call(h, "GET", "/members", { token: s.token })).body.data as { id: string; email: string }[]
    ).find((m) => m.email === stylist.email)!.id;
    await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { memberId: member } });
    expect((await call(h, "POST", `/staff/${s.staff[0]}/ics`, { token: stylist.token })).status).toBe(201);
    expect((await call(h, "POST", `/staff/${s.staff[1]}/ics`, { token: stylist.token })).status).toBe(403);
    expect((await call(h, "GET", `/staff/${s.staff[1]}/ics`, { token: stylist.token })).status).toBe(403);
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "POST", `/staff/${s.staff[1]}/ics`, { token: desk.token })).status).toBe(403);
    expect((await call(h, "POST", `/staff/${s.staff[1]}/ics`)).status).toBe(401);

    const a = (await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "11:00") })).body;
    const other = await salon();
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/staff/${s.staff[0]}/ics` },
      { method: "POST", url: `/staff/${s.staff[0]}/ics` },
      { method: "DELETE", url: `/staff/${s.staff[0]}/ics` },
      { method: "GET", url: `/appointments/${a.id}/ics` },
      { method: "GET", url: `/appointments/${a.id}/calendar` },
    ]);
  });
});

describe("one appointment", () => {
  it("as an .ics download, and as an Add to Google Calendar link in the salon's time zone", async () => {
    const s = await salon();
    await call(h, "PATCH", `/branches/${(await call(h, "GET", "/branches", { token: s.token })).body.data[0].id}`, {
      token: s.token,
      body: { address: "12 MG Road", city: "Pune" },
    });
    const a = (await book(s, { clientId: await client(s, "Ann"), serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "10:00") })).body;
    const f = await call(h, "GET", `/appointments/${a.id}/ics`, { token: s.token });
    expect(f.status).toBe(200);
    expect(f.headers["content-disposition"]).toBe(`attachment; filename="${a.refCode}.ics"`);
    expect(f.body).toContain(`UID:${a.id}@salon-crm`);
    expect(f.body).toContain("SUMMARY:Cut at ");
    expect(f.body).toContain(`DESCRIPTION:With Bela\\nBooking ${a.refCode}`);
    expect(f.body).toContain("LOCATION:12 MG Road\\, Pune");

    const links = await call(h, "GET", `/appointments/${a.id}/calendar`, { token: s.token });
    const g = new URL(links.body.google);
    expect(g.host).toBe("calendar.google.com");
    expect(g.searchParams.get("dates")).toBe(`${TUESDAY.replace(/-/g, "")}T100000/${TUESDAY.replace(/-/g, "")}T103000`);
    expect(g.searchParams.get("ctz")).toBe("Asia/Kolkata");
    expect(g.searchParams.get("location")).toBe("12 MG Road, Pune");
    expect(links.body.icsPath).toBe(`/appointments/${a.id}/ics`);

    // a stylist gets exactly what GET /appointments/:id gives them: someone else's appointment is not theirs
    const stylist = await joinAs(h, s.token, "staff");
    const plain = (await call(h, "GET", `/appointments/${a.id}`, { token: stylist.token })).status;
    expect([403, 404]).toContain(plain);
    expect((await call(h, "GET", `/appointments/${a.id}/ics`, { token: stylist.token })).status).toBe(plain);
    expect((await call(h, "GET", `/appointments/${a.id}/calendar`, { token: stylist.token })).status).toBe(plain);
  });
});
