import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const add = async (token: string, body: Record<string, unknown>) => {
  const r = await call(h, "POST", "/clients", { token, body });
  if (r.status !== 201) throw new Error(`create client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; name: string; phone: string | null; tags: { id: string; name: string }[] };
};
const names = (r: { body: { data: { name: string }[] } }) => r.body.data.map((c) => c.name);

describe("clients: create, read, update, remove", () => {
  it("creates a client with tags and links, reads it back, and updates it", async () => {
    const o = await register(h);
    const stylist = (await call(h, "POST", "/staff", { token: o.token, body: { name: "Rahul" } })).body;
    const vip = (await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP", color: "#AA33FF" } })).body;
    const c = await add(o.token, {
      firstName: "  Priya ",
      lastName: "Sharma",
      phone: "+919800000001",
      email: "Priya@Example.test",
      gender: "female",
      birthday: "1992-08-14",
      preferredStaffId: stylist.id,
      optInWhatsapp: true,
      tagIds: [vip.id, vip.id],
    });
    expect(c).toMatchObject({ name: "Priya Sharma", phone: "+919800000001", tags: [{ id: vip.id, name: "VIP" }] });
    const got = (await call(h, "GET", `/clients/${c.id}`, { token: o.token })).body;
    expect(got).toMatchObject({ email: "priya@example.test", birthday: "1992-08-14", preferredStaffId: stylist.id, optInWhatsapp: true, optInMarketing: false, visitsCount: 0, totalSpent: "0.00" });

    const u = await call(h, "PATCH", `/clients/${c.id}`, { token: o.token, body: { lastName: "", email: "", birthday: "", tagIds: [] } });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ name: "Priya", lastName: null, email: null, birthday: null, tags: [] });
  });

  it("a client's language can be any the app speaks, French included (PLAN.md §0)", async () => {
    const o = await register(h);
    for (const locale of ["fr", "en", "hi", "es", "pt", "it"]) {
      const r = await call(h, "POST", "/clients", { token: o.token, body: { firstName: `Lang ${locale}`, locale } });
      expect([locale, r.status, r.body.locale]).toEqual([locale, 201, locale]);
    }
  });

  it("refuses bad input field by field, and links that aren't in this salon", async () => {
    const o = await register(h);
    const tomorrowPlus = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const r = await call(h, "POST", "/clients", { token: o.token, body: { firstName: " ", phone: "98765", email: "nope", gender: "x", birthday: tomorrowPlus, locale: "de" } });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields).sort()).toEqual(["birthday", "email", "firstName", "gender", "locale", "phone"]);
    for (const birthday of ["1899-12-31", "2023-02-29", "14/08/1992"])
      expect((await call(h, "POST", "/clients", { token: o.token, body: { firstName: "A", birthday } })).body.error.fields.birthday).toBeDefined();
    expect((await call(h, "POST", "/clients", { token: o.token, body: { firstName: "x".repeat(81) } })).status).toBe(400);
    expect((await call(h, "POST", "/clients", { token: o.token, body: { firstName: "x".repeat(80), birthday: "1900-01-01" } })).status).toBe(201);
    expect((await call(h, "PATCH", `/clients/${(await add(o.token, { firstName: "B" })).id}`, { token: o.token, body: {} })).status).toBe(400);

    const other = await register(h);
    const theirStaff = (await call(h, "POST", "/staff", { token: other.token, body: { name: "Theirs" } })).body;
    const theirTag = (await call(h, "POST", "/tags", { token: other.token, body: { name: "Theirs" } })).body;
    const theirClient = await add(other.token, { firstName: "Theirs" });
    const bad = [
      [{ preferredStaffId: theirStaff.id }, "preferredStaffId"],
      [{ tagIds: [theirTag.id] }, "tagIds"],
      [{ referredByClientId: theirClient.id }, "referredByClientId"],
    ] as const;
    for (const [body, field] of bad) {
      const res = await call(h, "POST", "/clients", { token: o.token, body: { firstName: "C", ...body } });
      expect(res.status).toBe(404);
      expect(res.body.error.fields[field]).toBeDefined();
    }
    const self = await add(o.token, { firstName: "Self" });
    expect((await call(h, "PATCH", `/clients/${self.id}`, { token: o.token, body: { referredByClientId: self.id } })).status).toBe(404);
  });

  it("one client per phone number: a second gets 409 naming the first; removing the first frees the number", async () => {
    const o = await register(h);
    const a = await add(o.token, { firstName: "Mother", phone: "+919800000002" });
    const dup = await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Kid", phone: "+919800000002" } });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: "PHONE_TAKEN", fields: { phone: ["Another client has this phone number"] }, details: { clientId: a.id } });
    const b = await add(o.token, { firstName: "Kid" });
    expect((await call(h, "PATCH", `/clients/${b.id}`, { token: o.token, body: { phone: "+919800000002" } })).status).toBe(409);
    // Saving your own number again is not a clash.
    expect((await call(h, "PATCH", `/clients/${a.id}`, { token: o.token, body: { phone: "+919800000002", firstName: "Mum" } })).status).toBe(200);

    expect((await call(h, "DELETE", `/clients/${a.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", `/clients/${a.id}`, { token: o.token })).status).toBe(404);
    expect((await call(h, "DELETE", `/clients/${a.id}`, { token: o.token })).status).toBe(404);
    expect((await call(h, "PATCH", `/clients/${b.id}`, { token: o.token, body: { phone: "+919800000002" } })).status).toBe(200);
    // The removed row is still in the database (history), just hidden.
    expect((await q("SELECT deleted_at FROM clients WHERE id = $1", [a.id]))[0].deleted_at).not.toBeNull();
  });

  it("several saves of the same new phone at once: exactly one wins", async () => {
    const o = await register(h);
    const rs = await Promise.all(["A", "B", "C", "D", "E"].map((firstName) => call(h, "POST", "/clients", { token: o.token, body: { firstName, phone: "+919800000003" } })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(Number((await q("SELECT count(*) AS n FROM clients WHERE tenant_id = $1 AND phone_e164 = '+919800000003'", [o.body.tenant.id]))[0].n)).toBe(1);
  });

  it("writes an audit entry per change with what changed", async () => {
    const o = await register(h);
    const c = await add(o.token, { firstName: "Asha", phone: "+919800000004" });
    await call(h, "PATCH", `/clients/${c.id}`, { token: o.token, body: { firstName: "Asha", lastName: "Rao" } });
    await call(h, "DELETE", `/clients/${c.id}`, { token: o.token });
    const rows = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND entity_id = $2 ORDER BY created_at", [o.body.tenant.id, c.id]);
    expect(rows.map((r) => r.action)).toEqual(["client.create", "client.update", "client.delete"]);
    // Only what really changed: the unchanged first name is left out.
    expect(rows[1].diff).toEqual({ lastName: { from: null, to: "Rao" } });
  });
});

describe("clients: list, search and filters", () => {
  let token: string;
  let tenantId: string;
  const ids: Record<string, string> = {};
  let vip: string;
  let bridal: string;
  beforeAll(async () => {
    const o = await register(h);
    token = o.token;
    tenantId = o.body.tenant.id;
    vip = (await call(h, "POST", "/tags", { token, body: { name: "VIP" } })).body.id;
    bridal = (await call(h, "POST", "/tags", { token, body: { name: "Bridal" } })).body.id;
    const people = [
      { firstName: "Priya", lastName: "Sharma", phone: "+919811112222", email: "priya@x.test", gender: "female", birthday: "1990-03-05", tagIds: [vip], optInMarketing: true },
      { firstName: "Aarav", lastName: "Sharma", gender: "male", birthday: "2015-03-20", tagIds: [bridal] },
      { firstName: "Meera", lastName: "Iyer", phone: "+14165550100", email: "meera@y.test", gender: "female", birthday: "1985-11-30" },
      { firstName: "Zoya", email: "zoya@x.test", tagIds: [vip, bridal] },
      { firstName: "Gone", lastName: "Client" },
    ];
    for (const p of people) ids[p.firstName] = (await add(token, p)).id;
    await call(h, "DELETE", `/clients/${ids.Gone}`, { token });
    // Visits come from paid sales (Phase 1 trigger); set the stats directly for the filter tests.
    await q("UPDATE clients SET visits_count = 5, total_spent = 12000, last_visit_at = now() - interval '10 days' WHERE id = $1", [ids.Priya]);
    await q("UPDATE clients SET visits_count = 1, total_spent = 800, last_visit_at = now() - interval '90 days' WHERE id = $1", [ids.Meera]);
  });
  const list = (query = "") => call(h, "GET", `/clients${query}`, { token });

  it("lists by name with a total, never showing removed clients", async () => {
    const r = await list();
    expect(r.status).toBe(200);
    expect(names(r)).toEqual(["Aarav Sharma", "Meera Iyer", "Priya Sharma", "Zoya"]);
    expect(r.body).toMatchObject({ total: 4, page: 1, limit: 50 });
  });

  it("searches names, email and phone digits; every word must match", async () => {
    expect(names(await list("?q=sharma"))).toEqual(["Aarav Sharma", "Priya Sharma"]);
    expect(names(await list("?q=pri%20sha"))).toEqual(["Priya Sharma"]);
    expect(names(await list("?q=x.test"))).toEqual(["Priya Sharma", "Zoya"]);
    expect(names(await list("?q=1111"))).toEqual(["Priya Sharma"]);
    expect(names(await list("?q=%2B1%20416"))).toEqual(["Meera Iyer"]);
    expect(names(await list("?q=98111%2012222"))).toEqual(["Priya Sharma"]);
    expect(names(await list("?q=12"))).toEqual([]);
    expect(names(await list("?q=gone"))).toEqual([]);
    expect(names(await list("?q=%25"))).toEqual([]);
    expect(names(await list("?q=_"))).toEqual([]);
    expect(names(await list("?q=priya%40x"))).toEqual(["Priya Sharma"]);
  });

  it("filters: any of the tags, gender, opt-in, birthday month, visits, spend, last seen, created", async () => {
    expect(names(await list(`?tagIds=${vip}`))).toEqual(["Priya Sharma", "Zoya"]);
    expect(names(await list(`?tagIds=${vip},${bridal}`))).toEqual(["Aarav Sharma", "Priya Sharma", "Zoya"]);
    expect(names(await list("?gender=female"))).toEqual(["Meera Iyer", "Priya Sharma"]);
    expect(names(await list("?optIn=marketing"))).toEqual(["Priya Sharma"]);
    expect(names(await list("?birthdayMonth=3"))).toEqual(["Aarav Sharma", "Priya Sharma"]);
    expect(names(await list("?minVisits=1&maxVisits=4"))).toEqual(["Meera Iyer"]);
    expect(names(await list("?minSpent=1000"))).toEqual(["Priya Sharma"]);
    expect(names(await list("?seenWithinDays=30"))).toEqual(["Priya Sharma"]);
    // Lapsed for 60 days includes people never seen at all.
    expect(names(await list("?notSeenDays=60"))).toEqual(["Aarav Sharma", "Meera Iyer", "Zoya"]);
    const today = new Date().toISOString().slice(0, 10);
    expect((await list(`?createdFrom=${today}&createdTo=${today}`)).body.total).toBe(4);
    expect((await list("?createdTo=2000-01-01")).body.total).toBe(0);
    expect(names(await list("?gender=female&tagIds=" + vip))).toEqual(["Priya Sharma"]);
  });

  it("sorts and pages", async () => {
    expect(names(await list("?sort=totalSpent")).slice(0, 2)).toEqual(["Priya Sharma", "Meera Iyer"]);
    expect(names(await list("?sort=visitsCount&dir=asc")).slice(2)).toEqual(["Meera Iyer", "Priya Sharma"]);
    expect(names(await list("?sort=lastVisitAt")).slice(0, 2)).toEqual(["Priya Sharma", "Meera Iyer"]);
    expect(names(await list("?sort=lastVisitAt&dir=asc")).slice(0, 2)).toEqual(["Meera Iyer", "Priya Sharma"]);
    expect(names(await list("?sort=name&dir=desc"))).toEqual(["Zoya", "Priya Sharma", "Meera Iyer", "Aarav Sharma"]);
    const p2 = await list("?limit=3&page=2");
    expect(names(p2)).toEqual(["Zoya"]);
    expect(p2.body.total).toBe(4);
    expect(names(await list("?limit=3&page=9"))).toEqual([]);
  });

  it("refuses bad list parameters", async () => {
    for (const bad of ["?limit=0", "?limit=101", "?page=0", "?sort=phone", "?gender=x", "?birthdayMonth=13", "?tagIds=nope", "?minVisits=3&maxVisits=1", "?createdFrom=2026-02-01&createdTo=2026-01-01", `?q=${"a".repeat(101)}`])
      expect([bad, (await list(bad)).status]).toEqual([bad, 400]);
    expect(tenantId).toBeTruthy();
  });
});

describe("clients: who may see and change them", () => {
  it("receptionists see and edit every client; staff see only their own and change nothing; no token is 401", async () => {
    const o = await register(h);
    const recep = await joinAs(h, o.token, "receptionist");
    const c = await add(recep.token, { firstName: "Walk-in" });
    expect((await call(h, "PATCH", `/clients/${c.id}`, { token: recep.token, body: { lastName: "Guest" } })).status).toBe(200);

    const stylist = await joinAs(h, o.token, "staff");
    // Not linked to a staff profile yet: no own clients.
    expect((await call(h, "GET", "/clients", { token: stylist.token })).body).toMatchObject({ data: [], total: 0 });
    const members = (await call(h, "GET", "/members", { token: o.token })).body.data as { id: string; email: string }[];
    const memberId = members.find((m) => m.email === stylist.email)!.id;
    const profile = (await call(h, "POST", "/staff", { token: o.token, body: { name: "Rahul", memberId } })).body;
    const mine = await add(o.token, { firstName: "Mine", preferredStaffId: profile.id });
    const res = await call(h, "GET", "/clients", { token: stylist.token });
    expect(names(res)).toEqual(["Mine"]);
    expect((await call(h, "GET", `/clients/${c.id}`, { token: stylist.token })).status).toBe(404);
    expect((await call(h, "GET", `/clients/${mine.id}`, { token: stylist.token })).status).toBe(200);
    expect((await call(h, "GET", `/clients/${mine.id}/notes`, { token: stylist.token })).status).toBe(200);
    for (const [method, url, body] of [
      ["POST", "/clients", { firstName: "X" }],
      ["PATCH", `/clients/${mine.id}`, { firstName: "X" }],
      ["DELETE", `/clients/${mine.id}`, undefined],
      ["POST", `/clients/${mine.id}/notes`, { body: "x" }],
      ["POST", "/tags", { name: "X" }],
    ] as const)
      expect([url, (await call(h, method, url, { token: stylist.token, body })).status]).toEqual([url, 403]);

    expect((await call(h, "GET", "/clients")).status).toBe(401);
    expect((await call(h, "POST", "/clients", { body: { firstName: "X" } })).status).toBe(401);
  });

  it("another salon gets 404 for every client route and id", async () => {
    const o = await register(h);
    const c = await add(o.token, { firstName: "Mine" });
    const tag = (await call(h, "POST", "/tags", { token: o.token, body: { name: "Mine" } })).body;
    const note = (await call(h, "POST", `/clients/${c.id}/notes`, { token: o.token, body: { body: "Prefers mornings" } })).body;
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/clients/${c.id}` },
      { method: "PATCH", url: `/clients/${c.id}`, body: { firstName: "Hacked" } },
      { method: "DELETE", url: `/clients/${c.id}` },
      { method: "GET", url: `/clients/${c.id}/notes` },
      { method: "POST", url: `/clients/${c.id}/notes`, body: { body: "x" } },
      { method: "PATCH", url: `/clients/${c.id}/notes/${note.id}`, body: { body: "x" } },
      { method: "DELETE", url: `/clients/${c.id}/notes/${note.id}` },
      { method: "POST", url: `/clients/${c.id}/tags`, body: { tagId: tag.id } },
      { method: "DELETE", url: `/clients/${c.id}/tags/${tag.id}` },
      { method: "PATCH", url: `/tags/${tag.id}`, body: { name: "x" } },
      { method: "DELETE", url: `/tags/${tag.id}` },
    ]);
    expect(names(await call(h, "GET", "/clients", { token: outsider.token }))).toEqual([]);
    expect((await call(h, "GET", "/tags", { token: outsider.token })).body.data).toEqual([]);
    expect((await call(h, "GET", `/clients/${c.id}`, { token: o.token })).body.firstName).toBe("Mine");
  });
});

describe("tags", () => {
  it("names are unique ignoring case; counts follow the clients; removing a tag takes it off everyone", async () => {
    const o = await register(h);
    const vip = (await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP" } })).body;
    const clash = await call(h, "POST", "/tags", { token: o.token, body: { name: " vip " } });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("NAME_TAKEN");
    expect((await call(h, "POST", "/tags", { token: o.token, body: { name: "" } })).status).toBe(400);
    expect((await call(h, "POST", "/tags", { token: o.token, body: { name: "Red", color: "red" } })).status).toBe(400);

    const a = await add(o.token, { firstName: "A", tagIds: [vip.id] });
    const b = await add(o.token, { firstName: "B" });
    const tagged = await call(h, "POST", `/clients/${b.id}/tags`, { token: o.token, body: { tagId: vip.id } });
    expect(tagged.status).toBe(200);
    expect(tagged.body.tags).toEqual([{ id: vip.id, name: "VIP", color: null }]);
    // Tagging twice is fine (no duplicate).
    expect((await call(h, "POST", `/clients/${b.id}/tags`, { token: o.token, body: { tagId: vip.id } })).body.tags).toHaveLength(1);
    await call(h, "DELETE", `/clients/${a.id}`, { token: o.token });
    expect((await call(h, "GET", "/tags", { token: o.token })).body.data).toEqual([{ id: vip.id, name: "VIP", color: null, clients: 1 }]);

    expect((await call(h, "DELETE", `/clients/${b.id}/tags/${vip.id}`, { token: o.token })).body.tags).toEqual([]);
    expect((await call(h, "DELETE", `/clients/${b.id}/tags/${vip.id}`, { token: o.token })).status).toBe(404);

    expect((await call(h, "PATCH", `/tags/${vip.id}`, { token: o.token, body: { name: "Gold", color: "#FFCC00" } })).body).toEqual({ id: vip.id, name: "Gold", color: "#ffcc00" });
    await call(h, "POST", `/clients/${b.id}/tags`, { token: o.token, body: { tagId: vip.id } });
    expect((await call(h, "DELETE", `/tags/${vip.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", `/clients/${b.id}`, { token: o.token })).body.tags).toEqual([]);
    // The name is free again.
    expect((await call(h, "POST", "/tags", { token: o.token, body: { name: "Gold" } })).status).toBe(201);
  });

  it("simultaneous creates of one name: one wins", async () => {
    const o = await register(h);
    const rs = await Promise.all(["Bridal", "bridal", "BRIDAL"].map((name) => call(h, "POST", "/tags", { token: o.token, body: { name } })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });
});

describe("client notes", () => {
  it("adds, pins, edits and removes notes; pinned first, newest next; removed notes vanish", async () => {
    const o = await register(h);
    const c = await add(o.token, { firstName: "Neha" });
    const first = (await call(h, "POST", `/clients/${c.id}/notes`, { token: o.token, body: { body: "Prefers Rahul" } })).body;
    const allergy = await call(h, "POST", `/clients/${c.id}/notes`, { token: o.token, body: { body: " Allergic to PPD ", kind: "allergy", isPinned: true } });
    expect(allergy.status).toBe(201);
    expect(allergy.body).toMatchObject({ body: "Allergic to PPD", kind: "allergy", isPinned: true, author: { name: "Test Owner" } });
    const formula = (await call(h, "POST", `/clients/${c.id}/notes`, { token: o.token, body: { body: "6N + 20 vol", kind: "formula" } })).body;
    const listed = (await call(h, "GET", `/clients/${c.id}/notes`, { token: o.token })).body.data.map((n: { body: string }) => n.body);
    expect(listed).toEqual(["Allergic to PPD", "6N + 20 vol", "Prefers Rahul"]);

    expect((await call(h, "PATCH", `/clients/${c.id}/notes/${first.id}`, { token: o.token, body: { isPinned: true, body: "Prefers Rahul, mornings" } })).body).toMatchObject({ isPinned: true, body: "Prefers Rahul, mornings" });
    expect((await call(h, "DELETE", `/clients/${c.id}/notes/${formula.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "PATCH", `/clients/${c.id}/notes/${formula.id}`, { token: o.token, body: { body: "x" } })).status).toBe(404);
    expect((await call(h, "GET", `/clients/${c.id}/notes`, { token: o.token })).body.data).toHaveLength(2);

    for (const body of [{ body: "" }, { body: "x".repeat(5001) }, { body: "x", kind: "gossip" }])
      expect((await call(h, "POST", `/clients/${c.id}/notes`, { token: o.token, body })).status).toBe(400);
    expect((await call(h, "POST", `/clients/${c.id}/notes`, { token: o.token, body: { body: "x".repeat(5000) } })).status).toBe(201);
    // A note under another client's id is not found.
    const other = await add(o.token, { firstName: "Other" });
    expect((await call(h, "DELETE", `/clients/${other.id}/notes/${first.id}`, { token: o.token })).status).toBe(404);
    // A removed client's notes go with it.
    await call(h, "DELETE", `/clients/${c.id}`, { token: o.token });
    expect((await call(h, "GET", `/clients/${c.id}/notes`, { token: o.token })).status).toBe(404);
  });
});
