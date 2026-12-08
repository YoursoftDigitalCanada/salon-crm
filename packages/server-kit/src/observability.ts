// Phase 17 (Dev B): error tracking (Sentry) and metrics (Prometheus) for api, voice and worker (PLAN.md Phase 17
// "Sentry/Grafana/Uptime"). Both are optional: with SENTRY_DSN unset nothing is sent anywhere, and /metrics is only
// reachable on the servers' private network (Caddy answers 404 for it from outside; infra/Caddyfile.prod).
import * as Sentry from "@sentry/node";
import type * as PerfHooks from "node:perf_hooks";
import type { FastifyInstance } from "fastify";
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/* ---------------- Sentry ---------------- */

/** Emails, also URL-encoded (%40) and with non-ASCII letters (QA). */
const EMAIL = /[\p{L}\p{N}._%+-]+(?:@|%40)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/giu;
/**
 * Phone numbers and other long digit runs (card numbers, codes): 7 or more digits, with up to 3 spaces, dashes, dots
 * or brackets between (QA: "416 - 555 - 0199").
 */
const DIGITS = /\+?\d(?:[\s().-]{0,3}\d){6,}/g;
/** Bearer tokens, JWTs, and secret-looking query values. */
const TOKEN = /(bearer\s+)[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|((?:token|key|secret|code|password|sig)=)[^&\s]+/gi;
/** QA: a Basic (or any non-Bearer) Authorization header value, and Cookie / Set-Cookie header values, in full. */
const AUTH_HEADER = /\b((?:proxy-)?authorization\s*:)(?!\s*bearer\s)\s*[^\r\n]+/gi;
const COOKIE_HEADER = /\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi;
/** QA: password hashes, and the values of password / token / secret fields in JSON or an object dump. */
const ARGON2 = /\$argon2[a-z]*\$[^\s"',}]+/gi;
const SECRET_FIELD = /((?:"|\b)[A-Za-z_]*(?:password|passwd|token|secret)[A-Za-z_]*"?\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi;

/** Redacts emails, phone-like digit runs, tokens, credentials in headers and secret fields from a string sent to Sentry. */
export function scrubText(s: string): string {
  return s
    .replace(AUTH_HEADER, "$1 [redacted]")
    .replace(COOKIE_HEADER, "$1[redacted]")
    .replace(ARGON2, "[redacted]")
    .replace(SECRET_FIELD, '$1"[redacted]"')
    .replace(TOKEN, (_m, bearer?: string, q?: string) => `${bearer ?? q ?? ""}[redacted]`)
    .replace(EMAIL, "[email]")
    .replace(DIGITS, "[number]");
}

type SentryEvent = Sentry.ErrorEvent;

/**
 * A database error reduced to what is safe to send (review fix D45): Prisma's code, model and column names, or
 * Postgres's SQLSTATE, table and column. Never the message, which can quote the values (a duplicate phone number, a
 * failing row). Null for any other error.
 */
export function dbErrorSummary(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { name?: unknown; code?: unknown; meta?: Record<string, unknown>; severity?: unknown; table?: unknown; column?: unknown; constructor?: { name?: string } };
  const name = typeof e.name === "string" ? e.name : (e.constructor?.name ?? "");
  const words = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []).map((x) => x.replace(/[^A-Za-z0-9_.]/g, "")).filter(Boolean);
  if (/^PrismaClient/.test(name)) {
    const m = e.meta ?? {};
    const cols = [...words(m.target), ...words(m.field_name), ...words(m.column_name), ...words(m.column)];
    const model = words(m.modelName)[0];
    return [name, typeof e.code === "string" ? e.code : "", model ? `model=${model}` : "", cols.length ? `columns=${[...new Set(cols)].join(",")}` : ""].filter(Boolean).join(" ");
  }
  if (typeof e.severity === "string" && typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) {
    const table = words(e.table)[0];
    const column = words(e.column)[0];
    return ["Postgres error", e.code, table ? `table=${table}` : "", column ? `column=${column}` : ""].filter(Boolean).join(" ");
  }
  return null;
}

/**
 * No PII leaves the server: no user, no cookies, headers, bodies or query strings, no IP address; messages, exception
 * values and breadcrumbs are scrubbed of emails, phone numbers and tokens. The request keeps its method and its route
 * template (the `route` tag captureError sets: /api/v1/clients/:id), never the raw URL with its ids. A database error
 * keeps only its code, model/table and column names (dbErrorSummary).
 */
export function scrubEvent(event: SentryEvent, original?: unknown): SentryEvent {
  delete event.user;
  delete event.server_name;
  const route = typeof event.tags?.route === "string" ? event.tags.route : undefined;
  if (event.request) event.request = { method: event.request.method, ...(route ? { url: route } : {}) };
  if (event.transaction) event.transaction = route ?? "[redacted]";
  const db = dbErrorSummary(original);
  if (event.message) event.message = scrubText(event.message);
  if (event.logentry?.message) event.logentry.message = scrubText(event.logentry.message);
  if (event.logentry?.params) event.logentry.params = event.logentry.params.map((p) => (typeof p === "string" ? scrubText(p) : "[value]"));
  const values = event.exception?.values ?? [];
  values.forEach((ex, i) => {
    // Sentry lists the thrown error last; linked causes come before it.
    if (db && i === values.length - 1) ex.value = db;
    else if (ex.type && /^(PrismaClient|DatabaseError)/.test(ex.type)) ex.value = ex.type;
    else if (ex.value) ex.value = scrubText(ex.value);
    for (const f of ex.stacktrace?.frames ?? []) delete f.vars;
  });
  if (db && event.message) event.message = db;
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((b) => ({ ...b, ...(b.message ? { message: scrubText(b.message) } : {}), data: undefined }));
  }
  delete event.extra;
  if (event.contexts) {
    // Runtime, OS and the trace stay; anything app-specific could carry data.
    const keep = ["runtime", "os", "trace", "app", "device", "culture", "cloud_resource"] as const;
    event.contexts = Object.fromEntries(Object.entries(event.contexts).filter(([k]) => (keep as readonly string[]).includes(k)));
    // QA: the trace keeps its ids only; its data can hold the full URL (url.full with the query string).
    const trace = event.contexts.trace as { trace_id?: string; span_id?: string; parent_span_id?: string; op?: string; status?: string } | undefined;
    if (trace) event.contexts.trace = { trace_id: trace.trace_id ?? "", span_id: trace.span_id ?? "", ...(trace.parent_span_id ? { parent_span_id: trace.parent_span_id } : {}), ...(trace.op ? { op: trace.op } : {}), ...(trace.status ? { status: trace.status } : {}) };
  }
  // QA: tags (other than the route template) and the fingerprint are scrubbed like any other text.
  if (event.tags) event.tags = Object.fromEntries(Object.entries(event.tags).map(([k, v]) => [k, k === "route" || typeof v !== "string" ? v : scrubText(v)]));
  if (event.fingerprint) event.fingerprint = event.fingerprint.map((f) => scrubText(f));
  return event;
}

export interface SentryOptions {
  dsn?: string;
  service: string;
  environment?: string;
  release?: string;
  /**
   * The worker also reports console.error calls that carry an Error (review fix D46): only those, never plain strings
   * (which may quote job data), and scrubbed like every other event.
   */
  captureConsoleErrors?: boolean;
}

let sentryOn = false;

/** Nothing about users, requests, queries, queue payloads or local variables is collected (Sentry's dataCollection). */
export const NO_DATA: NonNullable<Parameters<typeof Sentry.init>[0]>["dataCollection"] = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};

/** Starts Sentry when a DSN is set; otherwise does nothing and every capture is a no-op. Returns whether it is on. */
export function initSentry(opts: SentryOptions): boolean {
  if (!opts.dsn || sentryOn) return sentryOn;
  Sentry.init({
    dsn: opts.dsn,
    environment: opts.environment ?? process.env.NODE_ENV ?? "development",
    ...(opts.release ? { release: opts.release } : {}),
    // Sentry 11 replaced sendDefaultPii with dataCollection: every category of automatically collected data is off.
    dataCollection: NO_DATA,
    // Errors only: no performance tracing (to be confirmed if wanted later; it costs Sentry quota).
    tracesSampleRate: 0,
    initialScope: { tags: { service: opts.service } },
    beforeSend: (event, hint) => scrubEvent(event, hint?.originalException),
    beforeBreadcrumb: (b) => (b.category === "http" || b.category === "console" ? null : b),
  });
  sentryOn = true;
  if (opts.captureConsoleErrors) forwardConsoleErrors();
  return true;
}

let consoleForwarded = false;
/** console.error still prints as before; when one of its arguments is an Error, that Error goes to Sentry too. */
export function forwardConsoleErrors(capture: (err: Error) => void = (err) => captureError(err, { source: "console" })): void {
  if (consoleForwarded) return;
  consoleForwarded = true;
  const original = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    original(...args);
    const err = args.find((a): a is Error => a instanceof Error);
    if (err) {
      try {
        capture(err);
      } catch {
        // reporting must never break logging
      }
    }
  };
}

