import { z } from "zod";
import { optionalText } from "./onboarding";
import { dateSchema } from "./setup";

/** Appointments and availability (PLAN.md §7 "Calendar" / "Appointments", §8). */

const uuid = (what: string) => z.string().uuid(`Unknown ${what}`);

/** "a,b,c" in a query string, or the same ids repeated. In the order the services are done. */
const idList = (what: string) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean))
    .pipe(
      z
        .array(uuid(what))
        .min(1, `Pick at least one ${what}`)
        .max(10, "At most 10 services in one booking"),
    );

/** GET /availability?serviceIds=a,b&staffId=any&date=2026-12-10&branchId=x */
export const availabilityQuerySchema = z.object({
  serviceIds: idList("service"),
  /** A staff member, or "any" (the default): anyone who does every service. */
  staffId: z.union([z.literal("any"), uuid("staff member")]).default("any"),
  date: dateSchema,
  /** Defaults to the salon's main branch. */
  branchId: uuid("branch").optional(),
});
export type AvailabilityQuery = z.infer<typeof availabilityQuerySchema>;

/** Repeat a booking (PLAN.md §C): every N weeks or months, so many times in all, up to two years ahead. */
export const repeatSchema = z
  .object({
    every: z.number().int().min(1, "At least 1").max(12, "At most every 12"),
    unit: z.enum(["week", "month"]),
    count: z.number().int().min(2, "At least 2 times").max(52, "At most 52 times"),
  })
  .refine((r) => r.every * (r.count - 1) <= (r.unit === "week" ? 104 : 24), {
    message: "A series can reach at most two years ahead",
    path: ["count"],
  });
export type RepeatInput = z.infer<typeof repeatSchema>;

/** Where a booking came from (the database's booking_source). */
export const APPOINTMENT_SOURCES = [
  "online",
  "walk_in",
  "phone",
  "staff",
  "widget",
  "whatsapp",
  "voice",
] as const;

/** POST /appointments: book a chain of services from one start time (a slot from /availability). */
export const appointmentCreateSchema = z.object({
  branchId: uuid("branch").optional(),
  clientId: uuid("client").nullable().optional(),
  serviceIds: z
    .array(uuid("service"))
    .min(1, "Pick at least one service")
    .max(10, "At most 10 services in one booking"),
  /** A staff member, or null / "any" for whoever is free (the least busy that day). */
  staffId: z
    .union([z.literal("any"), uuid("staff member")])
    .nullable()
    .optional(),
  /** The slot's instant, as /availability returned it. */
  startsAt: z.string().datetime({ offset: true, message: "Pick a time" }),
  notes: optionalText(2000),
  internalNotes: optionalText(2000),
  source: z.enum(APPOINTMENT_SOURCES).optional(),
  /** Book the same time again: occurrences that aren't free are skipped and listed in the answer. */
  repeat: repeatSchema.optional(),
});
export type AppointmentCreate = z.infer<typeof appointmentCreateSchema>;

/** GET /calendar?from=…&to=…: appointments overlapping [from, to) at one branch, at most 42 days at a time. */
export const CALENDAR_MAX_DAYS = 42;
export const calendarQuerySchema = z
  .object({
    from: z.string().datetime({ offset: true, message: "Use an ISO date-time" }),
    to: z.string().datetime({ offset: true, message: "Use an ISO date-time" }),
    branchId: uuid("branch").optional(),
    /** Only these stylists' columns ("a,b" or repeated). */
    staffIds: z
      .union([z.string(), z.array(z.string())])
      .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean))
      .pipe(z.array(uuid("staff member")).max(100))
      .optional(),
    /** Cancelled and no-show appointments are hidden unless asked for. */
    includeCancelled: z
      .enum(["true", "false"])
      .transform((v) => v === "true")
      .optional(),
  })
  .superRefine((v, ctx) => {
    const span = Date.parse(v.to) - Date.parse(v.from);
    if (span <= 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: "Must be after the start",
      });
    else if (span > CALENDAR_MAX_DAYS * 86_400_000)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: `At most ${CALENDAR_MAX_DAYS} days at a time`,
      });
  });
export type CalendarQuery = z.infer<typeof calendarQuerySchema>;

/**
 * The status flow (PLAN.md §6): pending → confirmed → checked-in → in-progress → completed, or cancelled / no-show.
 * Steps may be skipped forward (a salon can mark a booking completed without checking it in), never taken back;
 * completed, cancelled and no-show are final. A no-show can only be recorded once the start time has passed.
 */
