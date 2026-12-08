// The phone receptionist's tools, run here in the API for the voice service (PLAN.md review log #75): the same
// booking tools as the WhatsApp bot (salon-port.ts), plus find_client and the call's own tools (packages/ai-tools
// callTools). The call row says whose call it is: the salon, and the caller's number from caller ID, so a tool can
// only reach that salon and that caller, whatever the voice service sends. Only a call the AI is on (in progress) runs
// tools. Each run is kept in tool_executions against the call, as the WhatsApp bot keeps its own. Moving and
// cancelling follow the booking page's rules for the client; feedback is a review like a WhatsApp rating; a message is
// a task for the team.
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type CallPort, callTools, type ToolResult, ToolRegistry } from "@salon/ai-tools";
import { type PrismaClient, withTenant } from "@salon/db";
import { messageLocale } from "@salon/domain";
import { AuditService } from "../../common/audit.service";
import { PRISMA } from "../../infra/infra.module";
import { EventsService } from "../messaging/events.service";
import { ReviewsService } from "../reviews/reviews.service";
import { PublicService } from "../public/public.service";
import { SalonPorts } from "./salon-port";


// The waitlist's times of day (waitlist-offers.service.ts WINDOWS), to read the caller's "between" as one of them.
const WINDOWS = [["morning", "00:00", "12:00"], ["afternoon", "12:00", "17:00"], ["evening", "17:00", "24:00"]] as const;
function timePref(from?: string, to?: string): "any" | "morning" | "afternoon" | "evening" {
  if (!from && !to) return "any";
  const f = from ?? "00:00";
  const t = to ?? "24:00";
  return WINDOWS.find(([, a, b]) => f >= a && t <= b)?.[0] ?? "any";
}

@Injectable()
export class VoiceToolsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly pub: PublicService,
    private readonly ports: SalonPorts,
    private readonly reviews: ReviewsService,
    private readonly audit: AuditService,
    private readonly events: EventsService,
  ) {}

  /** Runs one tool the model called on this call. */
  async run(tenantId: string, callId: string, tool: string, args: unknown): Promise<ToolResult> {
    const ctx = await withTenant(this.prisma, tenantId, async (tx) => {
      const call = await tx.call.findFirst({ where: { tenantId, id: callId, deletedAt: null }, select: { id: true, status: true, direction: true, fromE164: true, toE164: true, agent: { select: { transferNumber: true } } } });
      if (!call || call.status !== "in_progress") return null;
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true, locale: true } });
      // The caller: inbound, the number that rang; a call the AI makes (Phase 13), the number it rang.
      const phone = call.direction === "inbound" ? call.fromE164 : call.toE164;
      const client = phone.startsWith("+")
        ? await tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null }, select: { id: true, firstName: true, lastName: true, locale: true } })
        : null;
      return { call, t, phone, client };
    });
    if (!ctx) throw new NotFoundException({ code: "NOT_FOUND", message: "No call in progress" });

    const page = await this.pub.page(ctx.t.slug);
    const locale = messageLocale(ctx.client?.locale, ctx.t.locale);
    const name = ctx.client ? [ctx.client.firstName, ctx.client.lastName].filter(Boolean).join(" ") : null;
    const { port, when, mine, view } = this.ports.forClient(tenantId, page, { source: "voice", phone: ctx.phone, name, fallbackName: "Caller", locale });
    const callPort: CallPort = {
      ...port,
      caller: async () => {
        const c = ctx.client;
        if (!c) return null;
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
          const staff = [...new Set((last?.appointmentItems ?? []).map((i) => (i.staffId ? page.staff.find((s) => s.id === i.staffId)?.name : null)).filter(Boolean))];
          return {
            firstName: c.firstName,
            lastName: c.lastName,
            visits,
            lastVisit: last ? when(last.startsAt, last.branch.timezone) : null,
            lastServices: last ? last.appointmentItems.map((i) => i.service.name).join(", ") || null : null,
            lastStaff: staff.join(", ") || null,
            upcoming,
          };
        });
      },
      // The booking page's rules, as the client (public.service.ts rescheduleByPhone).
      reschedule: async (d) => {
        const [a] = await mine(d.ref);
        if (!a) return { result: "not_found" };
        const r = await this.pub.rescheduleByPhone(tenantId, a.id, d.startsAt);
        if (r.kind !== "moved") return { result: r.kind === "taken" ? "taken" : r.kind === "tooLate" ? "too_late" : "not_found" };
        const [b] = await mine(d.ref);
        return { result: "moved", when: b ? view(b).when : undefined, manageUrl: b ? view(b).manageUrl : undefined };
      },
      // As a reminder's Confirm button (wa-inbound.service.ts): the client says they're coming, kept in the audit log.
      confirm: async (ref) => {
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
          const info = await port.info();
          link = (d.kind === "booking_link" ? info.booking_page : info.map) as string | null;
          if (!link) return { sent: false, channel: null, reason: "The salon has no address to send a map of" };
        } else {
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
      // The salon's transfer number (AI Agent page) while the branch is open; the voice service then dials it.
      transfer: async () => {
        const to = ctx.call.agent?.transferNumber;
        if (!to) return { result: "no_number" };
        const b = page.branches[0];
        const tz = b?.timezone ?? page.salon.timezone;
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
        const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday ?? "");
        const now = `${parts.hour}:${parts.minute}`;
        const h = b?.hours.find((x) => x.weekday === weekday);
        const open = h && !h.isClosed && h.openTime && h.closeTime && now >= h.openTime && now < h.closeTime && !(h.breakStart && h.breakEnd && now >= h.breakStart && now < h.breakEnd);
        return open ? { result: "transferring", to } : { result: "closed" };
      },
      // The voice service says the closing sentence and hangs up; it saves how the call ended.
      end: async () => undefined,
    };
    const registry = new ToolRegistry<unknown>(callTools(callPort), {
      timeoutMs: 15_000,
      onRun: async (r) => {
        await withTenant(this.prisma, tenantId, (tx) =>
          tx.toolExecution.create({ data: { tenantId, callId, tool: r.name, input: (r.input ?? {}) as object, output: { success: r.result.success, message: r.result.message, data: (r.result.data ?? null) as never }, status: r.status, latencyMs: r.latencyMs } }),
        );
      },
    });
    return registry.run(tool, args, null);
  }
}
