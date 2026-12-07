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
  type WaitlistCreate,
  waitlistCreateSchema,
  type WaitlistQuery,
  waitlistQuerySchema,
  type WaitlistUpdate,
  waitlistUpdateSchema,
} from "@salon/shared";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { WaitlistService } from "./waitlist.service";

const id = new ParseUUIDPipe();

/** PLAN.md §7: CRUD /waitlist, plus answering an offer. */
@Controller("waitlist")
export class WaitlistController {
  constructor(private readonly waitlist: WaitlistService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(waitlistQuerySchema)) q: WaitlistQuery) {
    return this.waitlist.list(a as TenantAuth, q);
  }

  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(waitlistCreateSchema)) body: WaitlistCreate) {
    return this.waitlist.create(a as TenantAuth, body);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) entryId: string) {
    return this.waitlist.get(a as TenantAuth, entryId);
  }

  @Patch(":id")
  update(
    @Auth() a: AuthContext,
    @Param("id", id) entryId: string,
    @Body(new ZodPipe(waitlistUpdateSchema)) body: WaitlistUpdate,
  ) {
    return this.waitlist.update(a as TenantAuth, entryId, body);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) entryId: string) {
    await this.waitlist.remove(a as TenantAuth, entryId);
  }

  /** The client took the time offered. */
  @Post(":id/book")
  @HttpCode(200)
  book(@Auth() a: AuthContext, @Param("id", id) entryId: string) {
    return this.waitlist.book(a as TenantAuth, entryId);
  }

  /** The client turned the time down; they keep waiting. */
  @Post(":id/decline")
  @HttpCode(200)
  decline(@Auth() a: AuthContext, @Param("id", id) entryId: string) {
    return this.waitlist.decline(a as TenantAuth, entryId);
  }
}
