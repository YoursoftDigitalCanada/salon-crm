import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type WalkInCreate,
  walkInCreateSchema,
  type WalkInQuery,
  walkInQuerySchema,
  type WalkInServe,
  walkInServeSchema,
  type WalkInUpdate,
  walkInUpdateSchema,
} from "@salon/shared";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { WalkInsService } from "./walk-ins.service";

const id = new ParseUUIDPipe();

/** PLAN.md §7: CRUD /walk-ins, plus serving someone, finishing, and giving up. */
@Controller("walk-ins")
export class WalkInsController {
  constructor(private readonly walkIns: WalkInsService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(walkInQuerySchema)) q: WalkInQuery) {
    return this.walkIns.list(a as TenantAuth, q);
  }

  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(walkInCreateSchema)) body: WalkInCreate) {
    return this.walkIns.create(a as TenantAuth, body);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) walkInId: string) {
    return this.walkIns.get(a as TenantAuth, walkInId);
  }

  @Patch(":id")
  update(
    @Auth() a: AuthContext,
    @Param("id", id) walkInId: string,
    @Body(new ZodPipe(walkInUpdateSchema)) body: WalkInUpdate,
  ) {
    return this.walkIns.update(a as TenantAuth, walkInId, body);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) walkInId: string) {
    await this.walkIns.remove(a as TenantAuth, walkInId);
  }

  @Post(":id/serve")
  @HttpCode(200)
  serve(
    @Auth() a: AuthContext,
    @Param("id", id) walkInId: string,
    @Body(new ZodPipe(walkInServeSchema)) body: WalkInServe,
  ) {
    return this.walkIns.serve(a as TenantAuth, walkInId, body);
  }

  @Post(":id/done")
  @HttpCode(200)
  done(@Auth() a: AuthContext, @Param("id", id) walkInId: string) {
    return this.walkIns.done(a as TenantAuth, walkInId);
  }

  @Post(":id/leave")
  @HttpCode(200)
  leave(@Auth() a: AuthContext, @Param("id", id) walkInId: string) {
    return this.walkIns.leave(a as TenantAuth, walkInId);
  }
}
