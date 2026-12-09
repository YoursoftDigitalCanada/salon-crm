import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type DepositRule, depositCents, fromCents } from "@salon/domain";
import {
  type DepositStatus,
  depositOverrideSchema,
  type PaymentConnectionInput,
  type PaymentProviderName,
  PAYMENT_PROVIDERS,
} from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { AppointmentsService } from "../appointments/appointments.service";
import { MailService } from "../mail/mail.service";
import { emailDate, emailMoney, emailTime, mails } from "../mail/templates";
import { FakeDeposits } from "./fake";
import {
  type CheckoutInput,
  type DepositEvent,
  type DepositProvider,
  type ProviderConfig,
  RazorpayDeposits,
  StripeDeposits,
} from "./providers";

/** How long a booking waits for its deposit. The checkout closes a little earlier (Stripe: at least 30 minutes). */
export const HOLD_MS = 32 * 60_000;
const CHECKOUT_MS = 31 * 60_000;
const QUEUE = "deposits";
interface Job {
  tenantId: string;
  appointmentId: string;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Nobody is signed in when a client pays or a hold runs out: the audit row has no user. */
const systemCaller = (tenantId: string, ip = "") =>
  ({
    userId: "",
    sessionId: "",
    tenantId,
    membershipId: "",
    role: "owner",
    perms: ["appointments.all"],
    staffId: null,
    modules: [],
    ip,
  }) as unknown as TenantAuth;

export interface DepositView {
  amount: string;
  currency: string;
  status: DepositStatus;
  dueAt: string | null;
  paidAt: string | null;
  /** The checkout, while the deposit is still due. */
  payUrl: string | null;
}

/**
 * Booking deposits on the salon's own Stripe or Razorpay account (PLAN.md §0 "Booking deposits"): the salon connects
 * its keys; an online booking that needs a deposit is held (pending) while the client pays at the provider's checkout;
 * the provider's signed webhook marks it paid and confirms it; an unpaid hold is released after 32 minutes and its
 * time freed. A payment that arrives after the release is refunded.
 */
@Injectable()
export class PaymentsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Payments");
  private q?: OpenQueue<Job>;
  private readonly adapters: Record<PaymentProviderName, DepositProvider>;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly appointments: AppointmentsService,
    private readonly mail: MailService,
  ) {
    const real = { stripe: new StripeDeposits(), razorpay: new RazorpayDeposits() };
    const payUrl = (id: string) =>
      `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/dev/pay/${id}`;
    this.adapters =
      env.PAYMENTS_MODE === "fake"
        ? {
            stripe: new FakeDeposits(real.stripe, redis, payUrl),
            razorpay: new FakeDeposits(real.razorpay, redis, payUrl),
          }
        : real;
  }

  onModuleInit() {
    this.q = openQueue<Job>(
      this.env,
      QUEUE,
      (d) => this.release(d.tenantId, d.appointmentId, "expired").then(() => undefined),
      this.log,
    );
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  get fake() {
    return this.env.PAYMENTS_MODE === "fake";
  }

  webhookUrl(provider: PaymentProviderName, tenantId: string) {
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/webhooks/${provider}/${tenantId}`;
  }

  /* ---------------- the salon's connection ---------------- */

  /** The connected provider and its decrypted keys, or null. */
  async active(
    tx: Tx,
    tenantId: string,
  ): Promise<{ provider: PaymentProviderName; cfg: ProviderConfig; updatedAt: Date } | null> {
    const row = await tx.integration.findFirst({
      where: {
        tenantId,
        provider: { in: [...PAYMENT_PROVIDERS] },
        status: "connected",
        deletedAt: null,
        configEnc: { not: null },
      },
      orderBy: { updatedAt: "desc" },
    });
    if (!row?.configEnc) return null;
    const { provider: _p, ...cfg } = JSON.parse(
      decrypt(this.env.ENCRYPTION_KEY, row.configEnc),
    ) as PaymentConnectionInput;
    return {
      provider: row.provider as PaymentProviderName,
      cfg: cfg as ProviderConfig,
      updatedAt: row.updatedAt,
    };
  }

  private describe(tenantId: string, a: Awaited<ReturnType<PaymentsService["active"]>>) {
    const webhookUrls = {
      stripe: this.webhookUrl("stripe", tenantId),
      razorpay: this.webhookUrl("razorpay", tenantId),
    };
    if (!a)
      return {
        provider: null,
        connected: false,
        live: false,
        keyHint: null,
        connectedAt: null,
        webhookUrls,
        fake: this.fake,
      };
    const key = "secretKey" in a.cfg ? a.cfg.secretKey : a.cfg.keyId;
    return {
      provider: a.provider,
      connected: true,
      /** Live keys take real money; test keys don't. */
      live: /_live_/.test(key),
      keyHint: `…${key.slice(-4)}`,
      connectedAt: a.updatedAt.toISOString(),
      webhookUrls,
      fake: this.fake,
    };
  }

  /** GET /payments/connection */
  async connection(a: TenantAuth) {
    const act = await withTenant(this.prisma, a.tenantId, (tx) => this.active(tx, a.tenantId));
    return this.describe(a.tenantId, act);
  }

  /**
   * PUT /payments/connection: check the keys with the provider (live mode), then keep them encrypted. One provider at a
   * time: connecting one disconnects the other.
   */
  async connect(a: TenantAuth, d: PaymentConnectionInput) {
    const { provider, ...cfg } = d;
    if (!this.fake) {
      try {
        await this.adapters[provider].check(cfg as ProviderConfig);
      } catch (err) {
        this.log.warn(`${provider} key check failed for ${a.tenantId}: ${String(err)}`);
        throw new BadRequestException({
          code: "PAYMENT_KEYS_REJECTED",
          message: `${provider === "stripe" ? "Stripe" : "Razorpay"} didn't accept these keys. Check them and try again.`,
        });
      }
    }
    const configEnc = encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(d));
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.lock(tx, a.tenantId);
        await tx.integration.updateMany({
          where: {
            tenantId: a.tenantId,
            provider: { in: PAYMENT_PROVIDERS.filter((p) => p !== provider) },
          },
          data: { status: "disconnected", configEnc: null },
        });
        await tx.integration.upsert({
          where: { tenantId_provider: { tenantId: a.tenantId, provider } },
          create: { tenantId: a.tenantId, provider, configEnc, status: "connected" },
          update: { configEnc, status: "connected", deletedAt: null },
        });
        const key = "secretKey" in d ? d.secretKey : d.keyId;
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "payments.connect",
          entity: "integration",
          ip: a.ip,
          // Never the keys: which provider, and whether they're live.
          diff: { provider, live: /_live_/.test(key) },
        });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "payments" });
    return this.connection(a);
  }

  /** DELETE /payments/connection. Refused while a booking is waiting for its deposit (its webhook needs the keys). */
  async disconnect(a: TenantAuth) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.lock(tx, a.tenantId);
        const waiting = await tx.appointment.count({
          where: { tenantId: a.tenantId, depositStatus: "pending", deletedAt: null },
        });
        if (waiting)
          throw new ConflictException({
            code: "DEPOSITS_PENDING",
            message: `${waiting === 1 ? "A booking is" : `${waiting} bookings are`} waiting for a deposit. Try again in half an hour, once they're paid or released.`,
          });
        const { count } = await tx.integration.updateMany({
          where: {
            tenantId: a.tenantId,
            provider: { in: [...PAYMENT_PROVIDERS] },
            status: "connected",
          },
          data: { status: "disconnected", configEnc: null },
        });
        if (count)
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId,
            action: "payments.disconnect",
            entity: "integration",
            ip: a.ip,
          });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "payments" });
    return this.connection(a);
  }

  private lock(tx: Tx, tenantId: string) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:payments`}, 0))`;
  }

  /* ---------------- deposits on online bookings ---------------- */

  /** Whether online bookings for these services would need a deposit (before the booking exists). */
  async wouldNeedDeposit(tenantId: string, serviceIds: string[]): Promise<boolean> {
    return withTenant(this.prisma, tenantId, async (tx) => {
      if (!(await this.active(tx, tenantId))) return false;
      const s = await tx.bookingSettings.findFirst({
        where: { tenantId },
        select: { depositMode: true },
      });
      const services = await tx.service.findMany({
        where: { tenantId, id: { in: serviceIds } },
        select: { depositOverride: true },
      });
      const rules = services.map((x) => override(x.depositOverride));
      return rules.some((r) => (r ? r.mode !== "none" : (s?.depositMode ?? "none") !== "none"));
    });
  }

  /**
   * The booking was just made, held as pending: work out its deposit from what it really costs, open a checkout, and
   * queue the release. No deposit due (a free service): it's confirmed or left for the salon as usual. A provider that
   * fails releases the hold at once and answers 503: better no booking than one nobody can pay for.
   */
  async startDeposit(
    tenantId: string,
    appointmentId: string,
    o: {
      reference: string;
      salonName: string;
      currency: string;
      services: string;
      customer: { name: string; email: string | null; phone: string | null };
      manageBase: string;
    },
  ): Promise<DepositView | null> {
    const found = await withTenant(this.prisma, tenantId, async (tx) => {
      const act = await this.active(tx, tenantId);
      const s = await tx.bookingSettings.findFirst({
        where: { tenantId },
        select: { depositMode: true, depositValue: true, autoConfirm: true },
      });
      const items = await tx.appointmentItem.findMany({
        where: { tenantId, appointmentId, deletedAt: null },
        select: { price: true, service: { select: { depositOverride: true } } },
      });
      const policy: DepositRule = {
        mode: s?.depositMode ?? "none",
        value: (s?.depositValue ?? 0).toString(),
      };
      const cents = depositCents(
        items.map((i) => ({
          price: i.price.toString(),
          override: override(i.service.depositOverride),
        })),
        policy,
      );
      return { act, cents, autoConfirm: s?.autoConfirm ?? true };
    });
    if (!found.act || found.cents <= 0) {
      if (found.autoConfirm)
        await this.appointments.setStatus(systemCaller(tenantId), appointmentId, "confirm", {
          scope: "one",
        });
      return null;
    }
    const now = Date.now();
    const dueAt = new Date(now + HOLD_MS);
    let checkout: { id: string; url: string };
    try {
      checkout = await this.adapters[found.act.provider].createCheckout(found.act.cfg, {
        amountCents: found.cents,
        currency: o.currency,
        description: `Deposit for ${o.services} at ${o.salonName} (${o.reference})`.slice(0, 250),
        reference: o.reference,
        tenantId,
        appointmentId,
        key: `deposit-${appointmentId}`,
        customer: o.customer,
        successUrl: `${o.manageBase}/manage/${o.reference}?paid=1`,
        cancelUrl: `${o.manageBase}/manage/${o.reference}?paid=0`,
        expiresAt: new Date(now + CHECKOUT_MS),
      });
    } catch (err) {
      this.log.error(`checkout failed for ${tenantId}/${appointmentId}: ${String(err)}`);
      await this.appointments.setStatus(systemCaller(tenantId), appointmentId, "cancel", {
        reason: "Online payment was not available",
        scope: "one",
      });
      throw new ServiceUnavailableException({
        code: "PAYMENT_UNAVAILABLE",
        message:
          "Online payment isn't working right now, so the booking wasn't made. Please try again in a few minutes or call the salon.",
      });
    }
    await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.appointment.update({
        where: { id: appointmentId },
        data: {
          depositAmount: new Prisma.Decimal(fromCents(found.cents)),
          depositStatus: "pending",
          depositDueAt: dueAt,
          depositProvider: found.act!.provider,
          depositCheckoutId: checkout.id,
          depositCheckoutUrl: checkout.url,
        },
      });
      await this.audit.write(tx, {
        tenantId,
        userId: null,
        action: "appointment.deposit_requested",
        entity: "appointment",
        entityId: appointmentId,
        diff: {
          amount: fromCents(found.cents),
          provider: found.act!.provider,
          dueAt: dueAt.toISOString(),
        },
      });
    });
    await this.q?.queue.add(
      "deposit.release",
      { tenantId, appointmentId },
      { delay: HOLD_MS, jobId: `deposit-${tenantId}-${appointmentId}` },
    );
    return {
      amount: fromCents(found.cents),
      currency: o.currency,
      status: "pending",
      dueAt: dueAt.toISOString(),
      paidAt: null,
      payUrl: checkout.url,
    };
  }

  /**
   * Release an unpaid hold: the deposit is marked expired (only if still pending, so a payment and a release can't both
   * win), the booking cancelled (its time goes back to the calendar and the waitlist), and the checkout closed.
   * `expired`: the 32 minutes ran out (from the queue, or the provider said the checkout expired); `cancelled`: the
   * client cancelled it themselves.
   */
  async release(
    tenantId: string,
    appointmentId: string,
    why: "expired" | "cancelled",
  ): Promise<boolean> {
    const r = await withTenant(this.prisma, tenantId, async (tx) => {
      const { count } = await tx.appointment.updateMany({
        where: {
          tenantId,
          id: appointmentId,
          depositStatus: "pending",
          ...(why === "expired" ? { depositDueAt: { lte: new Date(Date.now() + 5_000) } } : {}),
        },
        data: { depositStatus: "expired", depositCheckoutUrl: null },
      });
      if (!count) return null;
      const a = await tx.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
        select: { status: true, depositProvider: true, depositCheckoutId: true },
      });
      await this.audit.write(tx, {
        tenantId,
        userId: null,
        action: "appointment.deposit_released",
        entity: "appointment",
        entityId: appointmentId,
        diff: { why },
      });
      return { ...a, act: await this.active(tx, tenantId) };
    });
    if (!r) return false;
    if (why === "expired" && (r.status === "pending" || r.status === "confirmed"))
      await this.appointments.setStatus(systemCaller(tenantId), appointmentId, "cancel", {
        reason: "Deposit not paid in time",
        scope: "one",
      });
    if (r.act && r.depositCheckoutId && r.act.provider === r.depositProvider)
      await this.adapters[r.act.provider]
        .cancelCheckout(r.act.cfg, r.depositCheckoutId)
        .catch((err: unknown) => this.log.warn(`checkout not closed: ${String(err)}`));
    return true;
  }

  /**
   * POST /webhooks/:provider/:tenantId: the provider's signed event, checked with the salon's own webhook secret.
   * Paid → the deposit is recorded (once: a repeat is a no-op) and the booking confirmed under the salon's rules;
   * paid after the hold was released → refunded at once; checkout expired → the hold is released.
   */
  async webhook(
    provider: string,
    tenantId: string,
    raw: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
  ) {
    if (!(PAYMENT_PROVIDERS as readonly string[]).includes(provider) || !UUID.test(tenantId))
      throw new NotFoundException({ code: "NOT_FOUND", message: "Unknown webhook" });
    const act = await withTenant(this.prisma, tenantId, (tx) => this.active(tx, tenantId));
    if (!act || act.provider !== provider)
      throw new NotFoundException({
        code: "NOT_FOUND",
        message: "Payments aren't connected for this salon",
      });
    if (!raw?.length)
      throw new BadRequestException({
        code: "INVALID_SIGNATURE",
        message: "Webhook signature doesn't match",
      });
    const e = this.adapters[act.provider].parseWebhook(act.cfg, raw, headers);
    // A sale's "Pay balance" link (review log #61), not a booking's deposit.
    if (e.saleId && UUID.test(e.saleId) && (!e.tenantId || e.tenantId === tenantId) && e.kind !== "ignored") {
      const handled = this.saleHandler ? await this.saleHandler(tenantId, act.provider, e) : false;
      return { received: true, handled };
    }
    if (
      e.kind === "ignored" ||
      !e.appointmentId ||
      !UUID.test(e.appointmentId) ||
      (e.tenantId && e.tenantId !== tenantId)
    )
      return { received: true, handled: false };
    if (e.kind === "expired") {
      const released = await this.releaseIfCheckout(tenantId, e);
      return { received: true, handled: released };
    }
    return { received: true, handled: await this.paid(tenantId, act, e) };
  }

  private async releaseIfCheckout(tenantId: string, e: DepositEvent) {
    const same = await withTenant(this.prisma, tenantId, (tx) =>
      tx.appointment.count({
        where: {
          tenantId,
          id: e.appointmentId!,
          depositCheckoutId: e.checkoutId,
          depositStatus: "pending",
        },
      }),
    );
    if (!same) return false;
    // The checkout can't be paid any more: no reason to keep holding the time.
    await withTenant(this.prisma, tenantId, (tx) =>
      tx.appointment.updateMany({
        where: { tenantId, id: e.appointmentId! },
        data: { depositDueAt: new Date() },
      }),
    );
    return this.release(tenantId, e.appointmentId!, "expired");
  }

  private async paid(
    tenantId: string,
    act: { provider: PaymentProviderName; cfg: ProviderConfig },
    e: DepositEvent,
  ): Promise<boolean> {
    const outcome = await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM appointments WHERE tenant_id = ${tenantId}::uuid AND id = ${e.appointmentId}::uuid FOR UPDATE`;
      const a = await tx.appointment.findFirst({
        where: { tenantId, id: e.appointmentId!, depositCheckoutId: e.checkoutId },
        select: {
          id: true,
          status: true,
          depositStatus: true,
          depositAmount: true,
          depositPaymentId: true,
        },
      });
      if (!a) return { kind: "unknown" as const };
      // The salon cancelled the booking while the client was paying: the money goes back (below).
      if (
        a.depositStatus === "pending" &&
        (a.status === "cancelled" || a.status === "no_show") &&
        e.paymentId
      ) {
        await tx.appointment.update({
          where: { id: a.id },
          data: {
            depositStatus: "expired",
            depositPaymentId: e.paymentId,
            depositCheckoutUrl: null,
          },
        });
        return { kind: "late" as const, amount: a.depositAmount.toFixed(2) };
      }
      if (a.depositStatus === "pending") {
        await tx.appointment.update({
          where: { id: a.id },
          data: {
            depositStatus: "paid",
            depositPaymentId: e.paymentId,
            depositPaidAt: new Date(),
            depositCheckoutUrl: null,
          },
        });
        await this.audit.write(tx, {
          tenantId,
          userId: null,
          action: "appointment.deposit_paid",
          entity: "appointment",
          entityId: a.id,
          diff: {
            amount: a.depositAmount.toFixed(2),
            provider: act.provider,
            paymentId: e.paymentId,
            eventId: e.id,
          },
        });
        const s = await tx.bookingSettings.findFirst({
          where: { tenantId },
          select: { autoConfirm: true },
        });
        return {
          kind: "paid" as const,
          confirm: a.status === "pending" && (s?.autoConfirm ?? true),
        };
      }
      // Paid after the hold was released: give the money back. Once (a repeat of this event finds it refunded).
      if (a.depositStatus === "expired" && e.paymentId && !a.depositPaymentId) {
        await tx.appointment.update({
          where: { id: a.id },
          data: { depositPaymentId: e.paymentId },
        });
        return { kind: "late" as const, amount: a.depositAmount.toFixed(2) };
      }
      return { kind: "repeat" as const };
    });
    if (outcome.kind === "paid") {
      // A booking the salon changed meanwhile (confirmed or cancelled it by hand) keeps its status: the payment stands.
      const confirmed = outcome.confirm
        ? await this.appointments
            .setStatus(systemCaller(tenantId), e.appointmentId!, "confirm", { scope: "one" })
            .then(
              () => true,
              (err: unknown) => (
                this.log.warn(`paid booking not confirmed: ${String(err)}`),
                false
              ),
            )
        : false;
      if (!confirmed)
        this.realtime.toTenant(tenantId, "appointments.changed", { id: e.appointmentId });
      await this.receipt(tenantId, e.appointmentId!).catch((err: unknown) =>
        this.log.warn(`deposit receipt not sent: ${String(err)}`),
      );
      return true;
    }
    if (outcome.kind === "late") {
      const cents = Math.round(Number(outcome.amount) * 100);
      const currency = e.currency ?? "CAD";
      let status: "refunded" | "refund_failed" = "refunded";
      let refundId: string | null = null;
      try {
        refundId = (
          await this.adapters[act.provider].refund(
            act.cfg,
            e.paymentId!,
            e.amountCents ?? cents,
            currency,
          )
        ).id;
      } catch (err) {
        status = "refund_failed";
        this.log.error(
          `late deposit refund failed for ${tenantId}/${e.appointmentId}: ${String(err)}`,
        );
      }
      await withTenant(this.prisma, tenantId, async (tx) => {
        await tx.appointment.update({
          where: { id: e.appointmentId! },
          data: { depositStatus: status },
        });
        await this.audit.write(tx, {
          tenantId,
          userId: null,
          action:
            status === "refunded"
              ? "appointment.deposit_refunded"
              : "appointment.deposit_refund_failed",
          entity: "appointment",
          entityId: e.appointmentId!,
          diff: { why: "paid after the hold was released", paymentId: e.paymentId, refundId },
        });
      });
      this.realtime.toTenant(tenantId, "appointments.changed", { id: e.appointmentId });
      return true;
    }
    return false;
  }

  private saleHandler?: (tenantId: string, provider: PaymentProviderName, e: DepositEvent) => Promise<boolean>;

  /** Who handles a verified webhook for a sale's payment link (PayLinksService; registered, so there's no import cycle). */
  onSaleEvent(fn: (tenantId: string, provider: PaymentProviderName, e: DepositEvent) => Promise<boolean>) {
    this.saleHandler = fn;
  }

  /** A checkout on the salon's own provider account (a sale's payment link). Null when payments aren't connected. */
  async checkout(tenantId: string, input: CheckoutInput): Promise<{ provider: PaymentProviderName; id: string; url: string } | null> {
    const act = await withTenant(this.prisma, tenantId, (tx) => this.active(tx, tenantId));
    if (!act) return null;
    const c = await this.adapters[act.provider].createCheckout(act.cfg, input);
    return { provider: act.provider, ...c };
  }

  /** Best effort: the checkout can't be paid any more (a newer link replaced it). */
  async cancelCheckout(tenantId: string, provider: string, checkoutId: string) {
    const act = await withTenant(this.prisma, tenantId, (tx) => this.active(tx, tenantId));
    if (!act || act.provider !== provider) return;
    await this.adapters[act.provider].cancelCheckout(act.cfg, checkoutId).catch((err: unknown) => this.log.warn(`checkout ${checkoutId} not cancelled: ${String(err)}`));
  }

  /**
   * Give a paid deposit back (the client cancelled online within the salon's window). Records refunded, or
   * refund_failed for the salon to sort out by hand.
   */
  async refundDeposit(
    tenantId: string,
    appointmentId: string,
    why: string,
  ): Promise<DepositStatus | null> {
    const r = await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM appointments WHERE tenant_id = ${tenantId}::uuid AND id = ${appointmentId}::uuid FOR UPDATE`;
      const a = await tx.appointment.findFirst({
        where: { tenantId, id: appointmentId, depositStatus: "paid" },
        select: { depositAmount: true, depositPaymentId: true, depositProvider: true },
      });
      const t = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { currency: true },
      });
      return a ? { a, currency: t.currency, act: await this.active(tx, tenantId) } : null;
    });
    if (!r) return null;
    let status: DepositStatus = "refunded";
    let refundId: string | null = null;
    try {
      if (!r.act || r.act.provider !== r.a.depositProvider || !r.a.depositPaymentId)
        throw new Error("payments are no longer connected");
      refundId = (
        await this.adapters[r.act.provider].refund(
          r.act.cfg,
          r.a.depositPaymentId,
          Math.round(Number(r.a.depositAmount) * 100),
          r.currency,
        )
      ).id;
    } catch (err) {
      status = "refund_failed";
      this.log.error(`deposit refund failed for ${tenantId}/${appointmentId}: ${String(err)}`);
    }
    await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.appointment.updateMany({
        where: { tenantId, id: appointmentId, depositStatus: "paid" },
        data: { depositStatus: status },
      });
      await this.audit.write(tx, {
        tenantId,
        userId: null,
        action:
          status === "refunded"
            ? "appointment.deposit_refunded"
            : "appointment.deposit_refund_failed",
        entity: "appointment",
        entityId: appointmentId,
        diff: {
          why,
          paymentId: r.a.depositPaymentId,
          refundId,
          amount: r.a.depositAmount.toFixed(2),
        },
      });
    });
    return status;
  }

  /**
   * Give back part or all of a payment taken through the salon's Stripe or Razorpay (a booking deposit counted at
   * checkout). Throws when the salon is no longer connected to that provider or the provider refuses; returns the
   * provider's refund id.
   */
  async refundProviderPayment(
    tx: Tx,
    tenantId: string,
    provider: string,
    providerPaymentId: string,
    cents: number,
  ): Promise<string> {
    const act = await this.active(tx, tenantId);
    if (!act || act.provider !== provider)
      throw new Error(`${provider} is no longer connected`);
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { currency: true } });
    return (await this.adapters[act.provider].refund(act.cfg, providerPaymentId, cents, t.currency)).id;
  }

  /** The client's emailed receipt, when we have their email. */
  private async receipt(tenantId: string, appointmentId: string) {
    const r = await withTenant(this.prisma, tenantId, async (tx) => ({
      t: await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true, slug: true, currency: true },
      }),
      a: await tx.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
        select: {
          refCode: true,
          startsAt: true,
          depositAmount: true,
          branch: { select: { timezone: true } },
          client: { select: { firstName: true, email: true } },
          appointmentItems: {
            where: { deletedAt: null },
            select: { service: { select: { name: true } } },
          },
        },
      }),
    }));
    const to = r.a.client?.email;
    if (!to) return;
    const iso = r.a.startsAt.toISOString();
    // Not held by the messaging rules (Phase 18F): a receipt for the client's own payment, as RULES_EXEMPT_EVENTS treats payment_receipt.
    this.mail.sendAsSalonInBackground(
      tenantId,
      mails.depositReceived(r.t.name, to, {
        firstName: r.a.client!.firstName,
        amount: emailMoney(r.a.depositAmount.toFixed(2), r.t.currency),
        serviceName: r.a.appointmentItems.map((i) => i.service.name).join(", "),
        date: emailDate(iso, r.a.branch.timezone),
        time: emailTime(iso, r.a.branch.timezone),
        ref: r.a.refCode,
        salonUrl: `${this.env.BOOKING_URL.replace(/\/$/, "")}/b/${r.t.slug}`,
      }),
    );
  }
}

/** A service's own deposit rule, or null to follow the salon's policy. */
function override(v: unknown): DepositRule | null {
  const p = depositOverrideSchema.safeParse(v);
  return p.success && p.data ? { mode: p.data.mode, value: p.data.value } : null;
}

/** What the client and the salon see of a booking's deposit. */
export function depositView(
  a: {
    depositAmount: { toFixed(n: number): string };
    depositStatus: string | null;
    depositDueAt: Date | null;
    depositPaidAt: Date | null;
    depositCheckoutUrl: string | null;
  },
  currency: string,
): DepositView | null {
  if (!a.depositStatus) return null;
  return {
    amount: a.depositAmount.toFixed(2),
    currency,
    status: a.depositStatus as DepositStatus,
    dueAt: a.depositStatus === "pending" ? (a.depositDueAt?.toISOString() ?? null) : null,
    paidAt: a.depositPaidAt?.toISOString() ?? null,
    payUrl: a.depositStatus === "pending" ? a.depositCheckoutUrl : null,
  };
}
