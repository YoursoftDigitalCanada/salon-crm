// The salon's tools for the voice agent (PLAN.md §2B gap 1 and 2, §2O; review log #74, step 1). The voice agent
// books like the WhatsApp bot does (list_services, check_availability, book_appointment, my_appointments,
// cancel_appointment, salon_info: the same tools and code, salon-tools.ts) and adds what a phone call needs:
// find_client (who is calling, by caller ID), reschedule_appointment, confirm_appointment, add_to_waitlist,
// record_feedback, send_whatsapp (one of the salon's own links, never free text), take_message (a task for the team),
// transfer_call (to the salon's transfer number) and end_call. Each runs through a CallPort that the voice service
// builds for ONE salon and ONE caller (the number that called, or was called): no tool takes a salon or client id, so
// a call to salon B can never read or book into salon A (acceptance #22), and a caller only reaches their own bookings.
// end_call's wording and its rule (finish only when the caller needs nothing else; the platform says one closing
// sentence before hanging up) are copied from ai-agent-platform's realtime.gateway.ts (`endCallTool`). search_knowledge
// (the salon's knowledge base: services, prices, hours, policies, FAQs) is the agent's own, knowledge-tool.ts.
import { z } from "zod";
import { type KnowledgePort, knowledgeTool } from "./knowledge-tool";
import { objectSchema, type ToolDefinition, type ToolResult } from "./registry";
import { type SalonPort, salonTools } from "./salon-tools";

/** What the voice service does for the agent, scoped to one salon and one caller. Errors are thrown as Error(message). */
export interface CallPort extends Omit<SalonPort, "handoff">, Partial<KnowledgePort> {
  /** The caller as a client of this salon, by caller ID; null when the number is unknown or hidden. */
  caller(): Promise<
    | ({ firstName: string; lastName: string | null; visits: number; lastVisit: string | null; lastServices: string | null; lastStaff: string | null; upcoming: number } & {
        /** Several clients share the number (a family, acceptance #24): their first names; then no one's details are given. */
        household?: string[];
      })
    | null
  >;
  /** Move one of the caller's own bookings to a time check_availability gave. */
  reschedule(d: { ref: string; startsAt: string }): Promise<{ result: "moved" | "taken" | "too_late" | "not_found"; when?: string; manageUrl?: string }>;
  /** The caller confirms they're coming. */
  confirm(ref: string): Promise<{ result: "confirmed" | "already_confirmed" | "not_found" }>;
  /** The caller's wish for a time that is full: the salon offers it if a place frees up. */
  waitlist(d: { serviceIds: string[]; staffId: string | "any"; date: string; from?: string; to?: string; name?: string }): Promise<{ ref: string }>;
  /** How the visit went (1 to 5, and words); a low rating also makes a task for the manager. */
  feedback(d: { rating: number; comment?: string; ref?: string }): Promise<{ saved: boolean; followUp: boolean }>;
  /** Sends the caller one of the salon's links on WhatsApp (or a text when WhatsApp can't). */
  sendLink(d: { kind: SendKind; ref?: string }): Promise<{ sent: boolean; channel: "whatsapp" | "sms" | null; reason?: string }>;
  /** A message for the team, as a task; `callback`: the caller wants a call back. */
  takeMessage(d: { message: string; callback: boolean; name?: string }): Promise<{ taskId: string }>;
  /** Puts the caller through to the salon's transfer number; refused when none is set or outside its hours. */
  transfer(reason: string): Promise<{ result: "transferring" | "no_number" | "closed"; to?: string }>;
  /** The agent finished: the voice service says one closing sentence and hangs up. */
  end(reason: string): Promise<void>;
}

export const SEND_KINDS = ["booking_link", "manage_link", "deposit_link", "location"] as const;
export type SendKind = (typeof SEND_KINDS)[number];

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD");
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a time as HH:MM");
const ref = z.string().trim().min(3).max(20);

const ok = (message: string, data?: unknown): ToolResult => ({ success: true, message, data });
const no = (message: string, data?: unknown): ToolResult => ({ success: false, message, data });
const errText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
const tryRun = async (fn: () => Promise<ToolResult>) => {
  try {
    return await fn();
  } catch (e) {
    return no(errText(e));
  }
};

