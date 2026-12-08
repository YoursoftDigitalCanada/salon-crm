// Phase 16 (Dev B): every /admin read is audited too (PLAN.md §4 "every action is audited"): admin.viewed with the
// route, its ids and its query. Changes write their own rows (with before and after) in the services. A read that
// fails (a 404 for a salon that doesn't exist, …) is audited too, with its status: probing is visible.
import { type CallHandler, type ExecutionContext, HttpException, Injectable, type NestInterceptor } from "@nestjs/common";
import type { Prisma } from "@salon/db";
import { type Observable, catchError, concatMap } from "rxjs";
import type { AuthedRequest } from "../../common/auth-context";
import { routeOf } from "../../common/impersonation";
import { AdminAuditService } from "./admin-audit.service";

/** /api/v1/admin/tenants/:id → entity "tenant", id; /api/v1/admin/metrics → "metrics". */
function entityOf(route: string, params: Record<string, string>): { entity: string; entityId: string | null } {
  const seg = route.replace(/^\/api\/v1\/admin\/?/, "").split("/")[0] || "admin";
  const entity = seg.endsWith("s") ? seg.slice(0, -1) : seg;
  // A malformed id (refused with 400) isn't a row id: kept in diff.params only.
  const id = params.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.id) ? params.id : null;
  return { entity, entityId: id };
}

@Injectable()
export class AdminReadAuditInterceptor implements NestInterceptor {
  constructor(private readonly audit: AdminAuditService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest & { params?: Record<string, string>; query?: Record<string, unknown> }>();
    if (req.method !== "GET" || !req.auth) return next.handle();
    const auth = req.auth;
    const route = routeOf(req);
    const { entity, entityId } = entityOf(route, req.params ?? {});
    const entry = (outcome?: number) => ({
      adminId: auth.userId,
      action: "admin.viewed",
      entity,
      entityId,
      diff: { route, params: req.params ?? {}, query: (req.query ?? {}) as Prisma.InputJsonValue, ...(outcome ? { outcome } : {}) },
      ip: auth.ip,
    });
    return next.handle().pipe(
      concatMap(async (value) => {
        await this.audit.read(entry());
        return value;
      }),
      catchError(async (err: unknown) => {
        await this.audit.read(entry(err instanceof HttpException ? err.getStatus() : 500));
        throw err;
      }),
    );
  }
}
