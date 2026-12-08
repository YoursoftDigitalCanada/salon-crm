// Message templates (PLAN.md §2I "templates per event/channel/locale", §5.9 message_templates; review log #42).
// Every event has a default text in each language (packages/domain message-templates); a salon can write its own for
// one event, channel and language, and go back to the default. `compose` is what the notification events use: the
// salon's text if it has one, else the default, with the words filled in.
import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import {
  DEFAULT_TEMPLATES,
  localDate,
  localToInstant,
  MESSAGE_EVENT_KEYS,
  MESSAGE_EVENTS,
  type MessageEvent,
  type MessageLocale,
  renderTemplate,
  SAMPLE_VARS,
  type TemplateChannel,
  unknownWords,
} from "@salon/domain";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { TemplateKind, TemplateSave } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

export const isMessageEvent = (e: string): e is MessageEvent => (MESSAGE_EVENT_KEYS as string[]).includes(e);

@Injectable()
export class TemplatesService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private own(tx: Tx, tenantId: string, event: MessageEvent, k: TemplateKind) {
    return tx.messageTemplate.findFirst({ where: { tenantId, event, channel: k.channel, locale: k.locale, deletedAt: null } });
  }

  /** The text an event goes out with: the salon's own for this channel and language, else the default. */
  async compose(tx: Tx, tenantId: string, event: MessageEvent, channel: TemplateChannel, locale: MessageLocale, vars: Record<string, string | number | null | undefined>) {
    const own = await this.own(tx, tenantId, event, { channel, locale });
    const d = DEFAULT_TEMPLATES[locale][event];
    return {
      subject: renderTemplate(own?.subject || d.subject, vars),
      body: renderTemplate(own?.body ?? d.body, vars),
      custom: Boolean(own),
    };
  }

  /** GET /messaging/templates: every event for one channel and language, the salon's text or the default. */
  list(a: TenantAuth, k: TemplateKind) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const rows = await tx.messageTemplate.findMany({ where: { tenantId: a.tenantId, channel: k.channel, locale: k.locale, deletedAt: null } });
        const byEvent = new Map(rows.map((r) => [r.event, r]));
        return {
          data: MESSAGE_EVENT_KEYS.map((event) => {
            const own = byEvent.get(event);
            const d = DEFAULT_TEMPLATES[k.locale][event];
            return {
              event,
              audience: MESSAGE_EVENTS[event].audience,
              marketing: MESSAGE_EVENTS[event].marketing,
              words: [...MESSAGE_EVENTS[event].vars],
              subject: own ? (own.subject ?? d.subject) : d.subject,
              body: own?.body ?? d.body,
              custom: Boolean(own),
              defaultSubject: d.subject,
              defaultBody: d.body,
              updatedAt: own?.updatedAt.toISOString() ?? null,
            };
          }),
        };
      },
      { userId: a.userId },
    );
  }

  private check(event: MessageEvent, d: TemplateSave) {
    const fields: Record<string, string[]> = {};
    const say = (bad: string[]) => `${bad.length > 1 ? "These aren't words" : "This isn't a word"} this message can use: ${bad.join(", ")}`;
    const badBody = unknownWords(event, d.body);
    if (badBody.length) fields.body = [say(badBody)];
    if (d.channel === "email") {
      if (!d.subject?.trim()) fields.subject = ["Write the subject"];
      else {
        const badSubject = unknownWords(event, d.subject);
        if (badSubject.length) fields.subject = [say(badSubject)];
      }
    }
    if (Object.keys(fields).length) throw new BadRequestException({ code: "VALIDATION_ERROR", message: Object.values(fields)[0]![0], fields });
  }

  /** PUT /messaging/templates/:event: the salon's own text for one channel and language. */
  async save(a: TenantAuth, event: MessageEvent, d: TemplateSave) {
    this.check(event, d);
    const subject = d.channel === "email" ? d.subject!.trim() : null;
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        // One at a time per kind (a database rule); the lock keeps two saves from both creating one.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:template:${event}:${d.channel}:${d.locale}`}, 0))`;
        const own = await this.own(tx, a.tenantId, event, d);
        if (own) await tx.messageTemplate.update({ where: { id: own.id }, data: { subject, body: d.body } });
        else await tx.messageTemplate.create({ data: { tenantId: a.tenantId, event, channel: d.channel, locale: d.locale, subject, body: d.body } });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "template.save",
          entity: "message_template",
          entityId: own?.id,
          ip: a.ip,
          diff: { event, channel: d.channel, locale: d.locale, before: own ? { subject: own.subject, body: own.body } : null, after: { subject, body: d.body } },
        });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "templates" });
    return this.list(a, d);
  }

  /** DELETE /messaging/templates/:event: back to the default (the salon's text is kept, soft-deleted). */
  async reset(a: TenantAuth, event: MessageEvent, k: TemplateKind) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const own = await this.own(tx, a.tenantId, event, k);
        if (!own) return;
        await tx.messageTemplate.update({ where: { id: own.id }, data: { deletedAt: new Date() } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "template.reset", entity: "message_template", entityId: own.id, ip: a.ip, diff: { event, channel: k.channel, locale: k.locale } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "templates" });
    return this.list(a, k);
  }

  /** POST /messaging/templates/:event/preview: a text as a client would get it, with sample words. */
  async preview(a: TenantAuth, event: MessageEvent, d: TemplateSave) {
    this.check(event, d);
    const t = await withTenant(this.prisma, a.tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, timezone: true, currency: true, country: true } }), { userId: a.userId });
    const vars = await this.sampleVars(d.locale, t);
    return { subject: d.channel === "email" ? renderTemplate(d.subject ?? "", vars) : null, body: renderTemplate(d.body, vars) };
  }

  /** Sample words: this salon's name, tomorrow at 10:00 in its time zone, an amount in its currency. */
  sampleVars(locale: MessageLocale, t: { name: string; timezone: string; currency: string; country: string }) {
    const tag = `${locale}-${t.country}`;
    const tomorrow = localDate(Date.now() + 86_400_000, t.timezone);
    const local = new Date(localToInstant(tomorrow, 10 * 60, t.timezone) ?? Date.now());
    return {
      ...SAMPLE_VARS[locale],
      salon: t.name,
      date: new Intl.DateTimeFormat(tag, { timeZone: t.timezone, weekday: "long", day: "numeric", month: "long" }).format(local),
      time: new Intl.DateTimeFormat(tag, { timeZone: t.timezone, hour: "numeric", minute: "2-digit" }).format(local),
      // A waitlist offer held for two hours from 08:00 (review log #68).
      until: new Intl.DateTimeFormat(tag, { timeZone: t.timezone, hour: "numeric", minute: "2-digit" }).format(new Date(local.getTime() - 7_200_000)),
      amount: new Intl.NumberFormat(tag, { style: "currency", currency: t.currency }).format(85),
      // The morning summary's yesterday (review log #69).
      sales: new Intl.NumberFormat(tag, { style: "currency", currency: t.currency }).format(1240),
      first: new Intl.DateTimeFormat(tag, { timeZone: t.timezone, hour: "numeric", minute: "2-digit" }).format(local),
    };
  }
}
