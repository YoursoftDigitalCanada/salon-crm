// "Pay balance" (PLAN.md §2I "Deposits/payments in chat" and the e-bill's "Pay balance", review log #61). A sale that
// still owes money gets a link to the salon's own Stripe Checkout or Razorpay payment link for exactly what's left; the
// till can show it or send it to the client by WhatsApp (only inside Meta's 24 hours: a free-form message), a text or
// email. One open link per sale: a new one (the balance changed) cancels the old at the provider. Paid, the provider's
// signed webhook adds an online payment to the sale (refunded later through the same provider, like a deposit). A link
// paid after the sale was settled another way, or for more than is still owed, is given back at once.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleInit } from "@nestjs/common";
import { Prisma, type PrismaClient, withTenant } from "@salon/db";
import { messageLocale, PAY_LINK_TEXT, renderTemplate } from "@salon/domain";
import type { PayLinkCreate, PayLinkView, PaymentProviderName } from "@salon/shared";
import { randomUUID } from "node:crypto";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { emailMoney } from "../mail/templates";
import { NotifyService } from "../messaging/notify.service";
import { SalesService } from "../sales/sales.service";
import { PaymentsService } from "./payments.service";
import type { DepositEvent } from "./providers";

/** Stripe Checkout lives at most 24 hours: a little less, so the link never outlives its row. */
const LINK_MS = 23 * 3_600_000;
const WA_WINDOW_MS = 24 * 3_600_000;
const cents = (d: Prisma.Decimal | string) => Math.round(Number(d) * 100);
const fromCents = (c: number) => (c / 100).toFixed(2);
const system = (tenantId: string) => ({ userId: "", sessionId: "", tenantId, membershipId: "", role: "owner", perms: [], staffId: null, modules: [], ip: "" }) as unknown as TenantAuth;

type Row = { id: string; url: string; amount: Prisma.Decimal; currency: string; status: string; expiresAt: Date; paidAt: Date | null; createdAt: Date };
const present = (r: Row, sentTo?: PayLinkView["sentTo"]): PayLinkView => ({
  id: r.id,
  url: r.url,
  amount: r.amount.toFixed(2),
  currency: r.currency,
  status: r.status as PayLinkView["status"],
  expiresAt: r.expiresAt.toISOString(),
  paidAt: r.paidAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
  ...(sentTo ? { sentTo } : {}),
});

@Injectable()
export class PayLinksService implements OnModuleInit {
  private readonly log = new Logger("PayLinks");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly payments: PaymentsService,
    private readonly sales: SalesService,
    private readonly notify: NotifyService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  onModuleInit() {
    this.payments.onSaleEvent((tenantId, provider, e) => this.onEvent(tenantId, provider, e));
  }

