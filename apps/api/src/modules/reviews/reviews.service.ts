// Reviews (PLAN.md §D "Post-visit review request + rating collection", §7 POST /public/:slug/reviews, §11 feedback).
// Pronto and the agent repo have no reviews, so this is our design from PLAN: one review per visit, from the client's
// manage link or a review link mailed after the visit; 4–5 stars are offered the salon's Google page, 1–2 stars become a
// task for the manager; the salon shows or hides each one on its page and may reply.
import { createHmac } from "node:crypto";
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { messageLocale, renderTemplate, waParams, waPayloadsFor } from "@salon/domain";
import { PG, pgErrorCode, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  type PublicReview,
  type PublicReviewList,
  REVIEW_HAPPY_MIN,
  REVIEW_UNHAPPY_MAX,
  REVIEW_WINDOW_DAYS,
  type ReviewQuery,
  type ReviewUpdate,
} from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { BruteForceService } from "../../common/brute-force.service";
import { safeEqual, sha256Hex } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { ChannelsService } from "../channels/channels.service";
import { MailService } from "../mail/mail.service";
import { clientChannels, visitWhen } from "../messaging/events.service";
import { NotifyService } from "../messaging/notify.service";
import { messagingRules, MessagingRulesService } from "../messaging/rules.service";
import { TemplatesService } from "../messaging/templates.service";
import { WaTemplatesService } from "../whatsapp/wa-templates.service";
import { emailDate, mails } from "../mail/templates";
import { NotifyUserService } from "../notify-user/notify-user.service";

const QUEUE = "reviews";
const DAY = 86_400_000;
interface Job {
  tenantId: string;
  appointmentId: string;
}

/** What a review needs to know of the visit it is for. */
const VISIT_SELECT = {
  id: true,
  refCode: true,
  status: true,
  startsAt: true,
  endsAt: true,
  clientId: true,
  client: { select: { firstName: true } },
  branch: { select: { timezone: true } },
  appointmentItems: {
    where: { deletedAt: null },
    orderBy: { startsAt: "asc" },
    select: {
      staffId: true,
      service: { select: { name: true } },
      staff: { select: { name: true } },
    },
  },
  reviews: { where: { deletedAt: null }, select: { id: true, rating: true } },
} as const;
type Visit = {
  id: string;
  refCode: string;
  clientId: string | null;
  client: { firstName: string } | null;
  appointmentItems: Array<{ staffId: string; service: { name: string }; staff: { name: string } }>;
};

const noVisit = () =>
  new NotFoundException({ code: "NOT_FOUND", message: "We couldn't find that visit" });
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Review not found" });
/** "Ann R." — what the salon's page shows of a reviewer. */
const shortName = (c: { firstName: string; lastName: string | null } | null) =>
  c ? `${c.firstName}${c.lastName ? ` ${c.lastName.trim()[0]?.toUpperCase()}.` : ""}` : null;

type Row = {
  id: string;
  rating: number;
  comment: string | null;
  isPublic: boolean;
  repliedText: string | null;
  repliedAt: Date | null;
  source: string;
  createdAt: Date;
  appointmentId: string | null;
  staffId: string | null;
  clientId: string | null;
  client: { firstName: string; lastName: string | null } | null;
  staff: { name: string } | null;
  appointment: { refCode: string; startsAt: Date } | null;
};
const include = {
  client: { select: { firstName: true, lastName: true } },
  staff: { select: { name: true } },
  appointment: { select: { refCode: true, startsAt: true } },
} as const;

function present(r: Row) {
  return {
    id: r.id,
    rating: r.rating,
    comment: r.comment,
    isPublic: r.isPublic,
    reply: r.repliedText,
    repliedAt: r.repliedAt?.toISOString() ?? null,
    source: r.source,
    createdAt: r.createdAt.toISOString(),
    clientId: r.clientId,
    clientName: r.client ? [r.client.firstName, r.client.lastName].filter(Boolean).join(" ") : null,
    staffId: r.staffId,
    staffName: r.staff?.name ?? null,
    appointmentId: r.appointmentId,
    refCode: r.appointment?.refCode ?? null,
    visitAt: r.appointment?.startsAt.toISOString() ?? null,
  };
}