/** Reports an unexpected error (no-op without SENTRY_DSN). `context` is method/route/request id: never user data. */
export function captureError(err: unknown, context: Record<string, string> = {}): void {
  if (!sentryOn) return;
  Sentry.withScope((scope) => {
    for (const [k, v] of Object.entries(context)) scope.setTag(k, v);
    Sentry.captureException(err);
  });
}

/** Sends what is queued (on shutdown). */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (sentryOn) await Sentry.flush(timeoutMs);
}

/* ---------------- Prometheus ---------------- */

/** This module's registry: HTTP request timings and the services' own metrics (metricsHistogram/Counter/Gauge). */
export const metricsRegistry = new Registry();

/**
 * Node's default metrics (CPU, memory, event loop lag, GC) are made once per process, on a registry of their own kept on
 * globalThis (Symbol.for key): a module loaded again (jest loads it once per spec file) finds them there instead of
 * starting another event-loop monitor. prom-client's collectDefaultMetrics starts a perf_hooks monitorEventLoopDelay
 * histogram and a GC PerformanceObserver and has no way to stop them; both stay alive for good, with everything they
 * reach (QA: about 100 MB per spec file, a 5.9 GB heap). So they are caught as they are made, and stopped when the last
 * user lets go (registerHttpMetrics: when its server closes; startHealthServer: when it closes). Decision D63.
 */
