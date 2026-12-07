import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type AppointmentCreate,
  appointmentCreateSchema,
  type AvailabilityQuery,
  availabilityQuerySchema,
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

  @Get("appointments/:id")
  get(@Auth() a: AuthContext, @Param("id", id) appointmentId: string) {
    return this.appointments.get(a as TenantAuth, appointmentId);
  }
}