@Injectable()
export class ReviewsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Reviews");
  private q: OpenQueue<Job> | null = null;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly audit: AuditService,
    private readonly bf: BruteForceService,
    private readonly mail: MailService,
    private readonly channels: ChannelsService,
    private readonly notify: NotifyService,
    private readonly templates: TemplatesService,
    private readonly waTemplates: WaTemplatesService,
    private readonly notifier: NotifyUserService,
    private readonly rules: MessagingRulesService,
  ) {}

  onModuleInit() {
    this.q = openQueue<Job>(
      this.env,
      QUEUE,
      async (d) => {
        await this.request(d.tenantId, d.appointmentId);
      },
      this.log,
    );
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  /** The review link's key for a visit: an HMAC, so nothing is stored and it can't be guessed or moved to another visit. */
  keyFor(tenantId: string, appointmentId: string): string {
    return createHmac("sha256", this.env.REFRESH_TOKEN_PEPPER)
      .update(`review:${tenantId}:${appointmentId}`)
      .digest("base64url");
  }

  /* ---------------- after a visit ---------------- */

  /**
   * A visit was completed: ask for a review later (the salon's delay, 2 hours by default; PLAN.md §11 "completed + 2h").
   * Never throws: a missed request is only a missed request.
   */
  async visitCompleted(tenantId: string, appointmentId: string): Promise<void> {
    try {
      const s = await withTenant(this.prisma, tenantId, (tx) =>
        tx.bookingSettings.findFirst({
          where: { tenantId },
          select: { reviewRequests: true, reviewRequestDelayH: true },
        }),
      );
      if (s && !s.reviewRequests) return;
      await this.q?.queue.add(
        "review.request",
        { tenantId, appointmentId },
        {
          delay: (s?.reviewRequestDelayH ?? 2) * 3_600_000,
          jobId: `review-${tenantId}-${appointmentId}`,
        },
      );
    } catch (err) {
      this.log.warn(`review request not queued: ${String(err)}`);
    }
  }

  /**
   * Send the review request: once per visit (marked first, so two runs can't both send), only for a visit still
   * completed and not yet reviewed, and only when the salon still asks. By email with the review link, and on the
   * client's chat channel (review log #64): WhatsApp with the 1–5 rating buttons when they opted in and the salon's
   * template is approved, else their Telegram, Viber or a text with the link.
   */
  async request(tenantId: string, appointmentId: string): Promise<"sent" | "skipped"> {
    const found = await withTenant(this.prisma, tenantId, async (tx) => {
      const settings = await tx.bookingSettings.findFirst({
        where: { tenantId },
        select: { reviewRequests: true },
      });
      if (settings && !settings.reviewRequests) return null;
      const marked = await tx.appointment.updateMany({
        where: {
          tenantId,
          id: appointmentId,
          deletedAt: null,
          status: "completed",
          reviewRequestedAt: null,
        },
        data: { reviewRequestedAt: new Date() },
      });
      if (!marked.count) return null;
      const a = await tx.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
        select: {
          id: true,
          refCode: true,
          startsAt: true,
          client: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              phoneE164: true,
              locale: true,
              telegramChatId: true,
              viberUserId: true,
              optInWhatsapp: true,
              deletedAt: true,
            },
          },
          branch: { select: { timezone: true, address: true, city: true } },
          appointmentItems: {
            where: { deletedAt: null },
            orderBy: { startsAt: "asc" },
            select: { service: { select: { name: true } }, staff: { select: { name: true } } },
          },
          reviews: { where: { deletedAt: null }, select: { id: true } },
        },
      });
      const c = a.client;
      if (a.reviews.length || !c || c.deletedAt) return null;
      const t = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true, slug: true, locale: true, country: true, enabledModules: true, status: true },
      });
      const link = `${this.env.BOOKING_URL.replace(/\/$/, "")}/review/${t.slug}/${a.refCode}?token=${this.keyFor(tenantId, appointmentId)}`;
      // The chat channel goes through the notification log like the booking messages (the salon's text, its language).
      const ids: string[] = [];
      const live = t.enabledModules.includes("notifications") && ["trial", "active", "past_due"].includes(t.status);
      const chat = live ? await clientChannels(tx, this.channels, tenantId, c, { email: false }) : [];
      if (chat.length) {
        const locale = messageLocale(c.locale, t.locale);
        const vars = {
          first_name: c.firstName,
          client_name: [c.firstName, c.lastName].filter(Boolean).join(" "),
          salon: t.name,
          service: [...new Set(a.appointmentItems.map((i) => i.service.name))].join(", "),
          staff: [...new Set(a.appointmentItems.map((i) => i.staff.name))].join(", "),
          ...visitWhen(a.startsAt, a.branch.timezone, locale, t.country),
          address: [a.branch.address, a.branch.city].filter(Boolean).join(", "),
        };
        const key = `review_request:${a.id}`;
        // Phase 18F: WhatsApp instead of a text as before, then the owner's channels for today (Settings → Messaging rules).
        const waOk = c.optInWhatsapp && c.phoneE164 && chat.some((t) => t.channel === "sms") ? Boolean(await this.waTemplates.approved(tx, tenantId, "review_request", locale, c.phoneE164)) : false;
        const routed = await this.rules.byDay(
          tx,
          tenantId,
          chat.map((t) => (waOk && t.channel === "sms" ? { ...t, channel: "whatsapp" as const } : t)),
          { phone: c.phoneE164, whatsapp: waOk, tz: a.branch.timezone },
        );
        for (const to of routed) {
          const wa = to.channel === "whatsapp" ? await this.waTemplates.approved(tx, tenantId, "review_request", locale, c.phoneE164) : null;
          if (to.channel === "whatsapp" && !wa) continue;
          const own = to.channel as Exclude<typeof to.channel, "whatsapp">;
          const id = wa
            ? await this.notify.add(tx, tenantId, {
                event: "review_request",
                channel: "whatsapp",
                recipient: to.recipient,
                dedupeKey: `${key}:whatsapp`,
                body: renderTemplate(wa.text, vars),
                clientId: c.id,
                appointmentId: a.id,
                payload: {
                  template: wa.name,
                  language: wa.language,
                  params: waParams(wa.params, vars),
                  buttons: waPayloadsFor("review_request", a.id, wa.buttons),
                },
              })
            : await this.notify.add(tx, tenantId, {
                event: "review_request",
                channel: own,
                recipient: to.recipient,
                dedupeKey: `${key}:${own}`,
                body: (await this.templates.compose(tx, tenantId, "review_request", own, locale, vars)).body,
                link,
                clientId: c.id,
                appointmentId: a.id,
              });
          if (id) ids.push(id);
        }
      }
      // Phase 18F: the review email goes outside the message log, so the owner's rules are asked here: not with
      // automated messages turned off, nor on a day whose channels have no email.
      const rules = await messagingRules(tx, tenantId);
      const emailOk =
        Boolean(c.email) && rules.automatedOn && (await this.rules.byDay(tx, tenantId, [{ channel: "email", recipient: c.email ?? "" }], { phone: null, whatsapp: false, tz: a.branch.timezone })).length > 0;
      if (!emailOk && !ids.length) return null;
      return { a, c, t, link, ids, emailOk };
    });
    if (!found) return "skipped";
    const { a, c, t, link, ids, emailOk } = found;
    for (const id of ids) await this.notify.kick(tenantId, id);
    if (c.email && emailOk)
      this.mail.sendAsSalonInBackground(
        tenantId,
        mails.reviewRequest(t.name, c.email, {
          firstName: c.firstName,
          services: a.appointmentItems.map((i) => i.service.name).join(", "),
          date: emailDate(a.startsAt.toISOString(), a.branch.timezone),
          link,
        }),
      );
    return "sent";
  }

  /**
   * A rating button tapped in WhatsApp (review log #64): the visit's own client, from the number the request went to,
   * rates it like the review page would, without words and not published (the salon decides that). Returns which
   * answer the client gets, with the Google link for a happy one.
   */
  async fromWhatsApp(
    tenantId: string,
    tap: { appointmentId: string; rating: number; from: string },
  ): Promise<
    | { kind: "not_theirs" }
    | { kind: "already" | "gone" | "sorry" | "thanks" | "google"; link: string | null; client: { id: string; firstName: string; phoneE164: string; locale: string | null } }
  > {
    try {
      return await withTenant(this.prisma, tenantId, async (tx) => {
        const a = await tx.appointment.findFirst({
          where: { tenantId, id: tap.appointmentId, deletedAt: null },
          select: {
            ...VISIT_SELECT,
            client: { select: { id: true, firstName: true, phoneE164: true, locale: true } },
          },
        });
        if (!a?.client?.phoneE164 || a.client.phoneE164 !== tap.from) return { kind: "not_theirs" as const };
        const client = { ...a.client, phoneE164: a.client.phoneE164 };
        const state = this.state(a);
        if (state !== "open") return { kind: state === "reviewed" ? ("already" as const) : ("gone" as const), link: null, client };
        const out = await this.record(tx, tenantId, a, { rating: tap.rating, comment: null, isPublic: false, source: "whatsapp", ip: null });
        return {
          kind: out.googleReviewUrl ? ("google" as const) : tap.rating <= REVIEW_UNHAPPY_MAX ? ("sorry" as const) : ("thanks" as const),
          link: out.googleReviewUrl,
          client,
        };
      });
    } catch (err) {
      // Two taps at once: the other one recorded it.
      if (pgErrorCode(err) === PG.uniqueViolation) return this.fromWhatsApp(tenantId, tap);
      throw err;
    }
  }

  /**
   * Feedback told to the phone receptionist (review log #75): the caller's own visit (the one they name, else their
   * last finished one), rated like a WhatsApp button would be: not published, and an unhappy one is a task for the
   * manager and an alert for the owners.
   */
  async fromCall(tenantId: string, d: { phone: string; ref?: string; rating: number; comment?: string }): Promise<{ saved: boolean; followUp: boolean }> {
    try {
      const out = await withTenant(this.prisma, tenantId, async (tx) => {
        const client = await tx.client.findFirst({ where: { tenantId, phoneE164: d.phone, deletedAt: null }, select: { id: true } });
        if (!client) throw new Error("The caller has no visit at this salon to rate");
        const a = await tx.appointment.findFirst({
          where: { tenantId, clientId: client.id, deletedAt: null, ...(d.ref ? { refCode: d.ref } : { status: "completed" }) },
          orderBy: { startsAt: "desc" },
          select: VISIT_SELECT,
        });
        if (!a) throw new Error(d.ref ? "No visit of the caller's has that reference" : "The caller has no finished visit to rate");
        const state = this.state(a);
        if (state === "reviewed") throw new Error("That visit has already been rated");
        if (state !== "open") throw new Error(state === "not_yet" ? "That visit hasn't happened yet" : "That visit was too long ago to rate");
        await this.record(tx, tenantId, a, { rating: d.rating, comment: d.comment?.trim() || null, isPublic: false, source: "voice", ip: null });
        return { saved: true, followUp: d.rating <= REVIEW_UNHAPPY_MAX };
      });
      return out;
    } catch (err) {
      if (pgErrorCode(err) === PG.uniqueViolation) throw new Error("That visit has already been rated");
      throw err;
    }
  }

  /**
   * A review for a visit, from the review page or WhatsApp: audited; an unhappy one (1–2 stars) is a task for the
   * manager and an alert in the owners' bell (PLAN.md §2I "≤2 → task for manager + owner alert"); a happy one is
   * offered the salon's Google page.
   */
  private async record(
    tx: Tx,
    tenantId: string,
    a: Visit,
    r: { rating: number; comment: string | null; isPublic: boolean; source: "web" | "whatsapp" | "voice"; ip: string | null },
  ) {
    const staffId = a.appointmentItems[0]?.staffId ?? null;
    const review = await tx.review.create({
      data: {
        tenantId,
        clientId: a.clientId,
        appointmentId: a.id,
        staffId,
        rating: r.rating,
        comment: r.comment,
        isPublic: r.isPublic,
        source: r.source,
      },
    });
    await this.audit.write(tx, {
      tenantId,
      userId: null,
      action: "review.create",
      entity: "review",
      entityId: review.id,
      ip: r.ip,
      diff: { rating: r.rating, appointmentId: a.id, isPublic: r.isPublic, source: r.source },
    });
    if (r.rating <= REVIEW_UNHAPPY_MAX) {
      const who = a.client?.firstName ?? "A client";
      const visitText = `Booking ${a.refCode}: ${a.appointmentItems.map((i) => `${i.service.name} with ${i.staff.name}`).join(", ")}`;
      await tx.task.create({
        data: {
          tenantId,
          title: `${who} rated their visit ${r.rating}★: call them back`,
          description: [visitText, r.comment ? `"${r.comment}"` : null].filter(Boolean).join("\n"),
          priority: "high",
          clientId: a.clientId,
          appointmentId: a.id,
          dueAt: new Date(Date.now() + DAY),
        },
      });
      // The owners' bell (and their devices), once this commits (Phase 14: through the notifier).
      await this.notifier.notify(tx, {
        tenantId,
        userIds: await this.notifier.membersWithRoles(tx, tenantId, ["owner"]),
        type: "review_unhappy",
        title: `${who} rated their visit ${r.rating}★`,
        body: r.comment ? `${visitText}. "${r.comment}"` : visitText,
        link: "/reviews",
      });
    }
    const settings = await tx.bookingSettings.findFirst({
      where: { tenantId },
      select: { googleReviewUrl: true },
    });
    /** Happy clients are asked to say it on Google too (PLAN.md §11). */
    return { googleReviewUrl: r.rating >= REVIEW_HAPPY_MIN ? (settings?.googleReviewUrl ?? null) : null };
  }

  /* ---------------- public ---------------- */

  /** The visit behind a review or manage link: the ref in the salon, and the token is its manage token or review key. */
  private async visit(tx: Tx, tenantId: string, ref: string, token: string) {
    const a = await tx.appointment.findFirst({
      where: { tenantId, refCode: ref.toUpperCase(), deletedAt: null },
      select: { ...VISIT_SELECT, manageTokenHash: true },
    });
    if (!a) throw noVisit();
    const byManage = a.manageTokenHash !== null && safeEqual(a.manageTokenHash, sha256Hex(token));
    if (!byManage && !safeEqual(this.keyFor(tenantId, a.id), token)) throw noVisit();
    return a;
  }

  /** Can this visit be reviewed now? */
  private state(a: { status: string; endsAt: Date; reviews: unknown[] }) {
    if (a.reviews.length) return "reviewed" as const;
    if (a.status !== "completed") return "not_yet" as const;
    if (Date.now() - a.endsAt.getTime() > REVIEW_WINDOW_DAYS * DAY) return "too_late" as const;
    return "open" as const;
  }

  /** GET /public/:slug/review/:ref?token=: what the review page shows before the stars. */
  async page(tenantId: string, ref: string, token: string, ip: string) {
    // A read: if Redis is down it is let through (SECURITY.md "Rate limits"); posting a review is not.
    await this.bf.consume("public-review-look", ip, { max: 60, windowS: 600 }, { failOpen: true });
    return withTenant(this.prisma, tenantId, async (tx) => {
      const a = await this.visit(tx, tenantId, ref, token);
      const t = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true, slug: true, logoUrl: true },
      });
      return {
        salon: t,
        ref: a.refCode,
        firstName: a.client?.firstName ?? null,
        visitAt: a.startsAt.toISOString(),
        timezone: a.branch.timezone,
        services: a.appointmentItems.map((i) => i.service.name),
        staff: [...new Set(a.appointmentItems.map((i) => i.staff.name))],
        state: this.state(a),
        rating: a.reviews[0]?.rating ?? null,
      };
    });
  }

  /**
   * POST /public/:slug/reviews: the client's stars and words. Once per visit (409 ALREADY_REVIEWED, also when two
   * arrive at once), only after the visit is completed (409 NOT_YET) and up to 60 days after (409 TOO_LATE).
   */
  async submit(tenantId: string, body: PublicReview, ip: string) {
    await this.bf.consume("public-review", ip, { max: 10, windowS: 600 });
    try {
      const out = await withTenant(this.prisma, tenantId, async (tx) => {
        const a = await this.visit(tx, tenantId, body.ref, body.token);
        const state = this.state(a);
        if (state === "reviewed")
          throw new ConflictException({
            code: "ALREADY_REVIEWED",
            message: "You've already reviewed this visit. Thank you!",
          });
        if (state === "not_yet")
          throw new ConflictException({
            code: "NOT_YET",
            message: "You can review your visit once it's over",
          });
        if (state === "too_late")
          throw new ConflictException({
            code: "TOO_LATE",
            message: "It's been too long since this visit to review it",
          });
        const out = await this.record(tx, tenantId, a, {
          rating: body.rating,
          comment: body.comment ?? null,
          isPublic: body.publish,
          source: "web",
          ip,
        });
        return { thanks: true, googleReviewUrl: out.googleReviewUrl };
      });
      return out;
    } catch (err) {
      if (pgErrorCode(err) === PG.uniqueViolation)
        throw new ConflictException({
          code: "ALREADY_REVIEWED",
          message: "You've already reviewed this visit. Thank you!",
        });
      throw err;
    }
  }

  /** GET /public/:slug/reviews: published reviews, newest first, with the average of them. */
  async published(tenantId: string, q: PublicReviewList) {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const where = { tenantId, deletedAt: null, isPublic: true };
      const [rows, agg] = await Promise.all([
        tx.review.findMany({
          where: { ...where, ...(q.before ? { createdAt: { lt: new Date(q.before) } } : {}) },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: q.limit,
          include,
        }),
        tx.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } }),
      ]);
      return {
        average: agg._avg.rating === null ? null : Math.round(agg._avg.rating * 10) / 10,
        count: agg._count._all,
        data: rows.map((r) => ({
          id: r.id,
          rating: r.rating,
          comment: r.comment,
          name: shortName(r.client),
          staffName: r.staff?.name ?? null,
          createdAt: r.createdAt.toISOString(),
          reply: r.repliedText,
        })),
        next: rows.length === q.limit ? rows[rows.length - 1]!.createdAt.toISOString() : null,
      };
    });
  }

  /* ---------------- the salon ---------------- */

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** GET /reviews: every review, newest first, with the average and count per star. */
  async list(a: TenantAuth, q: ReviewQuery) {
    return this.tx(a, async (tx) => {
      const base = { tenantId: a.tenantId, deletedAt: null };
      const where = {
        ...base,
        ...(q.rating ? { rating: q.rating } : {}),
        ...(q.staffId ? { staffId: q.staffId } : {}),
        ...(q.isPublic !== undefined ? { isPublic: q.isPublic } : {}),
        ...(q.before ? { createdAt: { lt: new Date(q.before) } } : {}),
      };
      const [rows, stars] = await Promise.all([
        tx.review.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: q.limit,
          include,
        }),
        tx.review.groupBy({ by: ["rating"], where: base, _count: { _all: true } }),
      ]);
      const count = stars.reduce((n, s) => n + s._count._all, 0);
      const sum = stars.reduce((n, s) => n + s.rating * s._count._all, 0);
      return {
        average: count ? Math.round((sum / count) * 10) / 10 : null,
        count,
        byRating: Object.fromEntries(
          [1, 2, 3, 4, 5].map((n) => [n, stars.find((s) => s.rating === n)?._count._all ?? 0]),
        ),
        data: (rows as Row[]).map(present),
        next: rows.length === q.limit ? rows[rows.length - 1]!.createdAt.toISOString() : null,
      };
    });
  }

  /** PATCH /reviews/:id: show or hide it on the salon's page; reply (or take the reply away). Audited. */
  async update(a: TenantAuth, id: string, d: ReviewUpdate) {
    return this.tx(a, async (tx) => {
      const r = await tx.review.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!r) throw notFound();
      const data = {
        ...(d.isPublic !== undefined ? { isPublic: d.isPublic } : {}),
        ...(d.reply !== undefined
          ? { repliedText: d.reply, repliedAt: d.reply ? new Date() : null }
          : {}),
      };
      const next = (await tx.review.update({ where: { id: r.id }, data, include })) as Row;
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "review.update",
        entity: "review",
        entityId: r.id,
        ip: a.ip,
        diff: {
          ...(d.isPublic !== undefined && d.isPublic !== r.isPublic
            ? { isPublic: { from: r.isPublic, to: d.isPublic } }
            : {}),
          ...(d.reply !== undefined ? { reply: { from: r.repliedText, to: d.reply } } : {}),
        },
      });
      return present(next);
    });
  }

  /** DELETE /reviews/:id: take it away (soft: it stays in the audit trail and the database). */
  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const n = await tx.review.updateMany({
        where: { tenantId: a.tenantId, id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!n.count) throw notFound();
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "review.delete",
        entity: "review",
        entityId: id,
        ip: a.ip,
        diff: {},
      });
    });
  }
}
