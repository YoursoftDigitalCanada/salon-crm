// The phone receptionist's tools, run here in the API for the voice service (PLAN.md review log #75): the same
// booking tools as the WhatsApp bot (salon-port.ts), plus find_client and the call's own tools (packages/ai-tools
// callTools). The call row says whose call it is: the salon, and the caller's number from caller ID, so a tool can
// only reach that salon and that caller, whatever the voice service sends. Only a call the AI is on (in progress) runs
// tools. Each run is kept in tool_executions against the call, as the WhatsApp bot keeps its own.
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type CallPort, callTools, type ToolResult, ToolRegistry } from "@salon/ai-tools";
import { type PrismaClient, withTenant } from "@salon/db";
import { messageLocale } from "@salon/domain";
import { PRISMA } from "../../infra/infra.module";
import { PublicService } from "../public/public.service";
import { SalonPorts } from "./salon-port";

/** Not wired to the salon yet (the next Phase 12 checkpoint): the tool answers that it can't, and the AI moves on. */
const notYet = (what: string) => async (): Promise<never> => {
  throw new Error(`${what} isn't available on calls yet: take a message for the team instead.`);
};

@Injectable()
export class VoiceToolsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly pub: PublicService,
    private readonly ports: SalonPorts,
  ) {}

  /** Runs one tool the model called on this call. */
  async run(tenantId: string, callId: string, tool: string, args: unknown): Promise<ToolResult> {
    const ctx = await withTenant(this.prisma, tenantId, async (tx) => {
      const call = await tx.call.findFirst({ where: { tenantId, id: callId, deletedAt: null }, select: { id: true, status: true, direction: true, fromE164: true, toE164: true } });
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
    const { port, when } = this.ports.forClient(tenantId, page, { source: "voice", phone: ctx.phone, name, fallbackName: "Caller", locale });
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
      reschedule: notYet("Moving a booking"),
      confirm: notYet("Confirming a booking"),
      waitlist: notYet("The waitlist"),
      feedback: notYet("Saving feedback"),
      sendLink: notYet("Sending a link"),
      takeMessage: notYet("Taking a message"),
      transfer: notYet("Putting the caller through"),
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
