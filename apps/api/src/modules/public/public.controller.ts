import { Controller, Get, Param, Query } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { type AvailabilityQuery, availabilityQuerySchema } from "@salon/shared";
import { PublicService } from "./public.service";

/** PLAN.md §7 "Public": no sign-in; the salon comes from the slug (or a verified custom domain). */
@Public()
@Controller("public")
export class PublicController {
  constructor(private readonly pub: PublicService) {}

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
}
