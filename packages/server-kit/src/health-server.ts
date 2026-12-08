// Phase 17 (Dev B): a small node:http server with the same three endpoints the API and the voice service have
// (liveness, readiness of Postgres and Redis, Prometheus metrics), for processes with no HTTP API of their own: the
// worker and the tenant jobs runner (apps/api/src/ops/tenant-jobs.ts). Private network only (compose publishes no port).
import { createServer, type Server, type ServerResponse } from "node:http";
import { type HealthCheck, runChecks } from "./health";
import { holdDefaultMetrics, METRICS_PATH, metricsRegistry, metricsText } from "./observability";

export interface HealthServerOptions {
  service: string;
  port: number;
  host?: string;
  version: string;
  checks: Record<string, HealthCheck>;
}

export function startHealthServer(opts: HealthServerOptions): Promise<Server> {
  const startedAt = Date.now();
  const release = holdDefaultMetrics(opts.service);
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const head = req.method === "HEAD";
    // HEAD gets the same status and headers as GET, and no body.
    const send = (r: ServerResponse, status: number, type: string, body: string) => {
      r.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      r.end(head ? undefined : body);
    };
    const json = (status: number, body: unknown) => send(res, status, "application/json; charset=utf-8", JSON.stringify(body));
    if (req.method !== "GET" && !head) return json(405, { error: { code: "METHOD_NOT_ALLOWED", message: "GET only" } });
    if (path === "/api/v1/health")
      return json(200, { status: "ok", service: opts.service, version: opts.version, uptimeS: Math.round((Date.now() - startedAt) / 1000) });
    if (path === "/api/v1/ready") {
      void runChecks({ service: opts.service, version: opts.version, checks: opts.checks }).then(
        (r) => json(r.status === "ok" ? 200 : 503, r),
        () => json(503, { status: "degraded", service: opts.service }),
      );
      return;
    }
    if (path === METRICS_PATH) {
      void metricsText().then(
        (text) => send(res, 200, metricsRegistry.contentType, text),
        // Review nit: a failing collector must answer (500), not leave the scrape hanging or crash the process.
        () => json(500, { error: { code: "INTERNAL", message: "metrics unavailable" } }),
      );
      return;
    }
    return json(404, { error: { code: "NOT_FOUND", message: "Not found" } });
  });
  // Review (D63): the default metrics' event-loop monitor is let go when this server closes.
  server.once("close", release);
  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      release();
      reject(err);
    });
    server.listen(opts.port, opts.host ?? "0.0.0.0", () => resolve(server));
  });
}
