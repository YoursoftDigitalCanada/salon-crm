import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import {
  type AvailabilityQuery,
  availabilityQuerySchema,
  type PublicBooking,
  type PublicManage,
  publicBookingSchema,
  publicManageQuerySchema,
  publicManageSchema,
  type PublicOtp,
  publicOtpSchema,
  type PublicReview,
  type PublicReviewList,
  publicReviewListSchema,
  publicReviewQuerySchema,
  publicReviewSchema,
  type PublicWaitlist,
  publicWaitlistSchema,
} from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { IdempotencyService } from "../../common/idempotency.service";
import { ReviewsService } from "../reviews/reviews.service";
import { PublicService } from "./public.service";

/** PLAN.md §7 "Public": no sign-in; the salon comes from the slug (or a verified custom domain). */
@Public()
@Controller("public")
export class PublicController {
  constructor(
    private readonly pub: PublicService,
    private readonly idem: IdempotencyService,
    private readonly reviews: ReviewsService,
  ) {}

  /** The client's manage link (from their confirmation): see the booking and what may still change. */
  @Get("bookings/:ref")
  manageView(
    @Param("ref") ref: string,
    @Query(new ZodPipe(publicManageQuerySchema)) q: { token: string },
    @Req() req: FastifyRequest,
  ) {
    return this.pub.manageView(ref, q.token, req.ip);
  }

  /** Cancel, or move to another time, within the salon's windows. */
  @Patch("bookings/:ref")
  manage(
    @Param("ref") ref: string,
    @Query(new ZodPipe(publicManageQuerySchema)) q: { token: string },
    @Body(new ZodPipe(publicManageSchema)) body: PublicManage,
    @Req() req: FastifyRequest,
  ) {
    return this.pub.manage(ref, q.token, body, req.ip);
  }

  @Get(":slug")
  page(@Param("slug") slug: string) {
    return this.pub.page(slug);
  }

  @Get(":slug/availability")
  availability(
    @Param("slug") slug: string,
    @Query(new ZodPipe(availabilityQuerySchema)) q: AvailabilityQuery,
  ) {
    return this.pub.availability(slug, q);
  }

  /** Text a one-time code to the client's phone. */
  @Post(":slug/otp")
  @HttpCode(200)
  otp(
    @Param("slug") slug: string,
    @Body(new ZodPipe(publicOtpSchema)) body: PublicOtp,
    @Req() req: FastifyRequest,
  ) {
    return this.pub.otp(slug, body, req.ip);
  }

  /** Book. An Idempotency-Key makes a double tap (or a retry after a lost answer) one booking. */
  @Post(":slug/bookings")
  @HttpCode(201)
  async book(
    @Param("slug") slug: string,
    @Body(new ZodPipe(publicBookingSchema)) body: PublicBooking,
    @Req() req: FastifyRequest,
    @Headers("idempotency-key") key?: string,
  ) {
    const { id: tenantId } = await this.pub.tenantOf(slug);
    return this.idem.run({ tenantId, userId: "public", route: "public.bookings" }, key, body, () =>
      this.pub.book(slug, body, req.ip),
    );
  }

  /** Join the waitlist when no time suits. A repeated Idempotency-Key joins once. */
  @Post(":slug/waitlist")
  @HttpCode(201)
  async joinWaitlist(
    @Param("slug") slug: string,
    @Body(new ZodPipe(publicWaitlistSchema)) body: PublicWaitlist,
    @Req() req: FastifyRequest,
    @Headers("idempotency-key") key?: string,
  ) {
    const { id: tenantId } = await this.pub.tenantOf(slug);
    return this.idem.run({ tenantId, userId: "public", route: "public.waitlist" }, key, body, () =>
      this.pub.joinWaitlist(slug, body, req.ip),
    );
  }

  /** The booking as an .ics file, from the manage link. */
  @Get(":slug/ics/:ref")
  async ics(
    @Param("slug") slug: string,
    @Param("ref") ref: string,
    @Query(new ZodPipe(publicManageQuerySchema)) q: { token: string },
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    const r = await this.pub.ics(slug, ref.replace(/\.ics$/i, ""), q.token, req.ip);
    return reply
      .header("content-type", "text/calendar; charset=utf-8")
      .header("content-disposition", `attachment; filename="${r.refCode}.ics"`)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .send(r.ics);
  }

  /** The salon's published reviews, for its page. */
  @Get(":slug/reviews")
  async publishedReviews(
    @Param("slug") slug: string,
    @Query(new ZodPipe(publicReviewListSchema)) q: PublicReviewList,
  ) {
    const { id: tenantId } = await this.pub.tenantOf(slug);
    return this.reviews.published(tenantId, q);
  }

  /** The visit a review link is for, and whether it can be reviewed. */
  @Get(":slug/review/:ref")
  async reviewPage(
    @Param("slug") slug: string,
    @Param("ref") ref: string,
    @Query(new ZodPipe(publicReviewQuerySchema)) q: { token: string },
    @Req() req: FastifyRequest,
  ) {
    const { id: tenantId } = await this.pub.tenantOf(slug);
    return this.reviews.page(tenantId, ref, q.token, req.ip);
  }

  /** Rate a visit (from the review link or the manage link). */
  @Post(":slug/reviews")
  @HttpCode(201)
  async review(
    @Param("slug") slug: string,
    @Body(new ZodPipe(publicReviewSchema)) body: PublicReview,
    @Req() req: FastifyRequest,
  ) {
    const { id: tenantId } = await this.pub.tenantOf(slug);
    return this.reviews.submit(tenantId, body, req.ip);
  }
}