export const STATUS_ACTIONS = {
  confirm: { to: "confirmed", from: ["pending"] },
  "check-in": { to: "checked_in", from: ["pending", "confirmed"] },
  start: { to: "in_progress", from: ["pending", "confirmed", "checked_in"] },
  complete: { to: "completed", from: ["pending", "confirmed", "checked_in", "in_progress"] },
  cancel: { to: "cancelled", from: ["pending", "confirmed", "checked_in"] },
  "no-show": { to: "no_show", from: ["pending", "confirmed"] },
} as const;
export type StatusAction = keyof typeof STATUS_ACTIONS;
export const STATUS_ACTION_NAMES = Object.keys(STATUS_ACTIONS) as StatusAction[];

/** POST /appointments/:id/{action}: cancelling may carry a reason, and in a series may take the later ones too. */
export const statusActionSchema = z
  .object({
    reason: optionalText(500),
    /** "following": this appointment and the later ones in its series (cancel only). */
    scope: z.enum(["one", "following"]).default("one"),
  })
  .default({ scope: "one" });
export type StatusActionBody = z.infer<typeof statusActionSchema>;

/**
 * PATCH /appointments/:id/move: drag to another time, drop on another stylist, or stretch the end (PLAN.md §C
 * "Drag and drop to move or reassign, resize to change duration"). Every service in the appointment keeps its place
 * relative to the first one.
 */
export const appointmentMoveSchema = z
  .object({
    /** The new start of the whole appointment. */
    startsAt: z.string().datetime({ offset: true, message: "Pick a time" }),
    /** The stylist the moved services go to. */
    staffId: uuid("staff member").optional(),
    /** Whose services move to `staffId`; needed only when more than one stylist shares the appointment. */
    fromStaffId: uuid("staff member").optional(),
    /** The new end of the whole appointment: the last service gets longer or shorter. */
    endsAt: z.string().datetime({ offset: true, message: "Pick an end time" }).optional(),
    /** Book it even outside the stylist's hours, on their time off or on a closed day (never over another booking). */
    force: z.boolean().default(false),
  })
  .refine((d) => !d.endsAt || Date.parse(d.endsAt) > Date.parse(d.startsAt), {
    message: "The end must be after the start",
    path: ["endsAt"],
  })
  .refine((d) => !d.endsAt || Date.parse(d.endsAt) - Date.parse(d.startsAt) <= 24 * 3_600_000, {
    message: "An appointment can't be longer than a day",
    path: ["endsAt"],
  });
export type AppointmentMove = z.infer<typeof appointmentMoveSchema>;

/**
 * Group classes (PLAN.md §5 class_sessions / class_attendees, §7 CRUD /classes): a stylist runs a group service at a
 * set time for up to `capacity` clients. The class takes the stylist's time; each client who joins gets their own
 * appointment, counted against the class's capacity (not the overlap constraint).
 */
export const classCreateSchema = z.object({
  serviceId: uuid("service"),
  staffId: uuid("staff member"),
  startsAt: z.string().datetime({ offset: true, message: "Pick a time" }),
  /** Defaults to the service's capacity; never more. */
  capacity: z.number().int().min(2, "At least 2 places").max(500, "At most 500 places").optional(),
  /** Run it outside the stylist's hours, on their time off or on a closed day (never over another booking). */
  force: z.boolean().default(false),
});
export type ClassCreate = z.infer<typeof classCreateSchema>;

export const classUpdateSchema = z.object({
  capacity: z.number().int().min(2, "At least 2 places").max(500, "At most 500 places"),
});
export type ClassUpdate = z.infer<typeof classUpdateSchema>;

export const classQuerySchema = z
  .object({
    from: z.string().datetime({ offset: true, message: "Use an ISO date-time" }),
    to: z.string().datetime({ offset: true, message: "Use an ISO date-time" }),
    branchId: uuid("branch").optional(),
  })
  .superRefine((q, ctx) => {
    const span = Date.parse(q.to) - Date.parse(q.from);
    if (span <= 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: "The end must be after the start",
      });
    else if (span > CALENDAR_MAX_DAYS * 86_400_000)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: `At most ${CALENDAR_MAX_DAYS} days at a time`,
      });
  });
export type ClassQuery = z.infer<typeof classQuerySchema>;

export const classAttendeeSchema = z.object({ clientId: uuid("client") });
export type ClassAttendeeCreate = z.infer<typeof classAttendeeSchema>;

