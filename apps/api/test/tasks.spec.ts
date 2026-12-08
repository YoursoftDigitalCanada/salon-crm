// Phase 14 tasks (PLAN.md §2K "Tasks: board/list/cards, due dates, assignee, linked client/appointment", §5.9, §6 CRUD
// /tasks): todo / doing / done with completed_at kept in step, one assignee who must be an active member (told with an
// in-app notice, task_assigned), filters (mine, status, due today / overdue in the salon's time zone, client), who sees
// what (owners and managers all; others what is assigned to or made by them), the audit trail and salon isolation.
import { dayBounds } from "../src/modules/tasks/tasks.service";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const userId = async (email: string) => (await q("SELECT id FROM users WHERE email = $1", [email]))[0].id as string;
async function salon(over: Record<string, unknown> = {}) {
  const o = await register(h, over);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { token: o.token, tenantId, userId: await userId(o.email) };
}
async function task(token: string, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/tasks", { token, body: { title: "Call back Asha", ...body } });
  if (r.status !== 201) throw new Error(`task: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; status: string; completedAt: string | null; assigneeUserId: string | null; priority: string };
}
const ids = (r: { body: { data: Array<{ id: string }> } }) => r.body.data.map((x) => x.id).sort();
const H = 3_600_000;

describe("dayBounds (the salon's day, across daylight saving)", () => {
  it("a spring-forward day in Toronto is 23 hours, from local midnight to local midnight", () => {
    const d = dayBounds(Date.parse("2027-03-14T15:00:00Z"), "America/Toronto");
    expect(d.start.toISOString()).toBe("2027-03-14T05:00:00.000Z");
    expect(d.end.toISOString()).toBe("2027-03-15T04:00:00.000Z");
    expect(d.end.getTime() - d.start.getTime()).toBe(23 * H);
  });
  it("a fall-back day in Toronto is 25 hours", () => {
    const d = dayBounds(Date.parse("2027-11-07T15:00:00Z"), "America/Toronto");
    expect(d.start.toISOString()).toBe("2027-11-07T04:00:00.000Z");
    expect(d.end.toISOString()).toBe("2027-11-08T05:00:00.000Z");
    expect(d.end.getTime() - d.start.getTime()).toBe(25 * H);
  });
  it("just before local midnight is still that day; India has no daylight saving", () => {
    const late = dayBounds(Date.parse("2027-03-15T03:59:00Z"), "America/Toronto");
    expect(late.start.toISOString()).toBe("2027-03-14T05:00:00.000Z");
    const ist = dayBounds(Date.parse("2027-03-14T20:00:00Z"), "Asia/Kolkata");
    expect(ist.start.toISOString()).toBe("2027-03-14T18:30:00.000Z");
    expect(ist.end.getTime() - ist.start.getTime()).toBe(24 * H);
  });
});

describe("tasks", () => {
  it("creates a task assigned to its maker; status changes keep completed_at in step; audited", async () => {
    const s = await salon();
    const t = await task(s.token, { priority: "urgent", description: "About the colour" });
    expect(t).toMatchObject({ status: "todo", priority: "urgent", assigneeUserId: s.userId, completedAt: null });
    const doing = await call(h, "PATCH", `/tasks/${t.id}`, { token: s.token, body: { status: "doing" } });
    expect(doing.body.completedAt).toBeNull();
    const done = await call(h, "PATCH", `/tasks/${t.id}`, { token: s.token, body: { status: "done" } });
    expect(done.body.completedAt).toBeTruthy();
    const reopened = await call(h, "PATCH", `/tasks/${t.id}`, { token: s.token, body: { status: "todo" } });
    expect(reopened.body.completedAt).toBeNull();
    const audit = await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND entity_id = $2 ORDER BY created_at", [s.tenantId, t.id]);
    expect(audit.map((r) => r.action)).toEqual(["task.create", "task.update", "task.complete", "task.reopen"]);
    const made = await task(s.token, { status: "done" });
    expect(made.completedAt).toBeTruthy();
  });

  it("validates title, status, priority, dates and links", async () => {
    const s = await salon();
    for (const body of [{ title: "" }, { title: "x", status: "review" }, { title: "x", priority: "medium" }, { title: "x", dueAt: "tomorrow" }]) {
      const r = await call(h, "POST", "/tasks", { token: s.token, body });
      expect(r.status).toBe(400);
      expect(r.body.error.fields).toBeTruthy();
    }
    const other = await salon();
    const r = await call(h, "POST", "/tasks", { token: s.token, body: { title: "x", assigneeUserId: other.userId } });
    expect(r.status).toBe(404);
    expect(r.body.error.fields.assigneeUserId).toBeTruthy();
    const t = await task(s.token);
    expect((await call(h, "PATCH", `/tasks/${t.id}`, { token: s.token, body: {} })).status).toBe(400);
  });

  it("assigning someone tells them (task_assigned, linking to the task); not when you take it yourself", async () => {
    const s = await salon();
    const rec = await joinAs(h, s.token, "receptionist");
    const recId = await userId(rec.email);
    const t = await task(s.token, { assigneeUserId: recId });
    const n = await q("SELECT type, link FROM in_app_notifications WHERE tenant_id = $1 AND user_id = $2", [s.tenantId, recId]);
    expect(n).toEqual([{ type: "task_assigned", link: `/tasks/${t.id}` }]);
    await task(s.token);
    expect((await q("SELECT count(*)::int AS n FROM in_app_notifications WHERE tenant_id = $1 AND user_id = $2", [s.tenantId, s.userId]))[0].n).toBe(0);
  });

  it("a removed member can't be given a task", async () => {
    const s = await salon();
    const rec = await joinAs(h, s.token, "receptionist");
    const recId = await userId(rec.email);
    await h.owner.query("UPDATE memberships SET status = 'disabled' WHERE tenant_id = $1 AND user_id = $2", [s.tenantId, recId]);
    expect((await call(h, "POST", "/tasks", { token: s.token, body: { title: "x", assigneeUserId: recId } })).status).toBe(404);
  });

  it("filters: mine, status, priority, client, due today / overdue / upcoming / none in the salon's zone", async () => {
    const s = await salon({ timezone: "America/Toronto" });
    const rec = await joinAs(h, s.token, "receptionist");
    const recId = await userId(rec.email);
    const now = Date.now();
    const day = dayBounds(now, "America/Toronto");
    const client = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Linked", phone: `+1416555${String(now % 10000).padStart(4, "0")}` } });
    expect(client.status).toBe(201);
    const today = await task(s.token, { title: "Today", dueAt: new Date(day.end.getTime() - 60_000).toISOString(), clientId: client.body.id });
    const overdue = await task(s.token, { title: "Late", dueAt: new Date(day.start.getTime() - H).toISOString(), assigneeUserId: recId, priority: "high" });
    const upcoming = await task(s.token, { title: "Later", dueAt: new Date(day.end.getTime() + 2 * 24 * H).toISOString() });
    const none = await task(s.token, { title: "Whenever", status: "doing" });
    await task(s.token, { title: "Done late", dueAt: new Date(day.start.getTime() - H).toISOString(), status: "done" });

    expect(ids(await call(h, "GET", "/tasks?due=today", { token: s.token }))).toEqual([today.id]);
    expect(ids(await call(h, "GET", "/tasks?due=overdue", { token: s.token }))).toEqual([overdue.id]);
    expect(ids(await call(h, "GET", "/tasks?due=upcoming", { token: s.token }))).toEqual([upcoming.id]);
    expect(ids(await call(h, "GET", "/tasks?due=none", { token: s.token }))).toEqual([none.id]);
    expect(ids(await call(h, "GET", "/tasks?status=doing", { token: s.token }))).toEqual([none.id]);
    expect(ids(await call(h, "GET", "/tasks?priority=high", { token: s.token }))).toEqual([overdue.id]);
    expect(ids(await call(h, "GET", `/tasks?clientId=${client.body.id}`, { token: s.token }))).toEqual([today.id]);
    expect(ids(await call(h, "GET", "/tasks?mine=true", { token: rec.token }))).toEqual([overdue.id]);
    const all = await call(h, "GET", "/tasks", { token: s.token });
    expect(all.body.total).toBe(5);
    expect(all.body.data[all.body.data.length - 1].dueAt).toBeNull(); // no due date last
    const p1 = await call(h, "GET", "/tasks?limit=2", { token: s.token });
    const p2 = await call(h, "GET", `/tasks?limit=2&cursor=${p1.body.next}`, { token: s.token });
    expect(p2.body.data.map((x: { id: string }) => x.id)).not.toContain(p1.body.data[0].id);
  });

  it("staff see only what is assigned to or made by them; owners and managers see all", async () => {
    const s = await salon();
    const staff = await joinAs(h, s.token, "staff");
    const staffId = await userId(staff.email);
    const mgr = await joinAs(h, s.token, "manager");
    const theirs = await task(s.token, { assigneeUserId: staffId });
    const own = await task(staff.token, { assigneeUserId: null });
    const notTheirs = await task(s.token);
    expect(ids(await call(h, "GET", "/tasks", { token: staff.token }))).toEqual([theirs.id, own.id].sort());
    expect((await call(h, "GET", `/tasks/${notTheirs.id}`, { token: staff.token })).status).toBe(404);
    expect((await call(h, "PATCH", `/tasks/${notTheirs.id}`, { token: staff.token, body: { status: "done" } })).status).toBe(404);
    expect((await call(h, "PATCH", `/tasks/${theirs.id}`, { token: staff.token, body: { status: "done" } })).status).toBe(200);
    expect((await call(h, "GET", "/tasks", { token: mgr.token })).body.total).toBe(3);
  });

  it("staff can't remove a task they can't see: 404, and it stays (Phase 14 review)", async () => {
    const s = await salon();
    const staff = await joinAs(h, s.token, "staff");
    const notTheirs = await task(s.token);
    const r = await call(h, "DELETE", `/tasks/${notTheirs.id}`, { token: staff.token });
    expect(r.status).toBe(404);
    expect((await q("SELECT deleted_at FROM tasks WHERE id = $1", [notTheirs.id]))[0].deleted_at).toBeNull();
    expect((await call(h, "GET", `/tasks/${notTheirs.id}`, { token: s.token })).status).toBe(200);
  });

  it("removing a task hides it", async () => {
    const s = await salon();
    const t = await task(s.token);
    expect((await call(h, "DELETE", `/tasks/${t.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `/tasks/${t.id}`, { token: s.token })).status).toBe(404);
    expect((await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1", [t.id]))[0].action).toBe("task.delete");
  });

  it("another salon gets 404 for every task route; links into another salon are 404", async () => {
    const s = await salon();
    const t = await task(s.token);
    const other = await salon();
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/tasks/${t.id}` },
      { method: "PATCH", url: `/tasks/${t.id}`, body: { title: "x" } },
      { method: "DELETE", url: `/tasks/${t.id}` },
    ]);
    const lead = await call(h, "POST", "/leads", { token: s.token, body: { name: "L" } });
    const r = await call(h, "POST", "/tasks", { token: other.token, body: { title: "x", leadId: lead.body.id } });
    expect(r.status).toBe(404);
    expect((await call(h, "GET", "/tasks", { token: other.token })).body.data).toHaveLength(0);
  });
});
