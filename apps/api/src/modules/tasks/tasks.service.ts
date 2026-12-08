// Tasks (PLAN.md §2K "Tasks: board/list/cards, due dates, assignee, linked client/appointment, auto-created by
// workflows", §5.9 tasks, §6 "CRUD /tasks", §7 "Tasks, team chat: everyone"; Phase 14). Everyone with `tasks.use`
// works with tasks. Who sees which (to be confirmed): owners and managers see every task; everyone else the tasks
// assigned to them or created by them. One assignee, an active member of the salon. `completed_at` is set when a task
// is done and cleared when it is reopened. A new assignee (not the person assigning) gets an in-app notice
// (task_assigned); the worker tells the assignee once when a task's due time passes (task_due).
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { localDate, localToInstant } from "@salon/domain";
import type { TaskCreate, TaskListQuery, TaskPriority, TaskStatus, TaskUpdate, TaskView } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { assertActiveMember, decodeCursor, encodeCursor } from "../leads/leads.service";
import { USER_NOTIFIER, type UserNotifier } from "../leads/notifier";

const notFound = (what = "Task", field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });

const taskInclude = {
  assigneeUser: { select: { id: true, name: true } },
  createdByRel: { select: { id: true, name: true } },
  client: { select: { id: true, firstName: true, lastName: true, deletedAt: true } },
  lead: { select: { id: true, name: true, deletedAt: true } },
} satisfies Prisma.TaskInclude;
type TaskRow = Prisma.TaskGetPayload<{ include: typeof taskInclude }>;

