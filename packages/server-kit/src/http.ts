import { randomUUID } from "node:crypto";
import {
  ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
  VersioningType,
} from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import fastifyHelmet from "@fastify/helmet";
import type { FastifyReply, FastifyRequest } from "fastify";

export interface ApiErrorBody {
  error: { code: string; message: string; fields?: Record<string, string[]>; details?: Record<string, unknown>; requestId?: string };
}

const CODE_BY_STATUS: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  422: "UNPROCESSABLE",
  429: "RATE_LIMITED",
  503: "UNAVAILABLE",
};

/** Every error leaves the API in one shape: { error: { code, message, fields?, requestId } }. Internals never leak. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger("Exceptions");

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: ApiErrorBody = { error: { code: "INTERNAL", message: "Something went wrong" } };

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      const r = (typeof res === "object" && res !== null ? res : { message: res }) as Record<string, unknown>;
      const code = typeof r.code === "string" ? r.code : CODE_BY_STATUS[status] ?? "ERROR";
      const msg = Array.isArray(r.message) ? r.message.join("; ") : String(r.message ?? exception.message);
      // `details`: machine-readable extras a client can act on (the clashing record's id, a fresh count). Never internals.
      const details = r.details && typeof r.details === "object" && !Array.isArray(r.details) ? (r.details as Record<string, unknown>) : null;
      body = { error: { code, message: msg, ...(r.fields ? { fields: r.fields as Record<string, string[]> } : {}), ...(details ? { details } : {}) } };
      // Limiters pass retryAfter (seconds); it becomes the standard header, not part of the body.
      if (typeof r.retryAfter === "number" && r.retryAfter > 0) void reply.header("retry-after", String(Math.ceil(r.retryAfter)));
    } else if (isFastifyError(exception)) {
      status = exception.statusCode;
      body = { error: { code: CODE_BY_STATUS[status] ?? exception.code ?? "ERROR", message: exception.message } };
    } else {
      this.logger.error(exception instanceof Error ? exception.stack : String(exception), `${request.method} ${request.url}`);
    }
    body.error.requestId = String(request.id);
    void reply.status(status).send(body);
  }
}

function isFastifyError(e: unknown): e is { statusCode: number; code?: string; message: string } {
  return typeof e === "object" && e !== null && typeof (e as { statusCode?: unknown }).statusCode === "number" && (e as { statusCode: number }).statusCode < 500;
}

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
/** Use the caller's X-Request-Id only when it looks safe; otherwise mint one. */
export function genRequestId(req: { headers: Record<string, string | string[] | undefined> }): string {
  const incoming = req.headers["x-request-id"];
  return typeof incoming === "string" && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
}

export const fastifyOptions = {
  genReqId: genRequestId,
  bodyLimit: 1024 * 1024,
  keepAliveTimeout: 72_000,
  requestTimeout: 30_000,
  connectionTimeout: 10_000,
  trustProxy: true,
};

/** The public booking API's paths (versioned or not). */
export const PUBLIC_PATH = /^\/api\/(v1\/)?public(\/|\?|$)/;

/** Shared HTTP setup for api + voice: helmet, CORS allow-list, /api/v1 prefix, error shape, request ids. */
export async function configureApp(app: NestFastifyApplication, opts: { corsOrigins: string[] }) {
  await app.register(fastifyHelmet);
  const common = {
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "X-Request-Id", "Idempotency-Key", "X-Tenant-Id"],
    exposedHeaders: ["X-Request-Id", "Content-Disposition", "Retry-After"],
  };
  app.enableCors({
    // The public booking API (PLAN.md §7 "Public") is called from salons' own domains and from the embed widget on
    // any site: any origin, but never with cookies. Everything else: the allow-list, with cookies.
    delegator: (req: { url?: string }, cb: (err: Error | null, o: Record<string, unknown>) => void) => {
      if (PUBLIC_PATH.test(req.url ?? "")) return cb(null, { ...common, origin: "*", credentials: false });
      return cb(null, {
        ...common,
        credentials: true,
        origin: (origin: string | undefined, done: (err: Error | null, ok: boolean) => void) => {
          // Non-browser callers (curl, webhooks) send no Origin: allowed. Browsers only from the allow-list.
          if (!origin || opts.corsOrigins.includes(origin)) return done(null, true);
          return done(null, false);
        },
      });
    },
  } as never);
  app.setGlobalPrefix("api");
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
  app.useGlobalFilters(new AllExceptionsFilter());
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook("onSend", async (req, reply) => {
    void reply.header("x-request-id", req.id);
  });
  // 404s: Nest installs its own not-found handler, which throws NotFoundException -> AllExceptionsFilter.
  app.enableShutdownHooks();
}
