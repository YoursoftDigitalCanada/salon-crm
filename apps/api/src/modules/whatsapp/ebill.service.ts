// The WhatsApp e-bill (Phase 11, PLAN.md §2I "e-bill PDF on every sale", review log #58). When a sale is fully paid, a
// client who said yes to WhatsApp gets the salon's approved receipt template, with the bill's PDF at the top. Meta
// downloads it from the signed receipt link (the one texts carry), so the API must be reachable on the internet in
// production (API_PUBLIC_URL). Once per sale (the log's dedupe key); nothing without an opt-in or an approved template:
// the till's Email / Text / WhatsApp buttons stay for those.
// When WhatsApp fails (every try failed, or Meta later reports it undelivered), the bill goes by email instead
// (acceptance #17): the salon's email text for receipts with the same signed PDF link, once per sale, when the client
// has an email address. A client with none keeps the failed WhatsApp row in the log, which can be sent again by hand.
// Phase 17 (QA): in a salon that sends e-bills, a client who can't get WhatsApp (never opted in, or sent STOP) gets the
// bill by email at once; a household member without a number of their own gets it on the holder's number (reach.ts).
import { Inject, Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { messageLocale, renderTemplate, waParams } from "@salon/domain";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { emailMoney } from "../mail/templates";
import { type FailedMessage, NotifyService } from "../messaging/notify.service";
import { reachOf } from "../messaging/reach";
import { TemplatesService } from "../messaging/templates.service";
import { receiptFileName, receiptLink } from "../sales/receipt";
import { WaTemplatesService } from "./wa-templates.service";

@Injectable()
export class EbillService implements OnModuleInit {
  private readonly log = new Logger("Ebill");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly waTemplates: WaTemplatesService,
    private readonly templates: TemplatesService,
  ) {}

  onModuleInit() {
    this.notify.onFailed((m) => this.fallback(m));
  }

  /** The WhatsApp e-bill failed: the same bill by email. True when an email was queued. */
  async fallback(m: FailedMessage): Promise<boolean> {
    const saleId = m.event === "payment_receipt" && m.channel === "whatsapp" ? /^payment_receipt:([0-9a-f-]{36}):whatsapp$/.exec(m.dedupeKey)?.[1] : undefined;
    if (!saleId) return false;
    const tenantId = m.tenantId;
    const id = await withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, locale: true, currency: true } });
      const sale = await tx.sale.findFirst({
        where: { tenantId, id: saleId },
        select: { invoiceNo: true, total: true, client: { select: { id: true, firstName: true, lastName: true, email: true, locale: true, deletedAt: true } } },
      });
      const c = sale?.client;
      if (!sale || !c || c.deletedAt) return null;
      return this.byEmail(tx, tenantId, t, saleId, sale, c);
    });
    if (id) await this.notify.kick(tenantId, id);
    return Boolean(id);
  }

  /** The bill by email (the salon's email text for receipts, the signed PDF link), once per sale; null without an address. */
  private async byEmail(
    tx: Tx,
    tenantId: string,
    t: { name: string; slug: string; locale: string; currency: string },
    saleId: string,
    sale: { invoiceNo: string | null; total: { toString(): string } },
    c: { id: string; firstName: string; lastName: string | null; email: string | null; locale: string | null },
  ): Promise<string | null> {
    if (!c.email) return null;
    const locale = messageLocale(c.locale, t.locale);
    const text = await this.templates.compose(tx, tenantId, "payment_receipt", "email", locale, {
      first_name: c.firstName,
      client_name: [c.firstName, c.lastName].filter(Boolean).join(" "),
      salon: t.name,
      invoice: sale.invoiceNo,
      amount: emailMoney(sale.total.toString(), t.currency, locale),
    });
    return this.notify.add(tx, tenantId, {
      event: "payment_receipt",
      channel: "email",
      recipient: c.email,
      dedupeKey: `payment_receipt:${saleId}:email`,
      subject: text.subject,
      body: text.body,
      link: receiptLink(this.env.API_PUBLIC_URL, this.env.REFRESH_TOKEN_PEPPER, t.slug, tenantId, saleId),
      clientId: c.id,
    });
  }

  /** After a sale is paid (and committed). Never throws: a message must never undo a sale. True when one was queued. */
  async onPaid(tenantId: string, saleId: string): Promise<boolean> {
    try {
      const id = await withTenant(this.prisma, tenantId, async (tx) => {
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, locale: true, currency: true, enabledModules: true, status: true } });
        if (!t.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(t.status)) return null;
        const sale = await tx.sale.findFirst({
          where: { tenantId, id: saleId },
          select: {
            invoiceNo: true,
            total: true,
            status: true,
            client: { select: { id: true, firstName: true, lastName: true, email: true, phoneE164: true, locale: true, optInWhatsapp: true, telegramChatId: true, viberUserId: true, householdId: true, deletedAt: true } },
          },
        });
        if (!sale || sale.status !== "paid" || !sale.client || sale.client.deletedAt) return null;
        // A household member without a number: on the holder's number, by the holder's WhatsApp opt-in, in their own name.
        const c = await reachOf(tx, tenantId, sale.client);
        const locale = messageLocale(c.locale, t.locale);
        // A salon that sends e-bills (its template approved): WhatsApp to a client who said yes to it; otherwise (never
        // opted in, or a STOP since: Meta's opt-out) the same bill by email when the client has an address (QA, Phase 17).
        const wa = await this.waTemplates.approved(tx, tenantId, "payment_receipt", locale);
        if (!wa) return null;
        if (!c.optInWhatsapp || !c.phoneE164) return this.byEmail(tx, tenantId, t, saleId, sale, c);
        const vars = {
          first_name: c.firstName,
          client_name: [c.firstName, c.lastName].filter(Boolean).join(" "),
          salon: t.name,
          invoice: sale.invoiceNo,
          amount: emailMoney(sale.total.toString(), t.currency, locale),
        };
        return this.notify.add(tx, tenantId, {
          event: "payment_receipt",
          channel: "whatsapp",
          recipient: c.phoneE164,
          dedupeKey: `payment_receipt:${saleId}:whatsapp`,
          body: renderTemplate(wa.text, vars),
          clientId: c.id,
          payload: {
            template: wa.name,
            language: wa.language,
            params: waParams(wa.params, vars),
            buttons: [],
            document: { link: receiptLink(this.env.API_PUBLIC_URL, this.env.REFRESH_TOKEN_PEPPER, t.slug, tenantId, saleId), filename: receiptFileName(sale.invoiceNo) },
          },
        });
      });
      if (id) await this.notify.kick(tenantId, id);
      return Boolean(id);
    } catch (err) {
      this.log.warn(`e-bill for sale ${saleId} not queued: ${String(err)}`);
      return false;
    }
  }
}
