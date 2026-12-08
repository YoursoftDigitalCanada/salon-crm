// The task-due scan (Phase 14, PLAN.md §2K tasks; §9 style, as the voice scans): every minute, the tasks whose due
// time passed in the last day, not done, with an assignee, get one in-app notice for their assignee (task_due). The
// notice row (task_due_notices, unique per task and due time) is the dedupe: two scans, or two workers, tell once; a
// task given a new due time can be told again when that one passes, and a task given to someone else tells them
// (the notice is per task, due time and assignee). Reopened with the same due time and assignee: silent (intended). Ids come from app_tasks_due (SECURITY DEFINER,
// ids only); each salon's tasks are then read and marked under its own RLS context.
import { type PrismaClient, withTenant } from "@salon/db";
import type { RelayMessage } from "@salon/shared";
import { notifyUsers } from "./notify";

/** Tasks that fell due longer ago than this are not told about (a newly deployed or stopped scan). */
export const TASK_DUE_WINDOW = "24 hours";
const BATCH = 500;

export interface TaskDueResult {
  notified: number;
  skipped: number;
}

export async function scanTasksDue(prisma: PrismaClient, now = new Date(), publish?: (m: RelayMessage) => Promise<void>): Promise<TaskDueResult> {
  const rows = await prisma.$queryRaw<Array<{ tenant_id: string; task_id: string }>>`SELECT * FROM app_tasks_due(${now}, ${TASK_DUE_WINDOW}::interval, ${BATCH})`;
  const byTenant = new Map<string, string[]>();
  for (const r of rows) byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r.task_id]);
  let notified = 0;
  let skipped = 0;
  for (const [tenantId, ids] of byTenant) {
    const n = await withTenant(prisma, tenantId, async (tx) => {
      let told = 0;
      const tasks = await tx.task.findMany({ where: { tenantId, id: { in: ids }, deletedAt: null, status: { not: "done" }, assigneeUserId: { not: null }, dueAt: { lte: now } } });
      for (const t of tasks) {
        const mark = await tx.taskDueNotice.createMany({ data: [{ tenantId, taskId: t.id, dueAt: t.dueAt!, assigneeUserId: t.assigneeUserId! }], skipDuplicates: true });
        if (!mark.count) continue;
        const r = await notifyUsers(tx, { tenantId, userIds: [t.assigneeUserId!], type: "task_due", title: `Task due: ${t.title}`, link: `/tasks/${t.id}` });
        told += r.userIds.length ? 1 : 0;
      }
      return { told, seen: tasks.length };
    });
    notified += n.told;
    skipped += ids.length - n.told;
    if (n.told) await publish?.({ tenantId, event: "tasks.changed" });
  }
  return { notified, skipped };
}
