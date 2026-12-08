// The salon's tools for the WhatsApp bot (PLAN.md §2I "Book via WhatsApp, AI conversational", §2B gap 1; review log
// #62): services and prices, free times, book, the client's own bookings, cancel one, the salon's details, and hand
// the chat to a person. Each runs through a SalonPort that the API builds for ONE salon and ONE client (their number):
// no tool takes a salon or client id, so the bot of salon B can never read or book into salon A (acceptance #22), and
// a client only ever sees and cancels their own bookings.
import { z } from "zod";
import { objectSchema, type ToolDefinition, type ToolResult } from "./registry";

export interface PortService {
  id: string;
  name: string;
  durationMin: number;
  price: string;
  staff: { id: string; name: string }[];
}

export interface PortBooking {
  ref: string;
  when: string;
  services: string;
  staff: string | null;
  manageUrl: string;
}

/** What the API does for the bot, already scoped to one salon and one client. Errors are thrown as Error(message). */
export interface SalonPort {
  services(): Promise<{ currency: string; allowAnyStaff: boolean; services: PortService[] }>;
  /** Free start times on one day (YYYY-MM-DD, the salon's time zone) for these services, with one person or anyone. */
  times(d: { serviceIds: string[]; staffId: string | "any"; date: string }): Promise<{ date: string; times: { startsAt: string; time: string }[] }>;
  /**
   * `person`: who the booking is for when several people share the number (a first name from the household), or a new
   * person's name with `newPerson` (added to the household). Phase 17, acceptance #24.
   */
  book(d: { serviceIds: string[]; staffId: string | "any"; startsAt: string; name?: string; person?: string; newPerson?: boolean }): Promise<PortBooking & { depositUrl?: string | null; depositAmount?: string | null; status: string; person?: string | null }>;
  bookings(): Promise<PortBooking[]>;
  cancel(ref: string): Promise<{ result: "cancelled" | "already_cancelled" | "too_late" | "not_found" }>;
  info(): Promise<Record<string, unknown>>;
  handoff(reason: string): Promise<void>;
}

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD");

const ok = (message: string, data?: unknown): ToolResult => ({ success: true, message, data });
const no = (message: string, data?: unknown): ToolResult => ({ success: false, message, data });
const errText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

