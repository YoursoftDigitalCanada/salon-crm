// Phase 16 (Dev B): while a platform admin impersonates a salon member, every request runs inside the impersonation
// scope (common/impersonation-context.ts), so each audit row the request writes carries both people (user_id = the
// member, impersonator_id = the admin); and every write request (any method but GET/HEAD/OPTIONS), whether it worked
// or was refused, gets its own impersonation.request row with the route and the outcome. Registered app-wide.
import { type CallHandler, type ExecutionContext, HttpException, Injectable, type NestInterceptor } from "@nestjs/common";
import { catchError, concatMap, Observable } from "rxjs";
import { AuditService } from "../../common/audit.service";
import type { AuthContext, AuthedRequest } from "../../common/auth-context";
import { impersonationScope } from "../../common/impersonation-context";
import { routeOf } from "../../common/impersonation";

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

@Injectable()
export class ImpersonationInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== "http") return next.handle();
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const a = req.auth;
    if (!a?.impersonatorId) return next.handle();
    const scope = { impersonatorId: a.impersonatorId, sessionId: a.sessionId };
    const write = !READS.has(req.method);
    const route = routeOf(req);
    return new Observable((sub) =>
      impersonationScope.run(scope, () => {
        // next.handle() binds the handler to the async context it is called in: this one.
        let out = next.handle();
        if (write) {
          out = out.pipe(
            concatMap(async (v) => {
              await this.record(a, req.method, route, "ok");
              return v;
            }),
            catchError(async (err: unknown) => {
              await this.record(a, req.method, route, err instanceof HttpException ? err.getStatus() : 500);
              throw err;
            }),
          );
        }
        const s = out.subscribe(sub);
        return () => s.unsubscribe();
      }),
    );
  }

  private record(a: AuthContext, method: string, route: string, outcome: "ok" | number): Promise<void> {
    return this.audit.record({
      tenantId: a.tenantId,
      userId: a.userId,
      impersonatorId: a.impersonatorId ?? null,
      action: "impersonation.request",
      entity: "impersonation_session",
      entityId: a.sessionId,
      diff: { method, route, outcome },
      ip: a.ip,
    });
  }
}
