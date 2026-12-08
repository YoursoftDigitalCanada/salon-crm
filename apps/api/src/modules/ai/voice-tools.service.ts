// The phone receptionist's tools, run here in the API for the voice service (PLAN.md review log #75): the same
// booking tools as the WhatsApp bot (salon-port.ts), plus find_client and the call's own tools (packages/ai-tools
// callTools). The call row says whose call it is: the salon, and the caller's number from caller ID, so a tool can
// only reach that salon and that caller, whatever the voice service sends. Only a call the AI is on (in progress) runs
// tools. Each run is kept in tool_executions against the call, as the WhatsApp bot keeps its own. Moving and
// cancelling follow the booking page's rules for the client; feedback is a review like a WhatsApp rating; a message is
// a task for the team. search_knowledge searches the salon's knowledge base (modules/knowledge).
// The booking page (PublicService.page) is only read for the tools that book or read the salon's services: a salon
// without online booking (or not open) can still be found by the caller's number, searched, take a message, transfer
// and end the call; its booking tools answer that it doesn't take bookings now.
import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { type CallPort, callTools, type ToolResult, ToolRegistry } from "@salon/ai-tools";
import { type PrismaClient, withTenant } from "@salon/db";
import { messageLocale } from "@salon/domain";
import type { Page } from "./salon-port";
import { AuditService } from "../../common/audit.service";
import { PRISMA } from "../../infra/infra.module";
import { peopleOnNumber } from "../clients/household";
import { EventsService, visitWhen } from "../messaging/events.service";
import { KnowledgeService } from "../knowledge/knowledge.service";
import { ReviewsService } from "../reviews/reviews.service";
import { PublicService } from "../public/public.service";
import { SalonPorts } from "./salon-port";


// The waitlist's times of day (waitlist-offers.service.ts WINDOWS), to read the caller's "between" as one of them.
/** What a booking tool answers when the salon's booking page is off (no bookings module, or the salon isn't open). */
export const NO_BOOKINGS = "This salon doesn't take bookings through the receptionist right now: offer to take a message for the team instead";
/**
 * The API's limit for one tool, kept clearly below the voice service's own (20 s, apps/voice remote-tools): the voice
 * side gives up on a tool at its limit and tells the model it failed, so a tool still running here past that (a slow
 * booking) could finish after the model was told it didn't and book twice. 12 s plus the call's context reads before
 * the registry starts stays under it.
 */
/** What a booking tool answers when the booking page can't be read for another reason (the cause is logged). */
export const BOOKING_DOWN = "The salon's bookings can't be reached right now: offer to take a message for the team instead";
export const TOOL_TIMEOUT_MS = 12_000;

const WINDOWS = [["morning", "00:00", "12:00"], ["afternoon", "12:00", "17:00"], ["evening", "17:00", "24:00"]] as const;
function timePref(from?: string, to?: string): "any" | "morning" | "afternoon" | "evening" {
  if (!from && !to) return "any";
  const f = from ?? "00:00";
  const t = to ?? "24:00";
  return WINDOWS.find(([, a, b]) => f >= a && t <= b)?.[0] ?? "any";
}

