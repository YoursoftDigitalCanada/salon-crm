import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Req } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import {
  type AvailabilityQuery,
  availabilityQuerySchema,
  type PublicBooking,
  publicBookingSchema,
  type PublicOtp,
  publicOtpSchema,
} from "@salon/shared";
import type { FastifyRequest } from "fastify";
import { IdempotencyService } from "../../common/idempotency.service";
import { PublicService } from "./public.service";

/** PLAN.md §7 "Public": no sign-in; the salon comes from the slug (or a verified custom domain). */
@Public()
@Controller("public")
export class PublicController {
  constructor(
    private readonly pub: PublicService,
    private readonly idem: IdempotencyService,
  ) {}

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
}