export function salonTools(port: SalonPort): ToolDefinition<any, unknown>[] { // eslint-disable-line @typescript-eslint/no-explicit-any -- each tool has its own input type
  const list: ToolDefinition<Record<string, never>> = {
    name: "list_services",
    description: "The salon's services that can be booked, with duration, price and who does each. Use it to answer prices and to find service and staff ids before checking times or booking.",
    schema: z.object({}).strict(),
    jsonSchema: objectSchema({}, []),
    async execute() {
      const s = await port.services();
      return ok(`${s.services.length} services`, { currency: s.currency, anyone_allowed: s.allowAnyStaff, services: s.services.map((x) => ({ id: x.id, name: x.name, minutes: x.durationMin, price: x.price, staff: x.staff })) });
    },
  };
  const times: ToolDefinition<{ service_ids: string[]; staff_id: string; date: string }> = {
    name: "check_availability",
    description: "Free start times on one day for one or more services, with one staff member or \"any\" (when the salon allows anyone). Dates are in the salon's time zone.",
    schema: z.object({ service_ids: z.array(uuid).min(1).max(5), staff_id: z.union([uuid, z.literal("any")]), date: day }).strict(),
    jsonSchema: objectSchema(
      {
        service_ids: { type: "array", items: { type: "string" }, description: "Service ids from list_services, 1 to 5." },
        staff_id: { type: "string", description: "A staff id from list_services, or \"any\"." },
        date: { type: "string", description: "The day, YYYY-MM-DD, in the salon's time zone." },
      },
      ["service_ids", "staff_id", "date"],
    ),
    async execute(i) {
      try {
        const r = await port.times({ serviceIds: i.service_ids, staffId: i.staff_id, date: i.date });
        return r.times.length ? ok(`${r.times.length} free times on ${r.date}`, { date: r.date, times: r.times.slice(0, 40).map((t) => ({ starts_at: t.startsAt, time: t.time })) }) : ok(`No free times on ${r.date}`, { date: r.date, times: [] });
      } catch (e) {
        return no(errText(e));
      }
    },
  };
  const book: ToolDefinition<{ service_ids: string[]; staff_id: string; starts_at: string; name?: string; person?: string; new_person?: boolean }> = {
    name: "book_appointment",
    description:
      "Book the client in. Only after check_availability gave this exact starts_at and the client said yes to the services, person, day and time. Give the client's name only when they are new and told you. When several people share the number, `person` says who it is for.",
    schema: z
      .object({ service_ids: z.array(uuid).min(1).max(5), staff_id: z.union([uuid, z.literal("any")]), starts_at: z.string().datetime({ offset: true }), name: z.string().trim().min(1).max(80).optional(), person: z.string().trim().min(1).max(80).optional(), new_person: z.boolean().optional() })
      .strict(),
    jsonSchema: objectSchema(
      {
        service_ids: { type: "array", items: { type: "string" }, description: "Service ids from list_services." },
        staff_id: { type: "string", description: "The staff id, or \"any\"." },
        starts_at: { type: "string", description: "starts_at exactly as check_availability returned it." },
        name: { type: "string", description: "The client's name, for a new client only." },
        person: { type: "string", description: "Who the booking is for when several people share this phone number: their first name; for someone new, their full name with new_person." },
        new_person: { type: "boolean", description: "true only when the client confirmed the booking is for someone new on this number." },
      },
      ["service_ids", "staff_id", "starts_at"],
    ),
    async execute(i) {
      try {
        const r = await port.book({ serviceIds: i.service_ids, staffId: i.staff_id, startsAt: i.starts_at, name: i.name, person: i.person, newPerson: i.new_person });
        return ok(`Booked ${r.ref}`, { ref: r.ref, status: r.status, when: r.when, services: r.services, staff: r.staff, manage_link: r.manageUrl, deposit_link: r.depositUrl ?? null, deposit_amount: r.depositAmount ?? null, ...(r.person ? { for: r.person } : {}) });
      } catch (e) {
        return no(errText(e));
      }
    },
  };
  const mine: ToolDefinition<Record<string, never>> = {
    name: "my_appointments",
    description: "The client's own upcoming bookings (up to 5), each with its reference and a link to change or cancel it.",
    schema: z.object({}).strict(),
    jsonSchema: objectSchema({}, []),
    async execute() {
      const b = await port.bookings();
      return ok(b.length ? `${b.length} upcoming` : "No upcoming bookings", { bookings: b.map((x) => ({ ref: x.ref, when: x.when, services: x.services, staff: x.staff, manage_link: x.manageUrl })) });
    },
  };
  const cancel: ToolDefinition<{ ref: string }> = {
    name: "cancel_appointment",
    description: "Cancel one of the client's own upcoming bookings by its reference, after the client confirmed. The salon's cancellation window applies. To move a booking, give its manage link instead.",
    schema: z.object({ ref: z.string().trim().min(3).max(20) }).strict(),
    jsonSchema: objectSchema({ ref: { type: "string", description: "The booking reference from my_appointments." } }, ["ref"]),
    async execute(i) {
      const r = await port.cancel(i.ref.toUpperCase());
      const words = { cancelled: "Cancelled", already_cancelled: "It was already cancelled", too_late: "Too late to cancel online: the salon's window has passed", not_found: "No upcoming booking of this client has that reference" };
      return r.result === "cancelled" ? ok(words.cancelled) : no(words[r.result], { result: r.result });
    },
  };
  const info: ToolDefinition<Record<string, never>> = {
    name: "salon_info",
    description: "The salon's name, address, map link, phone, opening hours, booking page and rules (cancellation window, deposits).",
    schema: z.object({}).strict(),
    jsonSchema: objectSchema({}, []),
    async execute() {
      return ok("Salon details", await port.info());
    },
  };
  const human: ToolDefinition<{ reason: string }> = {
    name: "talk_to_human",
    description: "Hand the chat to the salon's team: when the client asks for a person, is upset or complaining, or asks something the tools can't answer. The bot then stays quiet in this chat.",
    schema: z.object({ reason: z.string().trim().min(1).max(200) }).strict(),
    jsonSchema: objectSchema({ reason: { type: "string", description: "Why, in a few words, for the team." } }, ["reason"]),
    async execute(i) {
      await port.handoff(i.reason);
      return ok("The team has the chat now. Tell the client someone will reply here soon.");
    },
  };
  return [list, times, book, mine, cancel, info, human];
}