const DEFAULTS = Symbol.for("salon.server-kit.default-metrics");
interface SharedDefaults {
  registry: Registry;
  users: number;
  stop: () => void;
}
const shared = globalThis as unknown as { [DEFAULTS]?: SharedDefaults };

/** Runs fn and returns a function that stops every event-loop monitor and performance observer fn started. */
function catchingMonitors(fn: () => void): () => void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the module object itself, to wrap its functions
  const ph = require("node:perf_hooks") as typeof PerfHooks;
  const monitors: { disable(): unknown }[] = [];
  const observers: { disconnect(): void }[] = [];
  const origMonitor = ph.monitorEventLoopDelay;
  const proto = ph.PerformanceObserver.prototype;
  const origObserve = proto.observe;
  ph.monitorEventLoopDelay = ((o?: Parameters<typeof origMonitor>[0]) => {
    const h = origMonitor(o);
    monitors.push(h);
    return h;
  }) as typeof origMonitor;
  proto.observe = function observe(this: { disconnect(): void }, ...args: unknown[]) {
    observers.push(this);
    return (origObserve as (...a: unknown[]) => void).apply(this, args);
  } as typeof origObserve;
  try {
    fn();
  } finally {
    ph.monitorEventLoopDelay = origMonitor;
    proto.observe = origObserve;
  }
  return () => {
    for (const m of monitors) m.disable();
    for (const o of observers) o.disconnect();
  };
}

/** Starts (once per process) Node's default metrics; this module's registry gets the service label too. */
export function startDefaultMetrics(service: string): Registry {
  metricsRegistry.setDefaultLabels({ service });
  if (!shared[DEFAULTS]) {
    const registry = new Registry();
    registry.setDefaultLabels({ service });
    const stop = catchingMonitors(() => collectDefaultMetrics({ register: registry }));
    shared[DEFAULTS] = { registry, users: 0, stop };
  }
  return metricsRegistry;
}

/**
 * Takes a hold on the default metrics (starting them if needed); the returned function lets go, and the last one to let
 * go stops the event-loop monitor and the GC observer (they start again with the next user).
 */
export function holdDefaultMetrics(service: string): () => void {
  startDefaultMetrics(service);
  const d = shared[DEFAULTS]!;
  d.users++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    d.users--;
    if (d.users <= 0 && shared[DEFAULTS] === d) {
      d.stop();
      delete shared[DEFAULTS];
    }
  };
}

/** How many event-loop monitors and holders the default metrics have now (tests). */
export function defaultMetricsState(): { started: boolean; users: number } {
  const d = shared[DEFAULTS];
  return { started: Boolean(d), users: d?.users ?? 0 };
}

/** The text GET /metrics serves: the default metrics and this module's registry (Prometheus text format). */
export async function metricsText(): Promise<string> {
  const d = shared[DEFAULTS];
  const own = await metricsRegistry.metrics();
  return d ? `${await d.registry.metrics()}${own}` : own;
}