@Injectable()
export class VoiceToolsService {
  private readonly log = new Logger("VoiceTools");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly pub: PublicService,
    private readonly ports: SalonPorts,
    private readonly reviews: ReviewsService,
    private readonly audit: AuditService,
    private readonly events: EventsService,
    private readonly knowledge: KnowledgeService,
  ) {}

  /** Runs one tool the model called on this call. */
  async run(tenantId: string, callId: string, tool: string, args: unknown): Promise<ToolResult> {
    const ctx = await withTenant(this.prisma, tenantId, async (tx) => {
      const call = await tx.call.findFirst({ where: { tenantId, id: callId, deletedAt: null }, select: { id: true, status: true, direction: true, fromE164: true, toE164: true, agent: { select: { transferNumber: true } } } });
      if (!call || call.status !== "in_progress") return null;
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true, locale: true, country: true, timezone: true } });
      // The caller: inbound, the number that rang; a call the AI makes (Phase 13), the number it rang.
      const phone = call.direction === "inbound" ? call.fromE164 : call.toE164;
      const client = phone.startsWith("+")
        ? await tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null }, select: { id: true, firstName: true, lastName: true, locale: true } })
        : null;
      // A family's shared phone (acceptance #24): everyone on the number; the agent then asks who the booking is for.
      const household = await peopleOnNumber(tx, tenantId, phone);
      return { call, t, phone, client, household };
    });
    if (!ctx) throw new NotFoundException({ code: "NOT_FOUND", message: "No call in progress" });

    const locale = messageLocale(ctx.client?.locale, ctx.t.locale);
    const name = ctx.client ? [ctx.client.firstName, ctx.client.lastName].filter(Boolean).join(" ") : null;
    // The booking page and the booking tools' port, read on first use (once per tool run).
    let salon: Promise<{ page: Page } & ReturnType<SalonPorts["forClient"]>> | null = null;
    const booking = () =>
      (salon ??= this.pub.page(ctx.t.slug).then(
        (page) => ({ page, ...this.ports.forClient(tenantId, page, { source: "voice", phone: ctx.phone, name, fallbackName: "Caller", locale }) }),
        (err: unknown) => {
          // PublicService.tenantOf: no booking page for this salon (bookings module off, or the salon isn't open).
          if (err instanceof NotFoundException) throw new Error(NO_BOOKINGS);
          // Anything else is ours, not the model's to read out: logged, and a plain answer.
          this.log.warn(`booking page of ${tenantId} not read on call ${callId}: ${err instanceof Error ? err.message : String(err)}`);
          throw new Error(BOOKING_DOWN);
        },
      ));
    const callPort: CallPort = {
      services: async () => (await booking()).port.services(),
      times: async (d) => (await booking()).port.times(d),
      book: async (d) => (await booking()).port.book(d),
      bookings: async () => (await booking()).port.bookings(),
      cancel: async (ref) => (await booking()).port.cancel(ref),
      // The salon's address, hours and policies straight from its rows: no booking page needed.
      info: () => this.ports.infoFor(tenantId),
      knowledge: (query) => this.knowledge.search(tenantId, query),
      caller: async () => {
        const c = ctx.client;
        if (!c) return null;
        if (ctx.household.length > 1) return { firstName: c.firstName, lastName: null, visits: 0, lastVisit: null, lastServices: null, lastStaff: null, upcoming: 0, household: ctx.household.map((p) => p.firstName) };
        return withTenant(this.prisma, tenantId, async (tx) => {
          const now = new Date();
          const [visits, last, upcoming] = await Promise.all([
            tx.appointment.count({ where: { tenantId, clientId: c.id, deletedAt: null, status: "completed" } }),
            tx.appointment.findFirst({
              where: { tenantId, clientId: c.id, deletedAt: null, status: "completed" },
              orderBy: { startsAt: "desc" },
              select: { startsAt: true, branch: { select: { timezone: true } }, appointmentItems: { where: { deletedAt: null }, select: { staffId: true, service: { select: { name: true } } } } },
            }),
            tx.appointment.count({ where: { tenantId, clientId: c.id, deletedAt: null, status: { in: ["pending", "confirmed"] }, startsAt: { gt: now } } }),
          ]);
          const ids = [...new Set((last?.appointmentItems ?? []).flatMap((i) => (i.staffId ? [i.staffId] : [])))];
          const names = ids.length ? await tx.staff.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, name: true } }) : [];
          const staff = ids.map((id) => names.find((x) => x.id === id)?.name).filter(Boolean);
          const w = last ? visitWhen(last.startsAt, last.branch.timezone, locale, ctx.t.country) : null;
          return {
            firstName: c.firstName,
            lastName: c.lastName,
            visits,
            lastVisit: w ? `${w.date}, ${w.time}` : null,
            lastServices: last ? last.appointmentItems.map((i) => i.service.name).join(", ") || null : null,
            lastStaff: staff.join(", ") || null,
            upcoming,
          };
        });
      },
      // The booking page's rules, as the client (public.service.ts rescheduleByPhone).
      reschedule: async (d) => {
        const { mine, view } = await booking();
        const [a] = await mine(d.ref);
        if (!a) return { result: "not_found" };
        const r = await this.pub.rescheduleByPhone(tenantId, a.id, d.startsAt);
        if (r.kind !== "moved") return { result: r.kind === "taken" ? "taken" : r.kind === "tooLate" ? "too_late" : "not_found" };
        const [b] = await mine(d.ref);
        return { result: "moved", when: b ? view(b).when : undefined, manageUrl: b ? view(b).manageUrl : undefined };
      },
      // As a reminder's Confirm button (wa-inbound.service.ts): the client says they're coming, kept in the audit log.
      confirm: async (ref) => {
        const { mine } = await booking();
        const [a] = await mine(ref);
        if (!a) return { result: "not_found" };
        return withTenant(this.prisma, tenantId, async (tx) => {
          const before = await tx.auditLog.findFirst({ where: { tenantId, action: "appointment.client_confirmed", entity: "appointment", entityId: a.id }, select: { id: true } });
          if (before) return { result: "already_confirmed" as const };
          await this.audit.write(tx, { tenantId, userId: null, action: "appointment.client_confirmed", entity: "appointment", entityId: a.id, diff: { via: "voice", callId } });
          return { result: "confirmed" as const };
        });
      },
      waitlist: async (d) => {
        if (!ctx.phone.startsWith("+")) throw new Error("The caller's number is hidden: take a message instead");
        const { page } = await booking();
        const names = d.serviceIds.slice(1).map((id) => page.services.find((x) => x.id === id)?.name).filter(Boolean);
        const notes = [d.from || d.to ? `Between ${d.from ?? "opening"} and ${d.to ?? "closing"}` : null, names.length ? `Also: ${names.join(", ")}` : null, "Added by the phone receptionist"].filter(Boolean).join(". ");
        const w = await this.pub.waitlistByPhone(tenantId, ctx.phone, d.name ?? name, { serviceIds: d.serviceIds, staffId: d.staffId, date: d.date, timePref: timePref(d.from, d.to), notes });
        // A waitlist place has no booking reference; the caller is told by its start (the salon finds it by their number).
        return { ref: w.id.slice(0, 8).toUpperCase() };
      },
      feedback: async (d) => {
        if (!ctx.phone.startsWith("+")) throw new Error("The caller's number is hidden: take a message instead");
        return this.reviews.fromCall(tenantId, { phone: ctx.phone, ref: d.ref, rating: d.rating, comment: d.comment });
      },
      // One of the salon's own links, to the caller's own number (events.service.ts callLink): never free text.
      sendLink: async (d) => {
        if (!ctx.phone.startsWith("+")) return { sent: false, channel: null, reason: "The caller's number is hidden, so nothing can be sent: give the link in words or take a message" };
        let link: string | null = null;
        if (d.kind === "booking_link" || d.kind === "location") {
          // From the salon's rows: a salon without online booking can still send its location.
          const info = await this.ports.infoFor(tenantId);
          link = (d.kind === "booking_link" ? info.booking_page : info.map) as string | null;
          if (!link) return { sent: false, channel: null, reason: d.kind === "booking_link" ? NO_BOOKINGS : "The salon has no address to send a map of" };
        } else {
          const { mine, view } = await booking();
          const list = await mine(d.ref);
          if (!list.length) return { sent: false, channel: null, reason: d.ref ? "The caller has no upcoming booking with that reference" : "The caller has no upcoming booking" };
          if (list.length > 1 && !d.ref) return { sent: false, channel: null, reason: "The caller has more than one booking: ask which one (my_appointments) and give its ref" };
          const a = list[0]!;
          if (d.kind === "manage_link") link = view(a).manageUrl;
          else {
            const dep = await withTenant(this.prisma, tenantId, (tx) => tx.appointment.findFirst({ where: { tenantId, id: a.id }, select: { depositStatus: true, depositCheckoutUrl: true } }));
            if (dep?.depositStatus !== "pending" || !dep.depositCheckoutUrl) return { sent: false, channel: null, reason: "That booking has no deposit waiting to be paid" };
            link = dep.depositCheckoutUrl;
          }
        }
        return this.events.callLink(tenantId, { phone: ctx.phone, kind: d.kind, link: link!, callId });
      },
      // A message for the team, as a task on the Tasks page (a callback is high priority), with the caller's number.
      takeMessage: async (d) => {
        const who = d.name ?? name ?? (ctx.phone.startsWith("+") ? ctx.phone : "A caller with a hidden number");
        const task = await withTenant(this.prisma, tenantId, async (tx) => {
          const t = await tx.task.create({
            data: {
              tenantId,
              title: `${who}: ${d.callback ? "please call back" : "message"} (phone receptionist)`.slice(0, 200),
              description: [d.message, ctx.phone.startsWith("+") ? `Caller: ${ctx.phone}` : "Caller ID hidden"].join("\n"),
              priority: d.callback ? "high" : "normal",
              clientId: ctx.client?.id ?? null,
            },
            select: { id: true },
          });
          await this.audit.write(tx, { tenantId, userId: null, action: "task.create", entity: "task", entityId: t.id, diff: { via: "voice", callId, callback: d.callback } });
          return t;
        });
        return { taskId: task.id };
      },
      // The salon's transfer number (AI Agent page) while the branch is open; the voice service then dials it. The
      // branch is the one the booking page puts first (the default, else the oldest open one), read here so a salon
      // without online booking can transfer too. Open: its hours for today's weekday (one row per weekday and branch),
      // outside its break, and no closure covering today (as availability.service.ts finds a closure for a date).
      // Hours past midnight aren't modelled anywhere in the app (open before close, availability's rule too).
      transfer: async () => {
        const to = ctx.call.agent?.transferNumber;
        if (!to) return { result: "no_number" };
        return withTenant(this.prisma, tenantId, async (tx) => {
          const b = await tx.branch.findFirst({ where: { tenantId, deletedAt: null, isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { id: true, timezone: true } });
          const tz = b?.timezone ?? ctx.t.timezone;
          const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
          const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday ?? "");
          const now = `${parts.hour}:${parts.minute}`;
          const today = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`);
          const h = b ? await tx.businessHour.findFirst({ where: { tenantId, branchId: b.id, weekday } }) : null;
          const closure = b ? await tx.closure.findFirst({ where: { tenantId, deletedAt: null, OR: [{ branchId: null }, { branchId: b.id }], startsOn: { lte: today }, endsOn: { gte: today } }, select: { id: true } }) : null;
          const open = !closure && h && !h.isClosed && h.openTime && h.closeTime && now >= h.openTime && now < h.closeTime && !(h.breakStart && h.breakEnd && now >= h.breakStart && now < h.breakEnd);
          return open ? { result: "transferring" as const, to } : { result: "closed" as const };
        });
      },
      // The voice service says the closing sentence and hangs up; it saves how the call ended.
      end: async () => undefined,
    };
    const registry = new ToolRegistry<unknown>(callTools(callPort), {
      timeoutMs: TOOL_TIMEOUT_MS,
      onRun: async (r) => {
        await withTenant(this.prisma, tenantId, (tx) =>
          tx.toolExecution.create({ data: { tenantId, callId, tool: r.name, input: (r.input ?? {}) as object, output: { success: r.result.success, message: r.result.message, data: (r.result.data ?? null) as never }, status: r.status, latencyMs: r.latencyMs } }),
        );
      },
    });
    return registry.run(tool, args, null);
  }
}
