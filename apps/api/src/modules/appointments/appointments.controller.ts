import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type AppointmentCreate,
  appointmentCreateSchema,
  type AppointmentMove,
  appointmentMoveSchema,
  type AvailabilityQuery,
  availabilityQuerySchema,
  type CalendarQuery,
  calendarQuerySchema,
  STATUS_ACTION_NAMES,
  type StatusAction,
  type StatusActionBody,
  statusActionSchema,
} from "@salon/shared";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { IdempotencyService } from "../../common/idempotency.service";
import { AppointmentsService } from "./appointments.service";
import { AvailabilityService } from "./availability.service";

const id = new ParseUUIDPipe();

/** PLAN.md §7 "Calendar" and "Appointments". Who may do what is decided per call (all, or only their own). */
@Controller()
export class AppointmentsController {
  constructor(
    private readonly availability: AvailabilityService,
    private readonly appointments: AppointmentsService,
    private readonly idem: IdempotencyService,
  ) {}

  @Get("availability")
  find(@Auth() a: AuthContext, @Query(new ZodPipe(availabilityQuerySchema)) q: AvailabilityQuery) {
    return this.availability.find(a as TenantAuth, q);
  }

  @Post("appointments")
  create(
    @Auth() a: AuthContext,
    @Body(new ZodPipe(appointmentCreateSchema)) body: AppointmentCreate,
    @Headers("idempotency-key") key?: string,
  ) {
    const t = a as TenantAuth;
    return this.idem.run(
      { tenantId: t.tenantId, userId: t.userId, route: "appointments.create" },
      key,
      body,
      () => this.appointments.create(t, body),
    );
  }

  @Get("calendar")
  calendar(@Auth() a: AuthContext, @Query(new ZodPipe(calendarQuerySchema)) q: CalendarQuery) {
    return this.appointments.calendar(a as TenantAuth, q);
  }

  /** Drag and drop: a new time, a new stylist, a new length (PLAN.md §C). */
  @Post("appointments/:id/move")
  @HttpCode(200)
  move(
    @Auth() a: AuthContext,
    @Param("id", id) appointmentId: string,
    @Body(new ZodPipe(appointmentMoveSchema)) body: AppointmentMove,
  ) {
    return this.appointments.move(a as TenantAuth, appointmentId, body);
  }

  /** confirm, check-in, start, complete, cancel, no-show (PLAN.md §7). */
  @Post("appointments/:id/:action")
  @HttpCode(200)
  setStatus(
    @Auth() a: AuthContext,
    @Param("id", id) appointmentId: string,
    @Param("action") action: string,
    @Body(new ZodPipe(statusActionSchema)) body: StatusActionBody,
  ) {
    if (!(STATUS_ACTION_NAMES as string[]).includes(action))
      throw new NotFoundException({ code: "NOT_FOUND", message: "Unknown action" });
    return this.appointments.setStatus(
      a as TenantAuth,
      appointmentId,
      action as StatusAction,
      body,
    );
  }

  @Get("appointments/:id")
  get(@Auth() a: AuthContext, @Param("id", id) appointmentId: string) {
    return this.appointments.get(a as TenantAuth, appointmentId);
  }
}
