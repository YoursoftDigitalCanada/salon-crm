import type * as PerfHooks from "node:perf_hooks";
import Fastify from "fastify";
import type * as Observability from "../src/observability";
import type { AddressInfo } from "node:net";
import { Counter } from "prom-client";
import { captureError, dbErrorSummary, forwardConsoleErrors, initSentry, metricsCounter, metricsGauge, metricsHistogram, metricsRegistry, METRICS_PATH, registerHttpMetrics, scrubEvent, scrubText } from "../src/observability";
import { startHealthServer } from "../src/health-server";
import { baseEnvSchema } from "../src/env";

describe("Sentry scrubbing (no PII leaves the server)", () => {
  it("redacts emails, phone numbers and tokens from text", () => {
    expect(scrubText("No client asha.rao+1@example.ca with phone +1 416-555-0199")).toBe("No client [email] with phone [number]");
    expect(scrubText("auth failed: Bearer abc.DEF-123")).toBe("auth failed: Bearer [redacted]");
    expect(scrubText("GET /x?token=s3cr3t&page=2&code=123456")).toBe("GET /x?token=[redacted]&page=2&code=[redacted]");
    expect(scrubText("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln here")).toBe("jwt [redacted] here");
    expect(scrubText("Appointment not found")).toBe("Appointment not found");
  });

  it("keeps only the method and path of a request, and drops user, extras, local variables and app contexts", () => {
    const e = scrubEvent({
      type: undefined,
      message: "failed for 9876543210",
      user: { id: "u1", email: "a@b.co", ip_address: "1.2.3.4" },
      server_name: "vps-1",
      request: { method: "POST", url: "https://api.x/api/v1/clients?search=asha@x.ca", headers: { cookie: "rt=1" }, data: { phone: "1" }, query_string: "search=asha" },
      extra: { body: { phone: "+15551234567" } },
      exception: { values: [{ type: "Error", value: "duplicate key (phone)=(+919812345678)", stacktrace: { frames: [{ filename: "a.js", vars: { phone: "x" } }] } }] },
      breadcrumbs: [{ message: "called asha@x.ca", data: { url: "/clients/1" } }],
      contexts: { runtime: { name: "node" }, client: { phone: "1" } as never },
    });
    expect(e.user).toBeUndefined();
    expect(e.server_name).toBeUndefined();
    // Review fix D45: never the raw URL (ids, slugs); without a route template only the method stays.
    expect(e.request).toEqual({ method: "POST" });
    expect(e.extra).toBeUndefined();
    expect(e.message).toBe("failed for [number]");
    expect(e.exception!.values![0]!.value).toBe("duplicate key (phone)=([number])");
    expect(e.exception!.values![0]!.stacktrace!.frames![0]!.vars).toBeUndefined();
    expect(e.breadcrumbs).toEqual([{ message: "called [email]", data: undefined }]);
    expect(Object.keys(e.contexts!)).toEqual(["runtime"]);
  });

  it("is off without a DSN: init says so and captures are no-ops", () => {
    expect(initSentry({ service: "test" })).toBe(false);
    expect(() => captureError(new Error("x"))).not.toThrow();
  });

  it("reads SENTRY_DSN and SENTRY_ENVIRONMENT as optional settings of every service", () => {
    const base = { DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x" };
    expect(baseEnvSchema.parse({ ...base, SENTRY_DSN: "" }).SENTRY_DSN).toBeUndefined();
    expect(baseEnvSchema.parse({ ...base, SENTRY_DSN: "https://k@o1.ingest.sentry.io/2", SENTRY_ENVIRONMENT: "production" })).toMatchObject({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/2", SENTRY_ENVIRONMENT: "production" });
    expect(baseEnvSchema.safeParse({ ...base, SENTRY_DSN: "not a url" }).success).toBe(false);
  });
});

describe("Prometheus metrics", () => {
  it("times requests by route template (never real ids) and serves them in the text format", async () => {
    const app = Fastify();
    registerHttpMetrics(app, "test");
    app.get("/api/v1/clients/:id", async () => ({ ok: true }));
    await app.ready();
    await app.inject({ method: "GET", url: "/api/v1/clients/3f1e0c2a-0000-4000-8000-000000000001" });
    await app.inject({ method: "GET", url: "/api/v1/nowhere" });
    const r = await app.inject({ method: "GET", url: METRICS_PATH });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/plain/);
    expect(r.body).toMatch(/http_request_duration_seconds_count\{[^}]*route="\/api\/v1\/clients\/:id"[^}]*status_code="200"[^}]*\} 1/);
    expect(r.body).not.toContain("3f1e0c2a");
    // Unknown paths share one series, so scanners can't make the label set grow.
    expect(r.body).toMatch(/route="unmatched"[^}]*status_code="404"/);
    expect(r.body).not.toContain("nowhere");
    expect(r.body).toContain("nodejs_eventloop_lag_p99_seconds");
    expect(r.body).toContain('service="test"');
    expect(r.body).not.toMatch(/route="\/api\/v1\/metrics"/);
    await app.close();
  });
});

