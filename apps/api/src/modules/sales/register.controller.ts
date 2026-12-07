import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type CashMovementInput,
  cashMovementSchema,
  type RegisterCloseInput,
  registerCloseSchema,
  type RegisterListQuery,
  registerListSchema,
  type RegisterOpenInput,
  registerOpenSchema,
} from "@salon/shared";
import { z } from "zod";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { RegisterService } from "./register.service";

const id = new ParseUUIDPipe();
const currentSchema = z.object({ branchId: z.string().uuid("Not a valid branch").optional() });

/**
 * The branch's cash register (PLAN.md §8 API "/register-sessions open/close/cash"). Whoever sells at the till opens
 * and closes it (`pos.sell`): at a small salon that's the front desk.
 */
@RequireModule("pos")
@RequirePerm("pos.sell")
@Controller("register-sessions")
export class RegisterController {
  constructor(private readonly register: RegisterService) {}

  @Post()
  open(@Auth() a: AuthContext, @Body(new ZodPipe(registerOpenSchema)) body: RegisterOpenInput) {
    return this.register.open(a as TenantAuth, body);
  }

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(registerListSchema)) q: RegisterListQuery) {
    return this.register.list(a as TenantAuth, q);
  }

  @Get("current")
  current(@Auth() a: AuthContext, @Query(new ZodPipe(currentSchema)) q: { branchId?: string }) {
    return this.register.current(a as TenantAuth, q.branchId);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) sessionId: string) {
    return this.register.get(a as TenantAuth, sessionId);
  }

  @Post(":id/cash")
  cash(@Auth() a: AuthContext, @Param("id", id) sessionId: string, @Body(new ZodPipe(cashMovementSchema)) body: CashMovementInput) {
    return this.register.cash(a as TenantAuth, sessionId, body);
  }

  @Post(":id/close")
  @HttpCode(200)
  close(@Auth() a: AuthContext, @Param("id", id) sessionId: string, @Body(new ZodPipe(registerCloseSchema)) body: RegisterCloseInput) {
    return this.register.close(a as TenantAuth, sessionId, body);
  }
}
