// Receipts (PLAN.md §2G "Receipts: print (80 mm thermal), PDF, email, WhatsApp", §8 `GET /sales/:id/receipt.pdf`,
// `POST /sales/:id/send`). One layout, the 80 mm roll, serves printing (the till prints the PDF), downloading and the
// email attachment. Text messages and WhatsApp carry a signed link to the same PDF, so the client needs no account.
// WhatsApp here is "click to chat": the till opens WhatsApp with the message written, from the salon's own phone.
// The automatic WhatsApp e-bill (the approved `payment_receipt` template with this PDF on top) is EbillService, Phase 11.
import { BadGatewayException, BadRequestException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { type PrismaClient, tenantBySlug, type Tx, withTenant } from "@salon/db";
import type { SaleSendInput } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { safeEqual } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { MailService } from "../mail/mail.service";
import { SenderError } from "../mail/sender";
import { emailMoney, mails } from "../mail/templates";
import { SmsService } from "../sms/sms.service";
import { buildReceipt, receiptFileName, receiptKey, receiptLink } from "./receipt";
import { ReceiptPdf } from "./receipt-pdf";
import { SalesService } from "./sales.service";

export { ReceiptPdf };

const gone = () => new NotFoundException({ code: "NOT_FOUND", message: "Receipt not found" });

@Injectable()
export class ReceiptService {
  private readonly log = new Logger("Receipts");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly sales: SalesService,
    private readonly pdf: ReceiptPdf,
    private readonly mail: MailService,
    private readonly sms: SmsService,
    private readonly audit: AuditService,
  ) {}

  /** The key in a receipt link: only this salon's sale opens with it. */
  keyFor(tenantId: string, saleId: string): string {
    return receiptKey(this.env.REFRESH_TOKEN_PEPPER, tenantId, saleId);
  }

  private async load(tx: Tx, tenantId: string, saleId: string) {
    const sale = await this.sales.view(tx, tenantId, saleId);
    if (!sale) return null;
    const [tenant, settings, branch, staff, client] = await Promise.all([
      tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, locale: true, country: true, currency: true } }),
      tx.tenantSettings.findFirst({
        where: { tenantId },
        select: { legalName: true, gstin: true, gstHstNumber: true, qstNumber: true, receiptHeader: true, receiptFooter: true },
      }),
      tx.branch.findFirst({ where: { tenantId, id: sale.branchId }, select: { address: true, city: true, phone: true, timezone: true } }),
      tx.staff.findMany({ where: { tenantId, id: { in: sale.items.map((i) => i.staffId).filter((x): x is string => Boolean(x)) } }, select: { id: true, name: true } }),
      sale.client ? tx.client.findFirst({ where: { tenantId, id: sale.client.id }, select: { email: true, phoneE164: true, firstName: true } }) : null,
    ]);
    const doc = buildReceipt({ sale, tenant, settings, branch, staff: new Map(staff.map((s) => [s.id, s.name])) });
    return { sale, tenant, branch, client, doc };
  }

  private fileName(invoiceNo: string | null) {
    return receiptFileName(invoiceNo);
  }

  /** GET /sales/:id/receipt.pdf */
  async file(a: TenantAuth, saleId: string) {
    const r = await withTenant(this.prisma, a.tenantId, (tx) => this.load(tx, a.tenantId, saleId), { userId: a.userId });
    if (!r) throw gone();
    return { name: this.fileName(r.sale.invoiceNo), pdf: await this.pdf.render(r.doc) };
  }

  /** GET /public/:slug/receipts/:id.pdf?key=: the link sent to the client. The same 404 for every wrong part. */
  async publicFile(slug: string, saleId: string, key: string) {
    const tenantId = /^[0-9a-f-]{36}$/i.test(saleId) ? await tenantBySlug(this.prisma, slug) : null;
    if (!tenantId || !safeEqual(this.keyFor(tenantId, saleId), key)) throw gone();
    const r = await withTenant(this.prisma, tenantId, (tx) => this.load(tx, tenantId, saleId));
    if (!r) throw gone();
    return { name: this.fileName(r.sale.invoiceNo), pdf: await this.pdf.render(r.doc) };
  }

  /** POST /sales/:id/send: by email (PDF attached), text message (a link) or WhatsApp (a click-to-chat link the till opens). */
  async send(a: TenantAuth, saleId: string, d: SaleSendInput) {
    const r = await withTenant(this.prisma, a.tenantId, (tx) => this.load(tx, a.tenantId, saleId), { userId: a.userId });
    if (!r) throw gone();
    const to = d.to ?? (d.channel === "email" ? r.client?.email : r.client?.phoneE164) ?? null;
    if (!to) {
      const message = d.channel === "email" ? "The client has no email address: enter one" : "The client has no phone number: enter one";
      throw new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { to: [message] } });
    }
    const link = receiptLink(this.env.API_PUBLIC_URL, this.env.REFRESH_TOKEN_PEPPER, r.tenant.slug, a.tenantId, saleId);
    const total = emailMoney(r.sale.total, r.tenant.currency);
    const what = r.sale.invoiceNo ? `receipt ${r.sale.invoiceNo}` : "bill";
    const text = `${r.tenant.name}: thank you for your visit. Your ${what} (${total}): ${link}`;
    let whatsapp: string | undefined;
    try {
      if (d.channel === "email") {
        const pdf = await this.pdf.render(r.doc);
        await this.mail.sendAsSalon(
          a.tenantId,
          mails.receipt(r.tenant.name, to, {
            name: r.client?.firstName ?? null,
            invoiceNo: r.sale.invoiceNo,
            date: r.doc.date,
            total,
            link,
            pdf: { filename: this.fileName(r.sale.invoiceNo), content: pdf.toString("base64") },
          }),
        );
      } else if (d.channel === "sms") {
        await this.sms.send({ to, text, kind: "receipt", tenantId: a.tenantId });
      } else {
        whatsapp = `https://wa.me/${to.replace(/\D/g, "")}?text=${encodeURIComponent(text)}`;
      }
    } catch (err) {
      this.log.error(`receipt ${d.channel} for sale ${saleId} failed: ${String(err)}`);
      // Phase 18B: the salon's own mail server dropped the connection after taking the message: it may have arrived,
      // so the till isn't told to try again.
      if (err instanceof SenderError && err.delivery === "unknown")
        throw new BadGatewayException({ code: "SEND_UNCERTAIN", message: "Your email server didn't confirm the receipt; it may still arrive. Check with the client before sending it again." });
      throw new BadGatewayException({ code: "SEND_FAILED", message: "The receipt couldn't be sent. Try again in a moment." });
    }
    await this.audit.record({
      tenantId: a.tenantId,
      userId: a.userId || null,
      action: "sale.receipt_sent",
      entity: "sale",
      entityId: saleId,
      diff: { channel: d.channel, to: d.channel === "email" ? to.replace(/^(.).*@/, "$1***@") : `${to.slice(0, -4).replace(/\d/g, "*")}${to.slice(-4)}` },
    });
    return { channel: d.channel, to, ...(whatsapp ? { whatsapp } : {}) };
  }
}