describe("review fixes: Sentry", () => {
  it("sends the route template, never the raw URL, and no transaction name with ids", () => {
    const e = scrubEvent({ type: undefined, tags: { route: "/api/v1/clients/:id" }, transaction: "GET /api/v1/clients/3f1e0c2a", request: { method: "GET", url: "https://api.x/api/v1/clients/3f1e0c2a?search=a" } });
    expect(e.request).toEqual({ method: "GET", url: "/api/v1/clients/:id" });
    expect(e.transaction).toBe("/api/v1/clients/:id");
  });

  it("reduces Prisma and Postgres errors to their code, model/table and column names", () => {
    const prisma = Object.assign(new Error("Unique constraint failed on the fields: (`phone`) value +14165550101"), { name: "PrismaClientKnownRequestError", code: "P2002", meta: { modelName: "Client", target: ["tenant_id", "phone"] } });
    expect(dbErrorSummary(prisma)).toBe("PrismaClientKnownRequestError P2002 model=Client columns=tenant_id,phone");
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "clients_phone_key" DETAIL: Key (phone)=(+14165550101)'), { severity: "ERROR", code: "23505", table: "clients", column: "phone", detail: "Key (phone)=(+14165550101) already exists." });
    expect(dbErrorSummary(pgErr)).toBe("Postgres error 23505 table=clients column=phone");
    expect(dbErrorSummary(new Error("plain"))).toBeNull();
    const e = scrubEvent({ type: undefined, message: "x", exception: { values: [{ type: "Error", value: "cause asha@x.ca" }, { type: "PrismaClientKnownRequestError", value: prisma.message }] } }, prisma);
    expect(e.exception!.values!.map((v) => v.value)).toEqual(["cause [email]", "PrismaClientKnownRequestError P2002 model=Client columns=tenant_id,phone"]);
    expect(JSON.stringify(e)).not.toContain("4165550101");
  });

  it("forwards only console.error calls that carry an Error (strings may quote job data)", () => {
    const sent: Error[] = [];
    const before = console.error;
    const printed: unknown[][] = [];
    console.error = (...a: unknown[]) => void printed.push(a);
    try {
      forwardConsoleErrors((err) => sent.push(err));
      console.error("[worker] job failed for +14165550101");
      const boom = new Error("boom");
      console.error("[worker] job failed:", boom);
      expect(sent).toEqual([boom]);
      expect(printed).toHaveLength(2); // still printed as before
    } finally {
      console.error = before;
    }
  });
});

