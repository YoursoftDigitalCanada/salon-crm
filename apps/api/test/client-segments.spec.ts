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
  return r.body as { id: string };
};
const names = (r: { body: { data: { name: string }[] } }) => r.body.data.map((c) => c.name);

describe("saved segments", () => {
  it("saves a filter, counts who matches, lists clients through it, and keeps counts live", async () => {
    const o = await register(h);
    const vip = (await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP" } })).body.id;
    await add(o.token, { firstName: "Priya", gender: "female", tagIds: [vip] });
    await add(o.token, { firstName: "Meera", gender: "female" });
    await add(o.token, { firstName: "Aarav", gender: "male", tagIds: [vip] });
    const seg = await call(h, "POST", "/segments", { token: o.token, body: { name: "VIP women", filter: { tagIds: [vip], gender: "female" } } });
    expect(seg.status).toBe(201);
    expect(seg.body).toMatchObject({ name: "VIP women", filter: { tagIds: [vip], gender: "female" }, clients: 1 });
    expect(names(await call(h, "GET", `/clients?segmentId=${seg.body.id}`, { token: o.token }))).toEqual(["Priya"]);
    // A list filter narrows a segment further.
    expect(names(await call(h, "GET", `/clients?segmentId=${seg.body.id}&q=zzz`, { token: o.token }))).toEqual([]);

    await add(o.token, { firstName: "Zoya", gender: "female", tagIds: [vip] });
    expect((await call(h, "GET", `/segments/${seg.body.id}`, { token: o.token })).body.clients).toBe(2);
    const edited = await call(h, "PATCH", `/segments/${seg.body.id}`, { token: o.token, body: { filter: { tagIds: [vip] } } });
    expect(edited.body).toMatchObject({ name: "VIP women", clients: 3 });
    expect((await call(h, "GET", "/segments", { token: o.token })).body.data.map((s: { name: string; clients: number }) => [s.name, s.clients])).toEqual([["VIP women", 3]]);

    expect((await call(h, "DELETE", `/segments/${seg.body.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", `/segments/${seg.body.id}`, { token: o.token })).status).toBe(404);
    const gone = await call(h, "GET", `/clients?segmentId=${seg.body.id}`, { token: o.token });
    expect(gone.status).toBe(404);
    expect(gone.body.error.fields.segmentId).toBeDefined();
    // Soft-deleted: the row stays for campaign history.
    expect((await q("SELECT deleted_at FROM segments WHERE id = $1", [seg.body.id]))[0].deleted_at).not.toBeNull();
  });

  it("refuses bad segments: no name, bad filter, a duplicate name, another salon's tag", async () => {
    const o = await register(h);
    expect((await call(h, "POST", "/segments", { token: o.token, body: { name: "", filter: {} } })).status).toBe(400);
    const bad = await call(h, "POST", "/segments", { token: o.token, body: { name: "X", filter: { gender: "robot", birthdayMonth: 13 } } });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["filter.birthdayMonth", "filter.gender"]);
    expect((await call(h, "POST", "/segments", { token: o.token, body: { name: "X", filter: { minVisits: 5, maxVisits: 1 } } })).body.error.fields).toEqual({ "filter.maxVisits": ["Less than the minimum"] });
    expect((await call(h, "POST", "/segments", { token: o.token, body: { name: "Lapsed", filter: { notSeenDays: 60 } } })).status).toBe(201);
    expect((await call(h, "POST", "/segments", { token: o.token, body: { name: "lapsed", filter: {} } })).body.error.code).toBe("NAME_TAKEN");
    const other = await register(h);
    const theirs = (await call(h, "POST", "/tags", { token: other.token, body: { name: "T" } })).body.id;
    const foreign = await call(h, "POST", "/segments", { token: o.token, body: { name: "Y", filter: { tagIds: [theirs] } } });
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.fields["filter.tagIds"]).toBeDefined();
  });

  it("an old stored filter with a key the schema no longer knows is read without it", async () => {
    const o = await register(h);
    await add(o.token, { firstName: "A" });
    const seg = (await call(h, "POST", "/segments", { token: o.token, body: { name: "All", filter: {} } })).body;
    await q(`UPDATE segments SET filter = '{"retired": true, "gender": "female"}' WHERE id = $1`, [seg.id]);
    expect((await call(h, "GET", `/segments/${seg.id}`, { token: o.token })).body).toMatchObject({ filter: { gender: "female" }, clients: 0 });
  });
});

describe("bulk actions", () => {
  it("tags, untags, opts out and removes the ticked clients; ids from elsewhere are ignored", async () => {
    const o = await register(h);
    const vip = (await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP" } })).body.id;
    const a = await add(o.token, { firstName: "A", optInMarketing: true, tagIds: [vip] });
    const b = await add(o.token, { firstName: "B", optInMarketing: true });
    const c = await add(o.token, { firstName: "C" });
    const other = await register(h);
    const theirs = await add(other.token, { firstName: "Theirs", optInMarketing: true });
    const bulk = (body: Record<string, unknown>) => call(h, "POST", "/clients/bulk", { token: o.token, body });

    expect((await bulk({ action: "tag", tagId: vip, ids: [a.id, b.id, theirs.id] })).body).toEqual({ matched: 2, affected: 1 });
    expect(names(await call(h, "GET", `/clients?tagIds=${vip}`, { token: o.token }))).toEqual(["A", "B"]);
    expect((await bulk({ action: "untag", tagId: vip, ids: [a.id, c.id] })).body).toEqual({ matched: 2, affected: 1 });
    expect((await bulk({ action: "optOut", channel: "marketing", ids: [a.id, b.id, c.id, theirs.id] })).body).toEqual({ matched: 3, affected: 2 });
    expect(names(await call(h, "GET", "/clients?optIn=marketing", { token: o.token }))).toEqual([]);
    // The other salon's client was not touched.
    expect((await call(h, "GET", `/clients/${theirs.id}`, { token: other.token })).body.optInMarketing).toBe(true);

    expect((await bulk({ action: "delete", ids: [a.id, b.id] })).body).toEqual({ matched: 2, affected: 2 });
    expect(names(await call(h, "GET", "/clients", { token: o.token }))).toEqual(["C"]);
    // Removed clients free their place: removing them again matches nothing.
    expect((await bulk({ action: "delete", ids: [a.id] })).body).toEqual({ matched: 0, affected: 0 });
    const audit = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'client.bulk.%' ORDER BY created_at", [o.body.tenant.id]);
    expect(audit.map((r) => r.action)).toEqual(["client.bulk.tag", "client.bulk.untag", "client.bulk.optOut", "client.bulk.delete", "client.bulk.delete"]);
    expect(audit[3].diff).toMatchObject({ action: "delete", matched: 2, affected: 2 });
    expect([...audit[3].diff.ids].sort()).toEqual([a.id, b.id].sort());
  });

  it("everyone matching a filter, guarded by the count the user saw", async () => {
    const o = await register(h);
    for (const firstName of ["Lapsed 1", "Lapsed 2", "Regular"]) await add(o.token, { firstName });
    await q("UPDATE clients SET last_visit_at = now() WHERE tenant_id = $1 AND first_name = 'Regular'", [o.body.tenant.id]);
    const tag = (await call(h, "POST", "/tags", { token: o.token, body: { name: "Win back" } })).body.id;
    const changed = await call(h, "POST", "/clients/bulk", { token: o.token, body: { action: "tag", tagId: tag, filter: { notSeenDays: 60 }, expectedCount: 3 } });
    expect(changed.status).toBe(409);
    expect(changed.body.error).toMatchObject({ code: "COUNT_CHANGED", details: { matched: 2 } });
    expect((await call(h, "GET", `/clients?tagIds=${tag}`, { token: o.token })).body.total).toBe(0);
    expect((await call(h, "POST", "/clients/bulk", { token: o.token, body: { action: "tag", tagId: tag, filter: { notSeenDays: 60 }, expectedCount: 2 } })).body).toEqual({ matched: 2, affected: 2 });
  });

  it("refuses unclear requests, and staff may not run them", async () => {
    const o = await register(h);
    const c = await add(o.token, { firstName: "A" });
    const bulk = (body: Record<string, unknown>, token = o.token) => call(h, "POST", "/clients/bulk", { token, body });
    const fieldsOf = async (body: Record<string, unknown>) => Object.keys((await bulk(body)).body.error.fields).sort();
    expect(await fieldsOf({ action: "delete" })).toEqual(["ids"]);
    expect(await fieldsOf({ action: "delete", ids: [c.id], filter: {} })).toEqual(["ids"]);
    expect(await fieldsOf({ action: "delete", filter: {} })).toEqual(["expectedCount"]);
    expect(await fieldsOf({ action: "tag", ids: [c.id] })).toEqual(["tagId"]);
    expect(await fieldsOf({ action: "optOut", ids: [c.id] })).toEqual(["channel"]);
    expect(await fieldsOf({ action: "explode", ids: [c.id] })).toEqual(["action"]);
    expect(await fieldsOf({ action: "delete", ids: [] })).toEqual(["ids"]);
    expect((await bulk({ action: "delete", ids: Array(1001).fill(c.id) })).status).toBe(400);
    expect((await bulk({ action: "delete", ids: Array(1000).fill(c.id) })).body).toEqual({ matched: 1, affected: 1 });
    const missingTag = await bulk({ action: "tag", tagId: "00000000-0000-4000-8000-000000000000", ids: [c.id] });
    expect(missingTag.status).toBe(404);
    const staff = await joinAs(h, o.token, "staff");
    expect((await bulk({ action: "delete", ids: [c.id] }, staff.token)).status).toBe(403);
  });

  it("segment routes are 404 for another salon", async () => {
    const o = await register(h);
    const seg = (await call(h, "POST", "/segments", { token: o.token, body: { name: "S", filter: {} } })).body;
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/segments/${seg.id}` },
      { method: "PATCH", url: `/segments/${seg.id}`, body: { name: "x" } },
      { method: "DELETE", url: `/segments/${seg.id}` },
      { method: "GET", url: `/clients?segmentId=${seg.id}` },
    ]);
    expect((await call(h, "GET", "/segments", { token: outsider.token })).body.data).toEqual([]);
  });
});
