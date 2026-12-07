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
  type ClassAttendeeCreate,
  classAttendeeSchema,
  type ClassCreate,
  classCreateSchema,
  type ClassQuery,
  classQuerySchema,
  type ClassUpdate,
  classUpdateSchema,
} from "@salon/shared";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { ClassesService } from "./classes.service";

const id = new ParseUUIDPipe();

/** PLAN.md §7: CRUD /classes, and the clients in each. */
@Controller("classes")
export class ClassesController {
  constructor(private readonly classes: ClassesService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(classQuerySchema)) q: ClassQuery) {
    return this.classes.list(a as TenantAuth, q);
  }

  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(classCreateSchema)) body: ClassCreate) {
    return this.classes.create(a as TenantAuth, body);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) classId: string) {
    return this.classes.get(a as TenantAuth, classId);
  }

  @Patch(":id")
  update(
    @Auth() a: AuthContext,
    @Param("id", id) classId: string,
    @Body(new ZodPipe(classUpdateSchema)) body: ClassUpdate,
  ) {
    return this.classes.update(a as TenantAuth, classId, body);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) classId: string) {
    await this.classes.remove(a as TenantAuth, classId);
  }

  @Post(":id/attendees")
  join(
    @Auth() a: AuthContext,
    @Param("id", id) classId: string,
    @Body(new ZodPipe(classAttendeeSchema)) body: ClassAttendeeCreate,
  ) {
    return this.classes.join(a as TenantAuth, classId, body.clientId);
  }

  @Delete(":id/attendees/:attendeeId")
  leave(
    @Auth() a: AuthContext,
    @Param("id", id) classId: string,
    @Param("attendeeId", id) attendeeId: string,
  ) {
    return this.classes.leave(a as TenantAuth, classId, attendeeId);
  }
}