describe("review fixes: metrics", () => {
  it("answers 404 for the metrics path when the request came through a proxy, and never times WebSockets", async () => {
    const app = Fastify();
    registerHttpMetrics(app, "test");
    app.get("/ws", async () => ({ ok: true }));
    await app.ready();
    expect((await app.inject({ method: "GET", url: METRICS_PATH, headers: { "x-forwarded-for": "203.0.113.9" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: METRICS_PATH, headers: { forwarded: "for=203.0.113.9" } })).statusCode).toBe(404);
    await app.inject({ method: "GET", url: "/ws", headers: { upgrade: "websocket", connection: "upgrade" } });
    const r = await app.inject({ method: "GET", url: METRICS_PATH });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toMatch(/route="\/ws"/);
    await app.close();
  });

  it("a metric name is one metric: another type or other labels under the same name is refused", () => {
    const h = metricsHistogram({ name: "review_test_seconds", help: "x", labelNames: ["a"], buckets: [1] });
    expect(metricsHistogram({ name: "review_test_seconds", help: "x", labelNames: ["a"], buckets: [1] })).toBe(h);
    expect(() => metricsHistogram({ name: "review_test_seconds", help: "x", labelNames: ["b"], buckets: [1] })).toThrow(/different metric/);
    expect(() => metricsGauge({ name: "review_test_seconds", help: "x", labelNames: ["a"] })).toThrow(/different metric/);
    expect(() => metricsCounter({ name: "review_test_seconds", help: "x", labelNames: ["a"] })).toThrow(/different metric/);
    expect(metricsCounter({ name: "review_test_total", help: "x", labelNames: [] })).toBeInstanceOf(Counter);
    metricsGauge({ name: "review_test_gauge", help: "x" }).set(3);
    expect(metricsRegistry.getSingleMetric("review_test_gauge")).toBeTruthy();
  });

  it("health server: HEAD has no body, and a failing metrics collector answers 500", async () => {
    const server = await startHealthServer({ service: "test", port: 0, host: "127.0.0.1", version: "1", checks: {} });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const head = await fetch(`${base}/api/v1/health`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      const bad = metricsGauge({ name: "review_broken_gauge", help: "x" });
      (bad as unknown as { get: () => Promise<never> }).get = () => Promise.reject(new Error("collector broke"));
      const r = await fetch(`${base}${METRICS_PATH}`);
      expect(r.status).toBe(500);
      metricsRegistry.removeSingleMetric("review_broken_gauge");
      expect((await fetch(`${base}${METRICS_PATH}`)).status).toBe(200);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});

describe("QA fixes (Phase 17)", () => {
  it("redacts Basic / cookie headers, encoded and non-ASCII emails, spaced phones, argon2 hashes and secret fields", () => {
    expect(scrubText("401 for Authorization: Basic dXNlcjpzM2NyZXRwYXNz")).toBe("401 for Authorization: [redacted]");
    expect(scrubText("had cookie: rt=0f1e2d3c4b5a; sid=s%3Aabc")).toBe("had cookie: [redacted]");
    expect(scrubText("set-cookie: rt=abc; HttpOnly\nnext line")).toBe("set-cookie: [redacted]\nnext line");
    expect(scrubText("GET /by-email/asha.rao%40example.com")).toBe("GET /by-email/[email]");
    expect(scrubText("client zoë@exämple.com")).toBe("client [email]");
    expect(scrubText("call 416 - 555 - 0199")).toBe("call [number]");
    const out = scrubText('{ passwordHash: "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA", email: "a@b.co" } {"password":"hunter2","refresh_token":"abc","secret":"s"}');
    expect(out).not.toMatch(/argon2|hunter2|"abc"|"s"/);
    expect(out).toContain('{"password":"[redacted]","refresh_token":"[redacted]","secret":"[redacted]"}');
    // Bearer keeps its word, as before.
    expect(scrubText("Authorization: Bearer abc.def")).toBe("Authorization: Bearer [redacted]");
  });

  it("/metrics also answers 404 behind a proxy that sets X-Real-IP", async () => {
    const app = Fastify();
    registerHttpMetrics(app, "test");
    await app.ready();
    expect((await app.inject({ method: "GET", url: METRICS_PATH, headers: { "x-real-ip": "203.0.113.9" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: METRICS_PATH })).statusCode).toBe(200);
    await app.close();
  });

  it("default metrics: one event-loop monitor per process across module reloads, stopped when the last server closes", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ph = require("node:perf_hooks") as typeof PerfHooks;
    const made: { disable: jest.Mock }[] = [];
    const real = ph.monitorEventLoopDelay;
    const spy = jest.spyOn(ph, "monitorEventLoopDelay").mockImplementation((o) => {
      const h = real(o);
      const off = h.disable.bind(h);
      const disable = jest.fn(() => off());
      made.push({ disable });
      return Object.assign(h, { disable });
    });
    try {
      type Mod = typeof Observability;
      const load = () => {
        let m!: Mod;
        jest.isolateModules(() => {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          m = require("../src/observability") as Mod;
        });
        return m;
      };
      const a = load();
      const b = load();
      expect(a).not.toBe(b);
      const before = a.defaultMetricsState();
      const app1 = Fastify();
      const app2 = Fastify();
      a.registerHttpMetrics(app1, "test");
      b.registerHttpMetrics(app2, "test");
      await app1.ready();
      await app2.ready();
      // Started at most once in this process (none here if the suite's earlier servers still hold it).
      expect(made.length).toBeLessThanOrEqual(1);
      expect(b.defaultMetricsState()).toEqual({ started: true, users: before.users + 2 });
      expect((await app2.inject({ method: "GET", url: METRICS_PATH })).body).toContain("nodejs_eventloop_lag_p99_seconds");
      await app1.close();
      expect(a.defaultMetricsState().users).toBe(before.users + 1);
      await app2.close();
      expect(a.defaultMetricsState()).toEqual(before.users ? { started: true, users: before.users } : { started: false, users: 0 });
      if (!before.users) {
        expect(made).toHaveLength(1);
        expect(made[0]!.disable).toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe("QA fix: the Redis readiness check never leaves a connection open", () => {
  it("disconnects at its deadline when Redis accepts and never answers", async () => {
    const { createServer } = await import("node:net");
    const { redisCheck } = await import("../src/health");
    let open = 0;
    const silent = createServer((sock) => {
      open++;
      sock.resume(); // reads (and drops) what arrives, so the client's close is seen
      sock.on("close", () => open--);
    });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    try {
      const t0 = Date.now();
      await expect(redisCheck(`redis://127.0.0.1:${(silent.address() as AddressInfo).port}`, 300)()).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(1500);
      for (let i = 0; i < 20 && open > 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(open).toBe(0);
    } finally {
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });
});

describe("QA fix: tags, the trace and the fingerprint carry no data", () => {
  it("scrubs tag values and the fingerprint, and keeps only the trace's ids", () => {
    const e = scrubEvent({
      type: undefined,
      tags: { route: "/api/v1/clients/:id", client_email: "asha@x.ca" },
      fingerprint: ["asha@x.ca"],
      contexts: { trace: { trace_id: "a".repeat(32), span_id: "b".repeat(16), data: { "url.full": "https://api.x/c?search=asha@x.ca" } } },
    });
    expect(e.tags).toEqual({ route: "/api/v1/clients/:id", client_email: "[email]" });
    expect(e.fingerprint).toEqual(["[email]"]);
    expect(e.contexts!.trace).toEqual({ trace_id: "a".repeat(32), span_id: "b".repeat(16) });
  });
});
