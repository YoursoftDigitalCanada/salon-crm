import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type TaskCreate, taskCreateSchema, type TaskListQuery, taskListSchema, type TaskUpdate, taskUpdateSchema } from "@salon/shared";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { TasksService } from "./tasks.service";

const id = new ParseUUIDPipe();

/** Tasks (PLAN.md §6 "CRUD /tasks"; §7: everyone, `tasks.use`). */
@RequirePerm("tasks.use")
@Controller("tasks")
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(taskListSchema)) q: TaskListQuery) {
    return this.tasks.list(a as TenantAuth, q);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) taskId: string) {
    return this.tasks.get(a as TenantAuth, taskId);
  }

  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(taskCreateSchema)) body: TaskCreate) {
    return this.tasks.create(a as TenantAuth, body);
  }

  @Patch(":id")
  update(@Auth() a: AuthContext, @Param("id", id) taskId: string, @Body(new ZodPipe(taskUpdateSchema)) body: TaskUpdate) {
    return this.tasks.update(a as TenantAuth, taskId, body);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) taskId: string) {
    await this.tasks.remove(a as TenantAuth, taskId);
  }
}
