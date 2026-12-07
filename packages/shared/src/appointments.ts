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
});
export type AppointmentCreate = z.infer<typeof appointmentCreateSchema>;
