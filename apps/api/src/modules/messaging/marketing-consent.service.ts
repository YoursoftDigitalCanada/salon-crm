// CASL consent and unsubscribe (PLAN.md §2I "Opt-in flags per channel (marketing vs transactional), unsubscribe
// links", review log #44). From the Act (S.C. 2010, c. 23):
// - Marketing may go to a client with express consent (the salon's tick box, the booking page's, an import that says
//   so), which doesn't run out, or with implied consent from a purchase "within the two-year period immediately before
//   the day on which the message was sent" (s.10(10)(a)): here, a paid sale (`last_visit_at`). Inquiries (six months,
//   s.10(10)(e)) aren't tracked, so they never count. An unsubscribe ends both until the client opts in again.
// - Every marketing message identifies the salon and how to reach it (s.6(2)(a)-(b), valid 60 days, s.6(3)) and has
//   an unsubscribe: a link to a web page (s.11(1)(b)) that works at no cost, stays valid well past 60 days (s.11(2)) and
//   takes effect at once, within the 10 business days of s.11(3).
import { createHmac, timingSafeEqual } from "node:crypto";
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { marketingFooter, type MessageLocale } from "@salon/domain";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { AuditService } from "../../common/audit.service";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";

/** s.10(10)(a): a purchase counts from the start of the same day two years before the day the message is sent (UTC). */
export function impliedSince(now: number): Date {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCFullYear(d.getUTCFullYear() - 2);
  return d;
}
/** The last day a purchase on `at` gives implied consent: two years on. */
const impliedUntil = (at: Date) => {
  const d = new Date(at);
  d.setUTCFullYear(d.getUTCFullYear() + 2);
  return d;
};
/** voice: an AI call (a campaign's); it has no opt-in of its own, so only the general marketing opt-in is express consent. */
export type MarketingChannel = "email" | "sms" | "whatsapp" | "telegram" | "viber" | "voice";
export type Consent = { ok: true; basis: "express" | "implied" } | { ok: false; reason: string };

/** The fields a consent check reads (select these to check many clients at once). */
export const CONSENT_FIELDS = { optInMarketing: true, optInEmail: true, optInSms: true, optInWhatsapp: true, marketingUnsubscribedAt: true, lastVisitAt: true } as const;
type ConsentFields = { optInMarketing: boolean; optInEmail: boolean; optInSms: boolean; optInWhatsapp: boolean; marketingUnsubscribedAt: Date | null; lastVisitAt: Date | null };