/**
 * The waitlist (PLAN.md §5 waitlist, §7 CRUD /waitlist): a client who wants a service on some days, at a time of day,
 * with one stylist or anyone. When time frees up the first client waiting (oldest first) who fits is offered it.
 */
export const WAITLIST_TIMES = ["any", "morning", "afternoon", "evening"] as const;
export const WAITLIST_STATUSES = ["waiting", "offered", "booked", "expired", "cancelled"] as const;
export const WAITLIST_MAX_DAYS = 31;
/** How long an offer is held before it goes to the next client. */
export const WAITLIST_OFFER_HOURS = 2;

export const waitlistDays = <T extends { dateFrom?: string; dateTo?: string }>(
  v: T,
  ctx: z.RefinementCtx,
) => {
  if (!v.dateFrom || !v.dateTo) return;
  const span = (Date.parse(v.dateTo) - Date.parse(v.dateFrom)) / 86_400_000;
  if (span < 0)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["dateTo"],
      message: "Must be on or after the first day",
    });
  else if (span >= WAITLIST_MAX_DAYS)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["dateTo"],
      message: `At most ${WAITLIST_MAX_DAYS} days`,
    });
};

export const waitlistCreateSchema = z
  .object({
    clientId: uuid("client"),
    serviceId: uuid("service"),
    /** One stylist, or null / "any" for whoever is free. */
    staffId: z
      .union([z.literal("any"), uuid("staff member")])
      .nullable()
      .optional(),
    branchId: uuid("branch").optional(),
    dateFrom: dateSchema,
    dateTo: dateSchema,
    timePref: z.enum(WAITLIST_TIMES).default("any"),
    notes: optionalText(500),
  })
  .superRefine(waitlistDays);
export type WaitlistCreate = z.infer<typeof waitlistCreateSchema>;

export const waitlistUpdateSchema = z
  .object({
    staffId: z
      .union([z.literal("any"), uuid("staff member")])
      .nullable()
      .optional(),
    dateFrom: dateSchema.optional(),
    dateTo: dateSchema.optional(),
    timePref: z.enum(WAITLIST_TIMES).optional(),
    notes: optionalText(500),
  })
  .superRefine(waitlistDays);
export type WaitlistUpdate = z.infer<typeof waitlistUpdateSchema>;

export const waitlistQuerySchema = z.object({
  /** "waiting,offered" or repeated; the default is the open ones. */
  status: z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.enum(WAITLIST_STATUSES)).min(1))
    .optional(),
  branchId: uuid("branch").optional(),
  clientId: uuid("client").optional(),
});
export type WaitlistQuery = z.infer<typeof waitlistQuerySchema>;

/**
 * The walk-in queue (PLAN.md §C, §5 walk_in_queue, §7 CRUD /walk-ins): people who came in without a booking, in the
 * order they arrived, for one branch and one day.
 */
export const WALK_IN_STATUSES = ["waiting", "serving", "done", "left"] as const;

export const walkInCreateSchema = z
  .object({
    /** An existing client, or just a name (and a phone) for someone new. */
    clientId: uuid("client").optional(),
    name: z.string().trim().max(120, "At most 120 characters").optional(),
    phone: optionalText(30),
    serviceId: uuid("service").optional(),
    staffId: uuid("staff member").optional(),
    branchId: uuid("branch").optional(),
    notes: optionalText(500),
  })
  .refine((v) => v.clientId || (v.name && v.name.length > 0), {
    message: "Pick a client or type a name",
    path: ["name"],
  });
export type WalkInCreate = z.infer<typeof walkInCreateSchema>;

export const walkInUpdateSchema = z.object({
  name: z.string().trim().min(1, "Type a name").max(120, "At most 120 characters").optional(),
  phone: optionalText(30),
  serviceId: uuid("service").nullable().optional(),
  staffId: uuid("staff member").nullable().optional(),
  notes: optionalText(500),
  /** Move to this place in the waiting line (1 = next). */
  position: z.number().int().min(1, "At least 1").max(500).optional(),
});
export type WalkInUpdate = z.infer<typeof walkInUpdateSchema>;

/** Start serving: the stylist (or whoever does the service and is free now) and the service, if not chosen yet. */
export const walkInServeSchema = z.object({
  staffId: uuid("staff member").optional(),
  serviceId: uuid("service").optional(),
});
export type WalkInServe = z.infer<typeof walkInServeSchema>;

export const walkInQuerySchema = z.object({
  branchId: uuid("branch").optional(),
  /** Also the ones served or gone today. */
  all: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});
export type WalkInQuery = z.infer<typeof walkInQuerySchema>;
