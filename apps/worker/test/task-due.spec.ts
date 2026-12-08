// Phase 14 task-due scan on a real Postgres: a task whose due time passed (in the last day), not done, with an
// assignee, gets one task_due notice for the assignee, however many scans (or workers) see it; a new due time can be
// told again, and so can a new assignee; done, unassigned, removed, future and long-past tasks are not told.
import { randomUUID } from "node:crypto";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { scanTasksDue } from "../src/leads/task-due";

let admin: PrismaClient;
let app: PrismaClient;
let owner: string;
const tenantId = DEMO.urban.id;
const H = 3_600_000;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  owner = (await admin.user.findUniqueOrThrow({ where: { email: DEMO.users.urbanOwner } })).id;
});
afterAll(async () => {
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});

async function task(over: Record<string, unknown> = {}) {
  return admin.task.create({ data: { tenantId, title: `Due ${randomUUID().slice(0, 6)}`, status: "todo", dueAt: new Date(Date.now() - H), assigneeUserId: owner, ...over } });
}
const told = (taskId: string) => admin.inAppNotification.count({ where: { tenantId, userId: owner, type: "task_due", link: `/tasks/${taskId}` } });

describe("scanTasksDue", () => {
  it("tells the assignee once, however many scans run one after another", async () => {
    const t = await task();
    const published: unknown[] = [];
    await scanTasksDue(app, new Date(), async (m) => void published.push(m));
    await scanTasksDue(app);
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(1);
    expect(await admin.taskDueNotice.count({ where: { taskId: t.id } })).toBe(1);
    expect(published).toContainEqual({ tenantId, event: "tasks.changed" });
  });

  it("tells the assignee once when every scan runs at once against fresh due tasks (Phase 14 review)", async () => {
    const fresh = await Promise.all([task(), task(), task()]);
    // No scan has seen these yet: all five start together, in one Promise.all.
    await Promise.all([scanTasksDue(app), scanTasksDue(app), scanTasksDue(app), scanTasksDue(app), scanTasksDue(app)]);
    for (const t of fresh) {
      expect(await told(t.id)).toBe(1);
      expect(await admin.taskDueNotice.count({ where: { taskId: t.id } })).toBe(1);
    }
  });

  it("a task given to someone else tells the new assignee; reopened with the same due time and assignee stays silent", async () => {
    const other = (await admin.user.findUniqueOrThrow({ where: { email: DEMO.users.multi } })).id;
    const t = await task();
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(1);
    await admin.task.update({ where: { id: t.id }, data: { assigneeUserId: other } });
    await scanTasksDue(app);
    expect(await admin.inAppNotification.count({ where: { tenantId, userId: other, type: "task_due", link: `/tasks/${t.id}` } })).toBe(1);
    // Back to the owner, same due time: the owner was already told for it (intended: no repeat).
    await admin.task.update({ where: { id: t.id }, data: { assigneeUserId: owner, status: "done" } });
    await admin.task.update({ where: { id: t.id }, data: { status: "todo" } });
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(1);
  });

  it("a new due time is told again when it passes", async () => {
    const t = await task();
    await scanTasksDue(app);
    await admin.task.update({ where: { id: t.id }, data: { dueAt: new Date(Date.now() - 60_000) } });
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(2);
  });

  it("not done, unassigned, removed, future or long-past tasks", async () => {
    const done = await task({ status: "done" });
    const nobody = await task({ assigneeUserId: null });
    const gone = await task({ deletedAt: new Date() });
    const later = await task({ dueAt: new Date(Date.now() + H) });
    const old = await task({ dueAt: new Date(Date.now() - 3 * 24 * H) });
    await scanTasksDue(app);
    for (const t of [done, nobody, gone, later, old]) expect(await told(t.id)).toBe(0);
  });

  it("a scan at a later time tells a task that has since fallen due", async () => {
    const t = await task({ dueAt: new Date(Date.now() + H) });
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(0);
    await scanTasksDue(app, new Date(Date.now() + 2 * H));
    expect(await told(t.id)).toBe(1);
  });
});
