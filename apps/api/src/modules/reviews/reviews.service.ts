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
import { MailService } from "../mail/mail.service";
import { emailDate, mails } from "../mail/templates";

const QUEUE = "reviews";
const DAY = 86_400_000;
interface Job {
  tenantId: string;
  appointmentId: string;
}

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
   * completed and not yet reviewed, only when the salon still asks, and only by email for now (WhatsApp comes with the
   * messaging phase).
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
          refCode: true,
          startsAt: true,
          client: { select: { firstName: true, email: true, deletedAt: true } },
          branch: { select: { timezone: true } },
          appointmentItems: {
            where: { deletedAt: null },
            select: { service: { select: { name: true } } },
          },
          reviews: { where: { deletedAt: null }, select: { id: true } },
        },
      });
      if (a.reviews.length || !a.client?.email || a.client.deletedAt) return null;
      const t = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true, slug: true },
      });
      return { a, t };
    });
    if (!found) return "skipped";
    const { a, t } = found;
    const link = `${this.env.BOOKING_URL.replace(/\/$/, "")}/review/${t.slug}/${a.refCode}?token=${this.keyFor(tenantId, appointmentId)}`;
    this.mail.sendInBackground(
      mails.reviewRequest(t.name, a.client!.email!, {
        firstName: a.client!.firstName,
        services: a.appointmentItems.map((i) => i.service.name).join(", "),
        date: emailDate(a.startsAt.toISOString(), a.branch.timezone),
        link,
      }),
    );
    return "sent";
  }

  /* ---------------- public ---------------- */

  /** The visit behind a review or manage link: the ref in the salon, and the token is its manage token or review key. */
  private async visit(tx: Tx, tenantId: string, ref: string, token: string) {
    const a = await tx.appointment.findFirst({
      where: { tenantId, refCode: ref.toUpperCase(), deletedAt: null },
      select: {
        id: true,
        refCode: true,
        status: true,
        startsAt: true,
        endsAt: true,
        clientId: true,
        manageTokenHash: true,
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
      },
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
    await this.bf.consume("public-review-look", ip, { max: 60, windowS: 600 });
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
      return await withTenant(this.prisma, tenantId, async (tx) => {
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
        const staffId = a.appointmentItems[0]?.staffId ?? null;
        const r = await tx.review.create({
          data: {
            tenantId,
            clientId: a.clientId,
            appointmentId: a.id,
            staffId,
            rating: body.rating,
            comment: body.comment ?? null,
            isPublic: body.publish,
            source: "web",
          },
        });
        await this.audit.write(tx, {
          tenantId,
          userId: null,
          action: "review.create",
          entity: "review",
          entityId: r.id,
          ip,
          diff: { rating: body.rating, appointmentId: a.id, isPublic: body.publish },
        });
        // PLAN.md §11: an unhappy client is a task for the manager (call them back).
        if (body.rating <= REVIEW_UNHAPPY_MAX) {
          const who = a.client?.firstName ?? "A client";
          await tx.task.create({
            data: {
              tenantId,
              title: `${who} rated their visit ${body.rating}★: call them back`,
              description: [
                `Booking ${a.refCode}: ${a.appointmentItems.map((i) => `${i.service.name} with ${i.staff.name}`).join(", ")}`,
                body.comment ? `"${body.comment}"` : null,
              ]
                .filter(Boolean)
                .join("\n"),
              priority: "high",
              clientId: a.clientId,
              appointmentId: a.id,
              dueAt: new Date(Date.now() + DAY),
            },
          });
        }
        const settings = await tx.bookingSettings.findFirst({
          where: { tenantId },
          select: { googleReviewUrl: true },
        });
        return {
          thanks: true,
          /** Happy clients are asked to say it on Google too (PLAN.md §11). */
          googleReviewUrl:
            body.rating >= REVIEW_HAPPY_MIN ? (settings?.googleReviewUrl ?? null) : null,
        };
      });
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
