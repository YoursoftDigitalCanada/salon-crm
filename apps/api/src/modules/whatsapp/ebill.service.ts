// The WhatsApp e-bill (Phase 11, PLAN.md §2I "e-bill PDF on every sale", review log #58). When a sale is fully paid, a
// client who said yes to WhatsApp gets the salon's approved receipt template, with the bill's PDF at the top. Meta
// downloads it from the signed receipt link (the one texts carry), so the API must be reachable on the internet in
// production (API_PUBLIC_URL). Once per sale (the log's dedupe key); nothing without an opt-in or an approved template:
// the till's Email / Text / WhatsApp buttons stay for those.
import { Inject, Injectable, Logger } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { messageLocale, renderTemplate, waParams } from "@salon/domain";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { emailMoney } from "../mail/templates";
import { NotifyService } from "../messaging/notify.service";
import { receiptFileName, receiptLink } from "../sales/receipt";
import { WaTemplatesService } from "./wa-templates.service";

@Injectable()
export class EbillService {
  private readonly log = new Logger("Ebill");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly waTemplates: WaTemplatesService,
  ) {}

  /** After a sale is paid (and committed). Never throws: a message must never undo a sale. True when one was queued. */
  async onPaid(tenantId: string, saleId: string): Promise<boolean> {
    try {
      const id = await withTenant(this.prisma, tenantId, async (tx) => {
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, locale: true, currency: true, enabledModules: true, status: true } });
        if (!t.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(t.status)) return null;
        const sale = await tx.sale.findFirst({
          where: { tenantId, id: saleId },
          select: { invoiceNo: true, total: true, status: true, client: { select: { id: true, firstName: true, lastName: true, phoneE164: true, locale: true, optInWhatsapp: true, deletedAt: true } } },
        });
        const c = sale?.client;
        if (!sale || sale.status !== "paid" || !c || c.deletedAt || !c.optInWhatsapp || !c.phoneE164) return null;
        const locale = messageLocale(c.locale, t.locale);
        const wa = await this.waTemplates.approved(tx, tenantId, "payment_receipt", locale);
        if (!wa) return null;
        const vars = {
          first_name: c.firstName,
          client_name: [c.firstName, c.lastName].filter(Boolean).join(" "),
          salon: t.name,
          invoice: sale.invoiceNo,
          amount: emailMoney(sale.total.toString(), t.currency),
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