export function presentTask(t: TaskRow): TaskView {
  const client = t.client && !t.client.deletedAt ? t.client : null;
  const lead = t.lead && !t.lead.deletedAt ? t.lead : null;
  return {
    id: t.id,
    title: t.title,
    description: t.description,
    status: t.status as TaskStatus,
    priority: t.priority as TaskPriority,
    dueAt: t.dueAt?.toISOString() ?? null,
    assigneeUserId: t.assigneeUserId,
    assigneeName: t.assigneeUser?.name ?? null,
    clientId: client?.id ?? null,
    clientName: client ? [client.firstName, client.lastName].filter(Boolean).join(" ") : null,
    appointmentId: t.appointmentId,
    leadId: lead?.id ?? null,
    leadName: lead?.name ?? null,
    createdBy: t.createdBy,
    createdByName: t.createdByRel?.name ?? null,
    completedAt: t.completedAt?.toISOString() ?? null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

/**
 * The salon's day around `now` in `tz`, as instants: [start, end). A 23- or 25-hour day across a daylight-saving
 * change is exactly that long. A zone whose clocks skip midnight starts the day at the first wall time that exists.
 */
export function dayBounds(now: number, tz: string): { start: Date; end: Date } {
  const today = localDate(now, tz);
  const next = new Date(Date.parse(`${today}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const startOf = (d: string) => localToInstant(d, 0, tz) ?? localToInstant(d, 60, tz) ?? Date.parse(`${d}T00:00:00Z`);
  return { start: new Date(startOf(today)), end: new Date(startOf(next)) };
}

/** Owners and managers see every task (to be confirmed); others what is theirs. */
export const seesAllTasks = (a: Pick<TenantAuth, "role">) => a.role === "owner" || a.role === "manager";

@Injectable()
export class TasksService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    @Inject(USER_NOTIFIER) private readonly notifier: UserNotifier,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private changed(tenantId: string, id?: string) {
    this.realtime.toTenant(tenantId, "tasks.changed", id ? { id } : {});
    this.realtime.toTenant(tenantId, "activity.changed", {});
  }

  private scope(a: TenantAuth): Prisma.TaskWhereInput {
    return seesAllTasks(a) ? {} : { OR: [{ assigneeUserId: a.userId }, { createdBy: a.userId }] };
  }

  private async task(tx: Tx, a: TenantAuth, id: string, lock = false) {
    if (lock) await tx.$queryRaw`SELECT id FROM tasks WHERE tenant_id = ${a.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const t = await tx.task.findFirst({ where: { AND: [{ tenantId: a.tenantId, id, deletedAt: null }, this.scope(a)] }, include: taskInclude });
    if (!t) throw notFound();
    return t;
  }

  /** Links point into this salon: a foreign or removed id is 404 on its field. */
  private async checkLinks(tx: Tx, tenantId: string, d: { assigneeUserId?: string | null; clientId?: string | null; appointmentId?: string | null; leadId?: string | null }) {
    if (d.assigneeUserId) await assertActiveMember(tx, tenantId, d.assigneeUserId, "assigneeUserId");
    if (d.clientId && !(await tx.client.findFirst({ where: { tenantId, id: d.clientId, deletedAt: null }, select: { id: true } }))) throw notFound("Client", "clientId");
    if (d.appointmentId && !(await tx.appointment.findFirst({ where: { tenantId, id: d.appointmentId, deletedAt: null }, select: { id: true } }))) throw notFound("Appointment", "appointmentId");
    if (d.leadId && !(await tx.lead.findFirst({ where: { tenantId, id: d.leadId, deletedAt: null }, select: { id: true } }))) throw notFound("Lead", "leadId");
  }

  private async assigned(tx: Tx, a: TenantAuth, t: { id: string; title: string }, to: string | null | undefined, before: string | null) {
    if (!to || to === before || to === a.userId) return;
    await this.notifier.notify(tx, { tenantId: a.tenantId, userIds: [to], type: "task_assigned", title: `New task for you: ${t.title}`, link: `/tasks/${t.id}` });
  }

  /** GET /tasks */
  list(a: TenantAuth, f: TaskListQuery) {
    return this.tx(a, async (tx) => {
      const and: Prisma.TaskWhereInput[] = [{ tenantId: a.tenantId, deletedAt: null }, this.scope(a)];
      if (f.mine) and.push({ assigneeUserId: a.userId });
      if (f.assignee) and.push({ assigneeUserId: f.assignee });
      if (f.status) and.push({ status: f.status });
      if (f.priority) and.push({ priority: f.priority });
      if (f.clientId) and.push({ clientId: f.clientId });
      if (f.leadId) and.push({ leadId: f.leadId });
      if (f.q) and.push({ OR: [{ title: { contains: f.q, mode: "insensitive" } }, { description: { contains: f.q, mode: "insensitive" } }] });
      if (f.due) {
        const now = Date.now();
        const tz = (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } })).timezone;
        const day = dayBounds(now, tz);
        if (f.due === "today") and.push({ dueAt: { gte: day.start, lt: day.end } });
        else if (f.due === "overdue") and.push({ dueAt: { lt: new Date(now) }, status: { not: "done" } });
        else if (f.due === "upcoming") and.push({ dueAt: { gte: day.end } });
        else and.push({ dueAt: null });
      }
      const skip = decodeCursor(f.cursor);
      const where = { AND: and };
      const [rows, total] = await Promise.all([
        tx.task.findMany({ where, include: taskInclude, orderBy: [{ dueAt: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }, { id: "asc" }], skip, take: f.limit + 1 }),
        tx.task.count({ where }),
      ]);
      const more = rows.length > f.limit;
      return { data: rows.slice(0, f.limit).map(presentTask), total, next: more ? encodeCursor(skip + f.limit) : null };
    });
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => presentTask(await this.task(tx, a, id)));
  }

  async create(a: TenantAuth, d: TaskCreate) {
    const out = await this.tx(a, async (tx) => {
      const assignee = d.assigneeUserId === undefined ? a.userId : d.assigneeUserId;
      await this.checkLinks(tx, a.tenantId, { ...d, assigneeUserId: assignee });
      const t = await tx.task.create({
        data: {
          tenantId: a.tenantId,
          title: d.title,
          description: d.description ?? null,
          status: d.status,
          priority: d.priority,
          dueAt: d.dueAt ? new Date(d.dueAt) : null,
          assigneeUserId: assignee,
          clientId: d.clientId ?? null,
          appointmentId: d.appointmentId ?? null,
          leadId: d.leadId ?? null,
          createdBy: a.userId,
          completedAt: d.status === "done" ? new Date() : null,
        },
        include: taskInclude,
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "task.create", entity: "task", entityId: t.id, ip: a.ip, diff: { title: t.title, status: t.status, priority: t.priority } });
      await this.assigned(tx, a, t, assignee, null);
      return presentTask(t);
    });
    this.changed(a.tenantId, out.id);
    return out;
  }

  async update(a: TenantAuth, id: string, d: TaskUpdate) {
    const out = await this.tx(a, async (tx) => {
      const before = await this.task(tx, a, id, true);
      await this.checkLinks(tx, a.tenantId, d);
      const statusChange = d.status !== undefined && d.status !== before.status;
      const t = await tx.task.update({
        where: { id: before.id },
        data: {
          ...(d.title !== undefined ? { title: d.title } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.status !== undefined ? { status: d.status } : {}),
          ...(d.priority !== undefined ? { priority: d.priority } : {}),
          ...(d.dueAt !== undefined ? { dueAt: d.dueAt ? new Date(d.dueAt) : null } : {}),
          ...(d.assigneeUserId !== undefined ? { assigneeUserId: d.assigneeUserId } : {}),
          ...(d.clientId !== undefined ? { clientId: d.clientId } : {}),
          ...(d.appointmentId !== undefined ? { appointmentId: d.appointmentId } : {}),
          ...(d.leadId !== undefined ? { leadId: d.leadId } : {}),
          ...(statusChange ? { completedAt: d.status === "done" ? new Date() : null } : {}),
        },
        include: taskInclude,
      });
      const action = statusChange && d.status === "done" ? "task.complete" : statusChange && before.status === "done" ? "task.reopen" : "task.update";
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action,
        entity: "task",
        entityId: t.id,
        ip: a.ip,
        diff: { title: t.title, fields: Object.keys(d).filter((k) => (d as Record<string, unknown>)[k] !== undefined), ...(statusChange ? { from: before.status, to: t.status } : {}) },
      });
      await this.assigned(tx, a, t, d.assigneeUserId, before.assigneeUserId);
      return presentTask(t);
    });
    this.changed(a.tenantId, id);
    return out;
  }

  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const t = await this.task(tx, a, id, true);
      await tx.task.update({ where: { id: t.id }, data: { deletedAt: new Date() } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "task.delete", entity: "task", entityId: t.id, ip: a.ip, diff: { title: t.title } });
    });
    this.changed(a.tenantId, id);
  }
}

