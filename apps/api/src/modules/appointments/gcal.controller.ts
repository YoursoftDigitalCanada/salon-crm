import {
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import { Public } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { GcalSyncService } from "./gcal-sync.service";

const id = new ParseUUIDPipe();

/** PLAN.md §7: `POST /staff/:id/gcal/connect` and `/webhooks/gcal` (Google Calendar two-way sync per stylist). */
@Controller()
export class GcalController {
  constructor(private readonly gcal: GcalSyncService) {}

  @Get("staff/:id/gcal")
  status(@Auth() a: AuthContext, @Param("id", id) staffId: string) {
    return this.gcal.status(a as TenantAuth, staffId);
  }

  /** Where to send the browser: Google's consent page for this stylist's calendar. */
  @NoImpersonation()
  @Post("staff/:id/gcal/connect")
  @HttpCode(200)
  connect(@Auth() a: AuthContext, @Param("id", id) staffId: string) {
    return this.gcal.connect(a as TenantAuth, staffId);
  }

  @NoImpersonation()
  @Delete("staff/:id/gcal")
  @HttpCode(204)
  async disconnect(@Auth() a: AuthContext, @Param("id", id) staffId: string) {
    await this.gcal.disconnect(a as TenantAuth, staffId);
  }

  /** Google sends the browser back here after the consent page; we send it on to Settings › Staff with the outcome. */
  @Public()
  @Get("gcal/callback")
  async callback(
    @Query("code") code: string | undefined,
    @Query("state") state: string | undefined,
    @Query("error") error: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    return reply.redirect(await this.gcal.callback({ code, state, error }), 302);
  }

  /** Google's change notice for a watch channel. Unknown or forged channels are 404 (Google then gives up on them). */
  @Public()
  @Post("webhooks/gcal")
  @HttpCode(200)
  async notice(
    @Headers("x-goog-channel-id") channelId: string | undefined,
    @Headers("x-goog-channel-token") token: string | undefined,
    @Headers("x-goog-resource-id") resourceId: string | undefined,
    @Headers("x-goog-resource-state") state: string | undefined,
  ) {
    if (!(await this.gcal.notice({ channelId, token, resourceId, state })))
      throw new NotFoundException({ code: "NOT_FOUND", message: "No such channel" });
    return { ok: true };
  }
}
