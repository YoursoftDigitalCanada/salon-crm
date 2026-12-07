import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
} from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type ReviewQuery,
  reviewQuerySchema,
  type ReviewUpdate,
  reviewUpdateSchema,
} from "@salon/shared";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { ReviewsService } from "./reviews.service";

const id = new ParseUUIDPipe();
const t = (a: AuthContext) => a as TenantAuth;

/**
 * The salon's reviews (PLAN.md §2 screens "Reviews", §K CSAT). Front desk and managers read them (`clients.view`);
 * showing, hiding, replying and removing is a manager's call (`settings.manage`).
 */
@Controller("reviews")
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @RequirePerm("clients.view")
  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(reviewQuerySchema)) q: ReviewQuery) {
    return this.reviews.list(t(a), q);
  }

  @RequirePerm("settings.manage")
  @Patch(":id")
  update(
    @Auth() a: AuthContext,
    @Param("id", id) rid: string,
    @Body(new ZodPipe(reviewUpdateSchema)) body: ReviewUpdate,
  ) {
    return this.reviews.update(t(a), rid, body);
  }

  @RequirePerm("settings.manage")
  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) rid: string) {
    await this.reviews.remove(t(a), rid);
  }
}
