import { Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Res } from "@nestjs/common";
import { Public } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { CalendarFeedService } from "./calendar-feed.service";

const id = new ParseUUIDPipe();

/** PLAN.md §C: a stylist's ICS feed, an appointment as .ics, and the "Add to Google Calendar" link. */
@Controller()
export class CalendarFeedController {
  constructor(private readonly feeds: CalendarFeedService) {}

  @Get("staff/:id/ics")
  status(@Auth() a: AuthContext, @Param("id", id) staffId: string) {
    return this.feeds.status(a as TenantAuth, staffId);
  }

  /** Make (or replace) the feed link; it is shown only in this answer. */
  @NoImpersonation()
  @Post("staff/:id/ics")
  @HttpCode(201)
  create(@Auth() a: AuthContext, @Param("id", id) staffId: string) {
    return this.feeds.create(a as TenantAuth, staffId);
  }

  @NoImpersonation()
  @Delete("staff/:id/ics")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) staffId: string) {
    await this.feeds.remove(a as TenantAuth, staffId);
  }

  /** The feed itself: calendars fetch it without signing in, so the secret link is the key. */
  @Public()
  @Get("ics/:file")
  async feed(@Param("file") file: string, @Res() reply: FastifyReply) {
    const body = await this.feeds.feed(file.replace(/\.ics$/, ""));
    if (body === null) throw new NotFoundException({ code: "NOT_FOUND", message: "No such calendar" });
    return reply
      .header("content-type", "text/calendar; charset=utf-8")
      .header("content-disposition", 'inline; filename="calendar.ics"')
      .header("cache-control", "private, max-age=300")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .send(body);
  }

  @Get("appointments/:id/calendar")
  async links(@Auth() a: AuthContext, @Param("id", id) apptId: string) {
    const r = await this.feeds.forAppointment(a as TenantAuth, apptId);
    return { google: r.google, icsPath: `/appointments/${apptId}/ics` };
  }

  @Get("appointments/:id/ics")
  async ics(@Auth() a: AuthContext, @Param("id", id) apptId: string, @Res() reply: FastifyReply) {
    const r = await this.feeds.forAppointment(a as TenantAuth, apptId);
    return reply
      .header("content-type", "text/calendar; charset=utf-8")
      .header("content-disposition", `attachment; filename="${r.refCode}.ics"`)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .send(r.ics);
  }
}
