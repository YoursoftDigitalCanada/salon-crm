// Phase 17: every route the API registers, read from Nest's own route metadata (the controllers' @Controller path and
// each handler's @Get/@Post/… path and method), with the auth markers the global guard reads. Used by the isolation
// suite (isolation-routes.spec.ts) and the security checks so a new route is covered without being listed by hand.
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import { RouteParamtypes } from "@nestjs/common/enums/route-paramtypes.enum";
import type { ZodTypeAny } from "zod";
import { ModulesContainer } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { IS_PUBLIC } from "@salon/server-kit";

export interface NestRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Full path as served, e.g. /api/v1/clients/:id */
  path: string;
  controller: string;
  handler: string;
  isPublic: boolean;
  params: string[];
  /** The zod schema of the @Body(new ZodPipe(schema)) parameter, when the handler has one. */
  bodySchema?: ZodTypeAny;
  /** The zod schema of the @Query(new ZodPipe(schema)) parameter, when the handler has one. */
  querySchema?: ZodTypeAny;
}

/** The schema of a ZodPipe on a parameter of this type (body, query) of a handler, from Nest's argument metadata. */
function argSchema(cls: object, handler: string, type: RouteParamtypes): ZodTypeAny | undefined {
  const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, cls, handler) ?? {}) as Record<string, { data?: unknown; pipes?: unknown[] }>;
  for (const [key, arg] of Object.entries(args)) {
    if (Number(key.split(":")[0]) !== type || arg.data !== undefined) continue;
    for (const pipe of arg.pipes ?? []) {
      const schema = (pipe as { schema?: ZodTypeAny }).schema;
      if (schema && typeof schema.safeParse === "function") return schema;
    }
  }
  return undefined;
}

const join = (...parts: string[]) => ("/" + parts.map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/")).replace(/\/+/g, "/");

export function nestRoutes(app: INestApplication, prefix = "api/v1"): NestRoute[] {
  const out: NestRoute[] = [];
  const seen = new Set<string>();
  for (const mod of app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const cls = wrapper.metatype as (new (...a: unknown[]) => unknown) | undefined;
      if (!cls || seen.has(cls.name)) continue;
      seen.add(cls.name);
      const base = ([] as string[]).concat((Reflect.getMetadata(PATH_METADATA, cls) as string | string[] | undefined) ?? "");
      const classPublic = Reflect.getMetadata(IS_PUBLIC, cls) === true;
      const proto = cls.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn = proto[name];
        if (name === "constructor" || typeof fn !== "function") continue;
        const m = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
        const p = Reflect.getMetadata(PATH_METADATA, fn) as string | string[] | undefined;
        if (m === undefined || p === undefined) continue;
        const method = RequestMethod[m] as NestRoute["method"];
        for (const b of base)
          for (const sub of ([] as string[]).concat(p)) {
            const path = join(prefix, b, sub);
            out.push({
              method,
              path,
              controller: cls.name,
              handler: name,
              isPublic: classPublic || Reflect.getMetadata(IS_PUBLIC, fn) === true,
              params: [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((x) => x[1]!),
              bodySchema: argSchema(cls, name, RouteParamtypes.BODY),
              querySchema: argSchema(cls, name, RouteParamtypes.QUERY),
            });
          }
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}