let httpDuration: Histogram<"method" | "route" | "status_code"> | undefined;
function httpHistogram() {
  httpDuration ??= new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP requests by method, route template and status code",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [metricsRegistry],
  });
  return httpDuration;
}

/** The path the metrics are served at, relative to the host (the same /api/v1 prefix as /health). */
export const METRICS_PATH = "/api/v1/metrics";

/**
 * Times every request by its route template (/api/v1/clients/:id, never the real id, so no data and a bounded number of
 * series) and serves GET /api/v1/metrics in Prometheus' text format. Unknown routes are counted as "unmatched".
 */
export function registerHttpMetrics(fastify: FastifyInstance, service: string): void {
  const release = holdDefaultMetrics(service);
  fastify.addHook("onClose", async () => release());
  const hist = httpHistogram();
  fastify.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url ?? "unmatched";
    if (route === METRICS_PATH) return;
    // A WebSocket (the voice service's media streams) lives for a whole call: not a request to time.
    if (String(req.headers.upgrade ?? "").toLowerCase() === "websocket") return;
    hist.observe({ method: req.method, route, status_code: String(reply.statusCode) }, reply.elapsedTime / 1000);
  });
  fastify.get(METRICS_PATH, async (req, reply) => {
    // Review fix D47: a request that came through a proxy (Caddy adds X-Forwarded-For) is from outside: 404, as if
    // there were no such route, even if the Caddy rule that hides this path were lost. Prometheus scrapes directly.
    // QA: X-Real-IP (nginx-style proxies) counts as well.
    if (req.headers["x-forwarded-for"] !== undefined || req.headers["x-real-ip"] !== undefined || req.headers.forwarded !== undefined) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });
    }
    void reply.header("content-type", metricsRegistry.contentType).header("cache-control", "no-store");
    return metricsText();
  });
}

/**
 * A histogram in this process's registry (so GET /api/v1/metrics serves it), made once per name: a second call returns
 * the first. Added in Phase 17 for the voice service's turn timings (Dev C), on the registry above.
 */
export function metricsHistogram<L extends string>(o: { name: string; help: string; labelNames: L[]; buckets: number[] }): Histogram<L> {
  const existing = metricsRegistry.getSingleMetric(o.name);
  if (!existing) return new Histogram<L>({ name: o.name, help: o.help, labelNames: o.labelNames, buckets: o.buckets, registers: [metricsRegistry] });
  // Review nit: the same name must mean the same metric (a counter, or other labels, would make a broken series).
  const labels = (existing as unknown as { labelNames?: readonly string[] }).labelNames ?? [];
  if (!(existing instanceof Histogram) || [...labels].sort().join() !== [...o.labelNames].sort().join())
    throw new Error(`metric ${o.name} already exists as a different metric (type or labels)`);
  return existing as Histogram<L>;
}

/**
 * A counter in this process's registry, made once per name like metricsHistogram above. Phase 17 (Dev A, review finding
 * 7): counts rate limits that let a request through because Redis was down (`rate_limit_fail_open_total`).
 */
export function metricsCounter<L extends string>(o: { name: string; help: string; labelNames: L[] }): Counter<L> {
  const existing = metricsRegistry.getSingleMetric(o.name);
  if (!existing) return new Counter<L>({ name: o.name, help: o.help, labelNames: o.labelNames, registers: [metricsRegistry] });
  const labels = (existing as unknown as { labelNames?: readonly string[] }).labelNames ?? [];
  if (!(existing instanceof Counter) || [...labels].sort().join() !== [...o.labelNames].sort().join())
    throw new Error(`metric ${o.name} already exists as a different metric (type or labels)`);
  return existing as Counter<L>;
}

/** A gauge in this process's registry, made once per name (same rules as metricsHistogram). */
export function metricsGauge<L extends string = never>(o: { name: string; help: string; labelNames?: L[] }): Gauge<L> {
  const existing = metricsRegistry.getSingleMetric(o.name);
  if (!existing) return new Gauge<L>({ name: o.name, help: o.help, labelNames: o.labelNames ?? [], registers: [metricsRegistry] });
  const labels = (existing as unknown as { labelNames?: readonly string[] }).labelNames ?? [];
  if (!(existing instanceof Gauge) || [...labels].sort().join() !== [...(o.labelNames ?? [])].sort().join())
    throw new Error(`metric ${o.name} already exists as a different metric (type or labels)`);
  return existing as Gauge<L>;
}