export function callTools(port: CallPort): ToolDefinition<any, unknown>[] { // eslint-disable-line @typescript-eslint/no-explicit-any -- each tool has its own input type
  // The booking tools are the WhatsApp bot's; a call hands over by transfer_call or take_message instead.
  const booking = salonTools({ ...port, handoff: async () => undefined }).filter((t) => t.name !== "talk_to_human");

  const find: ToolDefinition<Record<string, never>> = {
    name: "find_client",
    description: "Who is calling: the caller's client record at this salon by caller ID (first name, visits, last services and staff, upcoming bookings). Use it at the start to greet a returning client by name. Null: a new caller or a hidden number.",
    schema: z.object({}).strict(),
    jsonSchema: objectSchema({}, []),
    async execute() {
      return tryRun(async () => {
        const c = await port.caller();
        if (!c) return ok("Not a known client (new caller or hidden number)", { client: null });
        // A family's shared phone: we can't tell who is calling, so nobody's details; the agent asks (acceptance #24).
        if (c.household && c.household.length > 1)
          return ok(`Shared phone: ${c.household.join(", ")} use this number. Ask who the booking is for, then book with their first name as person (or new_person for someone new).`, {
            client: null,
            shared_phone: c.household,
          });
        return ok(`Known client: ${c.firstName}`, {
          client: { first_name: c.firstName, last_name: c.lastName, visits: c.visits, last_visit: c.lastVisit, last_services: c.lastServices, last_staff: c.lastStaff, upcoming_bookings: c.upcoming },
        });
      });
    },
  };

  const reschedule: ToolDefinition<{ ref: string; starts_at: string }> = {
    name: "reschedule_appointment",
    description: "Move one of the caller's own upcoming bookings (reference from my_appointments) to a new time, only after check_availability gave this exact starts_at for the same services and the caller said yes. The salon's change window applies.",
    schema: z.object({ ref, starts_at: z.string().datetime({ offset: true }) }).strict(),
    jsonSchema: objectSchema(
      {
        ref: { type: "string", description: "The booking reference from my_appointments." },
        starts_at: { type: "string", description: "The new start, exactly as check_availability returned it." },
      },
      ["ref", "starts_at"],
    ),
    async execute(i) {
      return tryRun(async () => {
        const r = await port.reschedule({ ref: i.ref.toUpperCase(), startsAt: i.starts_at });
        const words = { moved: "Moved", taken: "That time is no longer free: check availability again", too_late: "Too late to change: the salon's window has passed", not_found: "No upcoming booking of this caller has that reference" };
        return r.result === "moved" ? ok(`Moved to ${r.when}`, { when: r.when, manage_link: r.manageUrl ?? null }) : no(words[r.result], { result: r.result });
      });
    },
  };

  const confirm: ToolDefinition<{ ref: string }> = {
    name: "confirm_appointment",
    description: "Mark one of the caller's own upcoming bookings as confirmed, when they say they are coming.",
    schema: z.object({ ref }).strict(),
    jsonSchema: objectSchema({ ref: { type: "string", description: "The booking reference from my_appointments." } }, ["ref"]),
    async execute(i) {
      return tryRun(async () => {
        const r = await port.confirm(i.ref.toUpperCase());
        if (r.result === "not_found") return no("No upcoming booking of this caller has that reference", { result: r.result });
        return ok(r.result === "confirmed" ? "Confirmed" : "It was already confirmed", { result: r.result });
      });
    },
  };

  const waitlist: ToolDefinition<{ service_ids: string[]; staff_id: string; date: string; earliest?: string; latest?: string; name?: string }> = {
    name: "add_to_waitlist",
    description: "When nothing suits the caller on a day: put them on the salon's waitlist for those services, that person (or \"any\") and that day, optionally between two times. The salon offers the time if a place frees up.",
    schema: z
      .object({ service_ids: z.array(uuid).min(1).max(5), staff_id: z.union([uuid, z.literal("any")]), date: day, earliest: hhmm.optional(), latest: hhmm.optional(), name: z.string().trim().min(1).max(80).optional() })
      .strict()
      .refine((d) => !d.earliest || !d.latest || d.earliest < d.latest, { message: "earliest must be before latest" }),
    jsonSchema: objectSchema(
      {
        service_ids: { type: "array", items: { type: "string" }, description: "Service ids from list_services." },
        staff_id: { type: "string", description: "A staff id from list_services, or \"any\"." },
        date: { type: "string", description: "The day, YYYY-MM-DD, in the salon's time zone." },
        earliest: { type: "string", description: "Earliest start that suits, HH:MM (optional)." },
        latest: { type: "string", description: "Latest start that suits, HH:MM (optional)." },
        name: { type: "string", description: "The caller's name, for a new caller only." },
      },
      ["service_ids", "staff_id", "date"],
    ),
    async execute(i) {
      return tryRun(async () => {
        const r = await port.waitlist({ serviceIds: i.service_ids, staffId: i.staff_id, date: i.date, from: i.earliest, to: i.latest, name: i.name });
        return ok("On the waitlist", { ref: r.ref });
      });
    },
  };

  const feedback: ToolDefinition<{ rating: number; comment?: string; ref?: string }> = {
    name: "record_feedback",
    description: "Save how the caller's visit went: a rating from 1 (bad) to 5 (great) they gave, and their words. A low rating goes to the manager to call back.",
    schema: z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).optional(), ref: ref.optional() }).strict(),
    jsonSchema: objectSchema(
      {
        rating: { type: "integer", description: "1 to 5, as the caller said." },
        comment: { type: "string", description: "What they said about the visit, in their words." },
        ref: { type: "string", description: "The booking reference, when known." },
      },
      ["rating"],
    ),
    async execute(i) {
      return tryRun(async () => {
        const r = await port.feedback({ rating: i.rating, comment: i.comment, ref: i.ref?.toUpperCase() });
        return ok(r.followUp ? "Saved; the manager will call back" : "Saved", { follow_up: r.followUp });
      });
    },
  };

  const send: ToolDefinition<{ kind: SendKind; ref?: string }> = {
    name: "send_whatsapp",
    description: "Send the caller one of the salon's links by WhatsApp (by text message when WhatsApp can't reach them): the booking page, a booking's change-or-cancel link, its deposit link, or the salon's location. Never anything else.",
    schema: z
      .object({ kind: z.enum(SEND_KINDS), ref: ref.optional() })
      .strict()
      .refine((d) => (d.kind === "manage_link" || d.kind === "deposit_link" ? Boolean(d.ref) : true), { message: "This link needs the booking reference" }),
    jsonSchema: objectSchema(
      {
        kind: { type: "string", enum: [...SEND_KINDS], description: "Which link." },
        ref: { type: "string", description: "The booking reference, for manage_link and deposit_link." },
      },
      ["kind"],
    ),
    async execute(i) {
      return tryRun(async () => {
        const r = await port.sendLink({ kind: i.kind, ref: i.ref?.toUpperCase() });
        return r.sent ? ok(`Sent by ${r.channel === "sms" ? "text message" : "WhatsApp"}`, { channel: r.channel }) : no(r.reason ?? "It couldn't be sent", { channel: null });
      });
    },
  };

  const message: ToolDefinition<{ message: string; callback: boolean; name?: string }> = {
    name: "take_message",
    description: "Take a message for the salon's team (it becomes a task), when the caller wants something the tools can't do or someone who isn't available. Say back what you noted before saving it.",
    schema: z.object({ message: z.string().trim().min(3).max(1000), callback: z.boolean(), name: z.string().trim().min(1).max(80).optional() }).strict(),
    jsonSchema: objectSchema(
      {
        message: { type: "string", description: "The message, in the caller's words." },
        callback: { type: "boolean", description: "Whether the caller wants a call back." },
        name: { type: "string", description: "The caller's name, for a new caller only." },
      },
      ["message", "callback"],
    ),
    async execute(i) {
      return tryRun(async () => {
        await port.takeMessage({ message: i.message, callback: i.callback, name: i.name });
        return ok(i.callback ? "Message saved; the team will call back" : "Message saved for the team");
      });
    },
  };

  const transfer: ToolDefinition<{ reason: string }> = {
    name: "transfer_call",
    description: "Put the caller through to a person at the salon: when they ask for one, are upset, or need what the tools can't do. If no one can take it, offer take_message instead.",
    schema: z.object({ reason: z.string().trim().min(1).max(200) }).strict(),
    jsonSchema: objectSchema({ reason: { type: "string", description: "Why, in a few words, for the person taking the call." } }, ["reason"]),
    async execute(i) {
      return tryRun(async () => {
        const r = await port.transfer(i.reason);
        if (r.result === "transferring") return ok("Transferring now. Tell the caller you are putting them through.", { result: "transferring" });
        return no(r.result === "closed" ? "No one at the salon can take calls right now: offer to take a message" : "The salon has no transfer number: offer to take a message", { result: r.result });
      });
    },
  };

  const end: ToolDefinition<{ reason: string }> = {
    name: "end_call",
    description:
      "Finish the phone call only after the customer's request is complete, all confirmed actions have finished, and the customer indicates they need nothing else. The platform will deliver a brief closing sentence before disconnecting. Never use this while waiting for an answer or tool result.",
    schema: z.object({ reason: z.string().trim().min(1).max(200) }).strict(),
    jsonSchema: objectSchema({ reason: { type: "string", description: "Short internal reason the conversation is complete." } }, ["reason"]),
    async execute(i) {
      return tryRun(async () => {
        await port.end(i.reason);
        return ok("Call completion approved.");
      });
    },
  };

  // Searches through the port's `knowledge`, read only when the tool runs (the voice service builds the definitions
  // from a port that is never run); a port without one answers that there is no knowledge for this call.
  const knowledge = knowledgeTool({ knowledge: async (q) => (port.knowledge ? port.knowledge(q) : { status: "none" }) });

  return [find, ...booking, knowledge, reschedule, confirm, waitlist, feedback, send, message, transfer, end];
}
