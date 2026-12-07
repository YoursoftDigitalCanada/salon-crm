// What Meta's webhook brings for a salon (Phase 11, PLAN.md review log #56), after WhatsAppService has checked the
// signature and found the salon by its number:
// - delivery statuses: the message in the notification log moves to delivered, read or failed (never backwards: Meta
//   may send "delivered" after "read");
// - a tap on a reminder's button (Confirm / Reschedule / Cancel): only from the booking's own client (their number).
//   Confirm is noted in the audit log; Cancel and Reschedule follow the booking page's rules (PublicService.byMessage).
//   The answer goes back as free text: the client has just written, so the 24 hours are open. A tap Meta sends twice is
//   acted on and answered once (the answer's dedupe key is Meta's message id).
// Other messages reach the Inbox with its WhatsApp step.
import { Inject, Injectable, Logger } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { messageLocale, parseWaButton, renderTemplate, WA_REPLIES, type WaReplies } from "@salon/domain";
import type { WaIncoming, WaStatus } from "@salon/whatsapp";
import { AuditService } from "../../common/audit.service";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { visitWhen } from "../messaging/events.service";
import { NotifyService } from "../messaging/notify.service";
import { PublicService } from "../public/public.service";

const ORDER = { queued: 0, sent: 1, delivered: 2, read: 3 } as const;
/** The event a button's answer is logged under. */
export const WA_BUTTON_REPLY = "whatsapp_reply";

@Injectable()
export class WaInboundService {
  private readonly log = new Logger("WaInbound");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly pub: PublicService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /** Each item for its salon. Never throws: Meta must get its 200, or it sends everything again. */
  async handle(routed: Array<{ tenantId: string; item: WaIncoming | WaStatus }>) {
    for (const { tenantId, item } of routed) {
      try {
        if (item.kind === "status") await this.status(tenantId, item);
        else if (parseWaButton(item.buttonId)) await this.button(tenantId, item);
      } catch (err) {
        this.log.warn(`WhatsApp ${item.kind} ${item.id} not handled: ${String(err)}`);
      }
    }
  }

  private async status(tenantId: string, s: WaStatus) {
    const id = await withTenant(this.prisma, tenantId, async (tx) => {
      const m = await tx.notificationLog.findFirst({ where: { tenantId, channel: "whatsapp", providerId: s.id }, select: { id: true, status: true } });
      if (!m) return null;
      if (s.status === "failed") {
        await tx.notificationLog.update({ where: { id: m.id }, data: { status: "failed", error: `${s.error?.title ?? "Failed"} (WhatsApp ${s.error?.code ?? "?"})`.slice(0, 500) } });
        return m.id;
      }
      const from = ORDER[m.status as keyof typeof ORDER];
      if (from === undefined || ORDER[s.status] <= from) return null;
      await tx.notificationLog.update({ where: { id: m.id }, data: { status: s.status } });
      return m.id;
    });
    if (id) this.realtime.toTenant(tenantId, "notifications.log", { id, status: s.status });
  }

  private async button(tenantId: string, m: WaIncoming) {
    const tap = parseWaButton(m.buttonId)!;
    const key = `wa-button:${m.id}`;
    const found = await withTenant(this.prisma, tenantId, async (tx) => {
      // Meta delivered this tap before: answered then, nothing more to do.
      if (await tx.notificationLog.findFirst({ where: { tenantId, dedupeKey: key }, select: { id: true } })) return null;
      const a = await tx.appointment.findFirst({
        where: { tenantId, id: tap.appointmentId, deletedAt: null },
        select: {
          id: true,
          status: true,
          startsAt: true,
          client: { select: { id: true, firstName: true, phoneE164: true, locale: true } },
          branch: { select: { timezone: true, phone: true } },
        },
      });
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true } });
      return { a, t };
    });
    if (!found) return;
    const { a, t } = found;
    // Only the booking's own client: the tap must come from the number the reminder went to.
    if (!a?.client?.phoneE164 || !m.from || a.client.phoneE164 !== m.from) {
      this.log.warn(`WhatsApp button for ${tap.appointmentId} from a number that isn't its client's: ignored`);
      return;
    }
    const c = a.client;
    const locale = messageLocale(c.locale, t.locale);
    let reply: keyof WaReplies;
    let link: string | null = null;
    if (tap.action === "confirm") {
      if (a.status === "cancelled") reply = "alreadyCancelled";
      else if (!["pending", "confirmed"].includes(a.status) || a.startsAt.getTime() <= Date.now()) reply = "gone";
      else {
        reply = "confirmed";
        await withTenant(this.prisma, tenantId, (tx) =>
          this.audit.write(tx, { tenantId, userId: null, action: "appointment.client_confirmed", entity: "appointment", entityId: a.id, diff: { via: "whatsapp" } }),
        );
      }
    } else {
      const r = await this.pub.byMessage(tenantId, a.id, tap.action);
      reply = r.kind;
      if (r.kind === "reschedule") link = r.link;
    }
    const vars = {
      first_name: c.firstName,
      salon: t.name,
      phone: a.branch.phone ? ` (${a.branch.phone})` : "",
      link,
      ...visitWhen(a.startsAt, a.branch.timezone, locale, t.country),
    };
    await this.notify.notify(tenantId, {
      event: WA_BUTTON_REPLY,
      channel: "whatsapp",
      recipient: c.phoneE164!,
      dedupeKey: key,
      body: renderTemplate(WA_REPLIES[locale][reply], vars),
      clientId: c.id,
      appointmentId: a.id,
    });
  }
}