/** May this client get marketing by this channel now? (CASL: express consent, else a purchase in the last two years.) */
export function consentOf(c: ConsentFields, channel: MarketingChannel, now = Date.now(), opts: { expressOnly?: boolean } = {}): Consent {
  // WhatsApp (Phase 17, QA decision B): opt_in_whatsapp is Meta's opt-in to the salon's WhatsApp messages (booking
  // updates, reminders, the e-bill), never consent to marketing. Marketing there needs it and consent to marketing:
  // the express opt_in_marketing, or implied consent not ended by an unsubscribe. The booking-updates tick boxes (the
  // Flow's and the booking page's) set only opt_in_whatsapp, so after a STOP they bring no marketing back.
  if (channel === "whatsapp" && !c.optInWhatsapp) return { ok: false, reason: "The client hasn't opted in to WhatsApp" };
  const own = channel === "email" ? c.optInEmail : channel === "sms" ? c.optInSms : false;
  if (c.optInMarketing || own) return { ok: true, basis: "express" };
  if (c.marketingUnsubscribedAt) return { ok: false, reason: "The client unsubscribed" };
  // Phase 13 review item 5: a promotional AI call (and the message after one) from a salon in Canada needs express
  // consent (expressConsentOnly; the stricter reading, to be confirmed with the user).
  if (opts.expressOnly) return { ok: false, reason: "No express consent to marketing (Canada: a past visit isn't enough)" };
  if (c.lastVisitAt && c.lastVisitAt >= impliedSince(now)) return { ok: true, basis: "implied" };
  return { ok: false, reason: "No consent to marketing: no opt-in, and no purchase in the last two years" };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex = (u: string) => u.replace(/-/g, "");
const uuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

@Injectable()
export class MarketingConsentService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /** Our encryption key, used for this purpose only: no new secret to set. */
  private sign(body: string) {
    const key = createHmac("sha256", this.env.ENCRYPTION_KEY).update("unsubscribe-link").digest();
    return createHmac("sha256", key).update(body).digest("base64url").slice(0, 22);
  }

  /** A client's own unsubscribe link: no account, no expiry; it names nobody (the ids are opaque). */
  unsubscribeUrl(tenantId: string, clientId: string) {
    const body = `${hex(tenantId)}${hex(clientId)}`;
    return `${this.env.BOOKING_URL.replace(/\/$/, "")}/unsubscribe/${body}.${this.sign(body)}`;
  }

  private open(token: string): { tenantId: string; clientId: string } {
    const [body = "", sig = ""] = token.split(".");
    const want = this.sign(body);
    const ok = /^[0-9a-f]{64}$/i.test(body) && sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
    if (!ok) throw new NotFoundException({ code: "NOT_FOUND", message: "This unsubscribe link isn't valid" });
    const tenantId = uuid(body.slice(0, 32));
    const clientId = uuid(body.slice(32));
    if (!UUID.test(tenantId) || !UUID.test(clientId)) throw new NotFoundException({ code: "NOT_FOUND", message: "This unsubscribe link isn't valid" });
    return { tenantId, clientId };
  }

  /** May this client get marketing by this channel now? */
  async canMarket(tx: Tx, tenantId: string, clientId: string, channel: MarketingChannel, now = Date.now()): Promise<Consent> {
    const c = await tx.client.findFirst({
      where: { tenantId, id: clientId, deletedAt: null },
      select: CONSENT_FIELDS,
    });
    if (!c) return { ok: false, reason: "No such client" };
    return consentOf(c, channel, now);
  }

  /** The salon as a marketing message must name it: its name, an address, and a phone or its booking page. */
  async identity(tx: Tx, tenantId: string) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true } });
    const b = await tx.branch.findFirst({ where: { tenantId, deletedAt: null, isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { address: true, city: true, phone: true } });
    return {
      name: t.name,
      address: [b?.address, b?.city].filter(Boolean).join(", ") || null,
      phone: b?.phone ?? null,
      website: `${this.env.BOOKING_URL.replace(/\/$/, "")}/b/${t.slug}`,
    };
  }

  /** The end of a marketing message to this client: who sent it, how to reach them, and the unsubscribe link. */
  async footer(tx: Tx, tenantId: string, clientId: string, locale: MessageLocale) {
    return marketingFooter(locale, await this.identity(tx, tenantId), this.unsubscribeUrl(tenantId, clientId));
  }

  /** GET /public/unsubscribe/:token: whose list it is, and whether they're still on it. */
  async view(token: string) {
    const { tenantId, clientId } = this.open(token);
    return withTenant(this.prisma, tenantId, async (tx) => {
      const c = await tx.client.findFirst({ where: { tenantId, id: clientId }, select: { optInMarketing: true, optInEmail: true, optInSms: true, optInWhatsapp: true, marketingUnsubscribedAt: true } });
      if (!c) throw new NotFoundException({ code: "NOT_FOUND", message: "This unsubscribe link isn't valid" });
      const salon = await this.identity(tx, tenantId);
      return { salon: salon.name, website: salon.website, address: salon.address, phone: salon.phone, unsubscribed: Boolean(c.marketingUnsubscribedAt) && !c.optInMarketing && !c.optInEmail && !c.optInSms && !c.optInWhatsapp };
    });
  }

  /** POST /public/unsubscribe/:token: no more marketing from this salon, by any channel, from now. */
  async unsubscribe(token: string, ip: string) {
    const { tenantId, clientId } = this.open(token);
    await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.consent_source', 'unsubscribe_link', true)`;
      const c = await tx.client.findFirst({ where: { tenantId, id: clientId }, select: { id: true, marketingUnsubscribedAt: true } });
      if (!c) throw new NotFoundException({ code: "NOT_FOUND", message: "This unsubscribe link isn't valid" });
      await tx.client.update({
        where: { id: clientId },
        data: { optInMarketing: false, optInEmail: false, optInSms: false, optInWhatsapp: false, marketingUnsubscribedAt: c.marketingUnsubscribedAt ?? new Date() },
      });
      await this.audit.write(tx, { tenantId, userId: null, action: "client.unsubscribe", entity: "client", entityId: clientId, ip, diff: { source: "unsubscribe_link" } });
    });
    this.realtime.toTenant(tenantId, "clients.changed", { id: clientId });
    return this.view(token);
  }

  /** GET /clients/:id/marketing-consents: every change to a client's marketing opt-ins, newest first. */
  history(tenantId: string, userId: string, clientId: string) {
    return withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        const c = await tx.client.findFirst({ where: { tenantId, id: clientId, deletedAt: null }, select: { marketingUnsubscribedAt: true, lastVisitAt: true } });
        if (!c) throw new NotFoundException({ code: "NOT_FOUND", message: "Client not found" });
        const rows = await tx.marketingConsent.findMany({ where: { tenantId, clientId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100 });
        const users = await tx.user.findMany({ where: { id: { in: rows.map((r) => r.byUserId).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
        const name = new Map(users.map((u) => [u.id, u.name]));
        return {
          unsubscribedAt: c.marketingUnsubscribedAt?.toISOString() ?? null,
          impliedUntil: c.lastVisitAt ? impliedUntil(c.lastVisitAt).toISOString() : null,
          data: rows.map((r) => ({ id: r.id, channel: r.channel, granted: r.granted, source: r.source, wording: r.wording, by: r.byUserId ? (name.get(r.byUserId) ?? null) : null, at: r.createdAt.toISOString() })),
        };
      },
      { userId },
    );
  }
}