  /** GET /sales/:id/pay-links: newest first. */
  async list(a: TenantAuth, saleId: string) {
    // Phase 17 isolation suite: a sale that isn't this salon's is 404, as on every other route (not an empty list).
    const rows = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => ((await tx.sale.findFirst({ where: { tenantId: a.tenantId, id: saleId }, select: { id: true } })) ? tx.paymentLink.findMany({ where: { tenantId: a.tenantId, saleId }, orderBy: { createdAt: "desc" }, take: 20 }) : null),
      { userId: a.userId },
    );
    if (!rows) throw new NotFoundException({ code: "NOT_FOUND", message: "Sale not found" });
    return { data: rows.map((r) => present(r)) };
  }

  /** POST /sales/:id/pay-link. Also asked by the system, with no user (a WhatsApp catalog order, review log #72). */
  async create(a: TenantAuth, saleId: string, d: PayLinkCreate): Promise<PayLinkView> {
    const found = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => ({
        t: await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, slug: true, currency: true, locale: true } }),
        s: await tx.sale.findFirst({
          where: { tenantId: a.tenantId, id: saleId },
          select: { id: true, status: true, total: true, paidTotal: true, client: { select: { id: true, firstName: true, lastName: true, email: true, phoneE164: true, locale: true, optInWhatsapp: true, deletedAt: true } } },
        }),
        open: await tx.paymentLink.findFirst({ where: { tenantId: a.tenantId, saleId, status: "open" } }),
      }),
      a.userId ? { userId: a.userId } : {},
    );
    const { t, s } = found;
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "Sale not found" });
    if (s.status !== "open" && s.status !== "partially_paid")
      throw new ConflictException({ code: "SALE_CLOSED", message: `This sale is ${s.status.replace("_", " ")}: nothing is left to pay` });
    const due = cents(s.total) - cents(s.paidTotal);
    if (due <= 0) throw new ConflictException({ code: "NOTHING_DUE", message: "Nothing is left to pay on this sale" });
    const c = s.client && !s.client.deletedAt ? s.client : null;
    // Where it goes, checked before anything is made.
    let to: string | null = null;
    if (d.send) {
      to = d.send === "email" ? (c?.email ?? null) : (c?.phoneE164 ?? null);
      if (!c || !to) {
        const message = d.send === "email" ? "The client has no email address" : "The client has no phone number";
        throw new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { send: [message] } });
      }
      if (d.send === "whatsapp" && !(await this.waOpen(a.tenantId, to)))
        throw new ConflictException({ code: "WHATSAPP_WINDOW_CLOSED", message: "WhatsApp takes a link only within 24 hours of the client's last message. Send it by text or email." });
    }
    // One open link per sale: the old one stops working first.
    if (found.open) {
      await this.payments.cancelCheckout(a.tenantId, found.open.provider, found.open.checkoutId);
      await withTenant(this.prisma, a.tenantId, (tx) => tx.paymentLink.updateMany({ where: { tenantId: a.tenantId, id: found.open!.id, status: "open" }, data: { status: "cancelled" } }));
    }
    const id = randomUUID();
    const reference = `S${saleId.replace(/-/g, "").slice(0, 7).toUpperCase()}`;
    const bookingPage = `${this.env.BOOKING_URL.replace(/\/$/, "")}/${t.slug}`;
    const expiresAt = new Date(Date.now() + LINK_MS);
    let checkout;
    try {
      checkout = await this.payments.checkout(a.tenantId, {
        amountCents: due,
        currency: t.currency,
        description: `Balance for your visit to ${t.name} (${reference})`.slice(0, 250),
        reference,
        tenantId: a.tenantId,
        saleId,
        key: `paylink-${id}`,
        customer: { name: c ? [c.firstName, c.lastName].filter(Boolean).join(" ") : t.name, email: c?.email ?? null, phone: c?.phoneE164 ?? null },
        successUrl: `${bookingPage}?paid=1`,
        cancelUrl: `${bookingPage}?paid=0`,
        expiresAt,
      });
    } catch (err) {
      this.log.error(`pay link for sale ${saleId} failed: ${String(err)}`);
      throw new ConflictException({ code: "PAYMENT_UNAVAILABLE", message: "Online payment isn't working right now. Try again in a few minutes, or take the payment at the till." });
    }
    if (!checkout) throw new ConflictException({ code: "PAYMENTS_NOT_CONNECTED", message: "Connect Stripe or Razorpay first (Settings → Payments)." });
    const row = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const r = await tx.paymentLink.create({
          data: { id, tenantId: a.tenantId, saleId, provider: checkout.provider, checkoutId: checkout.id, url: checkout.url, amount: new Prisma.Decimal(fromCents(due)), currency: t.currency, createdBy: a.userId || null, expiresAt },
        });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "sale.pay_link", entity: "sale", entityId: saleId, ip: a.ip, diff: { amount: fromCents(due), provider: checkout.provider, send: d.send ?? null } });
        return r;
      },
      a.userId ? { userId: a.userId } : {},
    );
    let sentTo: PayLinkView["sentTo"];
    if (d.send && c && to) {
      const locale = messageLocale(c.locale, t.locale);
      const text = PAY_LINK_TEXT[locale];
      const vars = { first_name: c.firstName, salon: t.name, amount: emailMoney(fromCents(due), t.currency, locale), link: checkout.url };
      await this.notify.notify(a.tenantId, {
        event: "payment_link",
        channel: d.send,
        recipient: to,
        dedupeKey: `pay_link:${id}:${d.send}`,
        subject: renderTemplate(text.subject, vars),
        body: renderTemplate(text.body, vars),
        clientId: c.id,
      });
      sentTo = { channel: d.send, to };
    }
    this.realtime.toTenant(a.tenantId, "sales.changed", { id: saleId });
    return present(row, sentTo);
  }

  /** Has this number written to the salon on WhatsApp in the last 24 hours (so a free-form message may go)? */
  private async waOpen(tenantId: string, phone: string) {
    const last = await withTenant(this.prisma, tenantId, (tx) =>
      tx.message.findFirst({
        where: { tenantId, direction: "inbound", conversation: { channel: "whatsapp", externalId: phone, deletedAt: null } },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
    );
    return Boolean(last && Date.now() - last.createdAt.getTime() < WA_WINDOW_MS);
  }

  /** A verified webhook for a sale's link: paid → an online payment on the sale; expired → the link is closed. */
  private async onEvent(tenantId: string, provider: PaymentProviderName, e: DepositEvent): Promise<boolean> {
    if (!e.checkoutId) return false;
    const link = await withTenant(this.prisma, tenantId, (tx) => tx.paymentLink.findFirst({ where: { tenantId, saleId: e.saleId!, checkoutId: e.checkoutId! } }));
    if (!link || link.provider !== provider) return false;
    if (e.kind === "expired") {
      const { count } = await withTenant(this.prisma, tenantId, (tx) => tx.paymentLink.updateMany({ where: { tenantId, id: link.id, status: "open" }, data: { status: "expired" } }));
      if (count) this.realtime.toTenant(tenantId, "sales.changed", { id: link.saleId });
      return count > 0;
    }
    // Paid: claimed once (a repeated webhook finds it no longer open, or already holding this payment).
    const paidCents = e.amountCents ?? cents(link.amount);
    const claimed = await withTenant(this.prisma, tenantId, (tx) =>
      tx.paymentLink.updateMany({ where: { tenantId, id: link.id, paymentId: null }, data: { paymentId: e.paymentId, paidAt: new Date() } }),
    );
    if (!claimed.count) return false;
    if (link.status === "open") {
      try {
        await this.sales.addPayments(system(tenantId), link.saleId, [{ method: "online", amount: fromCents(paidCents), reference: `${provider} ${e.paymentId ?? link.checkoutId}`.slice(0, 100) }], { provider, paymentId: e.paymentId });
        await withTenant(this.prisma, tenantId, (tx) => tx.paymentLink.update({ where: { id: link.id }, data: { status: "paid" } }));
        this.realtime.toTenant(tenantId, "sales.changed", { id: link.saleId });
        return true;
      } catch (err) {
        // Settled another way meanwhile, or the balance went down: the money can't stay.
        this.log.warn(`pay link ${link.id} paid but not added to the sale: ${String(err)}`);
      }
    }
    // Paid on a link that was replaced, expired, or couldn't be added: given back through the provider.
    let status = "refunded";
    try {
      if (!e.paymentId) throw new Error("no payment id");
      await withTenant(this.prisma, tenantId, (tx) => this.payments.refundProviderPayment(tx, tenantId, provider, e.paymentId!, paidCents));
    } catch (err) {
      status = "refund_failed";
      this.log.error(`pay link ${link.id} refund failed: ${String(err)}`);
    }
    await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.paymentLink.update({ where: { id: link.id }, data: { status } });
      await this.audit.write(tx, { tenantId, userId: null, action: status === "refunded" ? "sale.pay_link_refunded" : "sale.pay_link_refund_failed", entity: "sale", entityId: link.saleId, diff: { amount: fromCents(paidCents), paymentId: e.paymentId, why: "paid after the sale was settled or the link replaced" } });
    });
    this.realtime.toTenant(tenantId, "sales.changed", { id: link.saleId });
    return true;
  }
}
