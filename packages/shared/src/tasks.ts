import { z } from "zod";
import { optionalText } from "./onboarding";

/**
 * Tasks (PLAN.md §2K "Tasks: board/list/cards, due dates, assignee, linked client/appointment", §5.9 tasks, §6
 * "CRUD /tasks"; Phase 14). The theme's columns are To do / In progress / In review / Done: "In progress" is `doing`,
 * "In review" is dropped (§5.9 has todo|doing|done). Its priority "medium" is `normal`; `urgent` shows too.
 */
export const TASK_STATUSES = ["todo", "doing", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 4000;

const uuid = (msg: string) => z.string().uuid(msg);
const when = z.string().datetime({ offset: true, message: "Use an ISO date-time" });

export const taskCreateSchema = z.object({
  title: z.string().trim().min(1, "Enter a title").max(TASK_TITLE_MAX, `At most ${TASK_TITLE_MAX} characters`),
  description: optionalText(TASK_DESCRIPTION_MAX),
  status: z.enum(TASK_STATUSES).default("todo"),
  priority: z.enum(TASK_PRIORITIES).default("normal"),
  dueAt: when.nullable().optional(),
  /** Defaults to the person creating it. null: nobody yet. */
  assigneeUserId: uuid("Unknown team member").nullable().optional(),
  clientId: uuid("Unknown client").nullable().optional(),
  appointmentId: uuid("Unknown appointment").nullable().optional(),
  leadId: uuid("Unknown lead").nullable().optional(),
});
export type TaskCreate = z.infer<typeof taskCreateSchema>;

export const taskUpdateSchema = z
  .object({
    title: z.string().trim().min(1, "Enter a title").max(TASK_TITLE_MAX, `At most ${TASK_TITLE_MAX} characters`).optional(),
    description: optionalText(TASK_DESCRIPTION_MAX),
    status: z.enum(TASK_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    dueAt: when.nullable().optional(),
    assigneeUserId: uuid("Unknown team member").nullable().optional(),
    clientId: uuid("Unknown client").nullable().optional(),
    appointmentId: uuid("Unknown appointment").nullable().optional(),
    leadId: uuid("Unknown lead").nullable().optional(),
  })
  .refine((d) => Object.values(d).some((v) => v !== undefined), { message: "Nothing to change" });
export type TaskUpdate = z.infer<typeof taskUpdateSchema>;

/** GET /tasks */
export const taskListSchema = z.object({
  /** "true": assigned to me. */
  mine: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  status: z.enum(TASK_STATUSES).optional(),
  /** today: due today in the salon's time zone; overdue: due before now and not done; upcoming: due after today. */
  due: z.enum(["today", "overdue", "upcoming", "none"]).optional(),
  assignee: uuid("Unknown team member").optional(),
  clientId: uuid("Unknown client").optional(),
  leadId: uuid("Unknown lead").optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  q: z.string().trim().max(100).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type TaskListQuery = z.infer<typeof taskListSchema>;

export interface TaskView {
  id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  dueAt: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  clientId: string | null;
  clientName: string | null;
  appointmentId: string | null;
  leadId: string | null;
  leadName: string | null;
  createdBy: string | null;
  createdByName: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The worker's queue for the task-due scan (scheduled; no salon in the job: it finds the salons). */
export const TASKS_QUEUE = "tasks";
export type TaskJob = { kind: "task_due" };
