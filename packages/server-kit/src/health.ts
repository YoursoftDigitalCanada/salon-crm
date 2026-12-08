import { Controller, Get, HttpStatus, Inject, Res } from "@nestjs/common";
import { Public } from "./validation";
import type { FastifyReply } from "fastify";
import { Client } from "pg";
import Redis from "ioredis";

export type HealthCheck = () => Promise<void>;
export interface HealthOptions {
  service: string;
  version: string;
  checks: Record<string, HealthCheck>;
  timeoutMs?: number;
}
export const HEALTH_OPTIONS = Symbol("HEALTH_OPTIONS");

export interface ReadyResult {
  status: "ok" | "degraded";
  service: string;
  checks: Record<string, { ok: boolean; ms: number; error?: string }>;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Run every check in parallel; one failing or hanging check never blocks the others. */
export async function runChecks(opts: HealthOptions): Promise<ReadyResult> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const entries = await Promise.all(
    Object.entries(opts.checks).map(async ([name, check]) => {
      const start = Date.now();
      try {
        await withTimeout(check(), timeoutMs, name);
        return [name, { ok: true, ms: Date.now() - start }] as const;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return [name, { ok: false, ms: Date.now() - start, error }] as const;
      }
    }),
  );
  const checks = Object.fromEntries(entries);
  const status = entries.every(([, r]) => r.ok) ? "ok" : "degraded";
  return { status, service: opts.service, checks };
}

@Public()
@Controller()
export class HealthController {
  private readonly startedAt = Date.now();
  constructor(@Inject(HEALTH_OPTIONS) private readonly opts: HealthOptions) {}

  /** Liveness: the process is up. Never touches dependencies. */
  @Get("health")
  health() {
    return {
      status: "ok",
      service: this.opts.service,
      version: this.opts.version,
      uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  /** Readiness: dependencies reachable. 503 when any check fails. */
  @Get("ready")
  async ready(@Res({ passthrough: true }) reply: FastifyReply) {
    const result = await runChecks(this.opts);
    if (result.status !== "ok") reply.status(HttpStatus.SERVICE_UNAVAILABLE);
    return result;
  }
}

/** Postgres check: open, `select 1`, close. A new short-lived client so a broken pool can't mask a failure. */
export const postgresCheck =
  (url: string): HealthCheck =>
  async () => {
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 1500, query_timeout: 1500 });
    try {
      await client.connect();
      await client.query("select 1");
    } finally {
      await client.end().catch(() => undefined);
    }
  };

/**
 * Redis check: PING on a short-lived connection, no retries. QA (Phase 17): the connection is always closed, also when
 * Redis accepts it but never answers (runChecks gives up after 2 s and the PING would wait for good, keeping the
 * connection open): after `deadlineMs` it is disconnected, which ends the PING with an error.
 */
export const redisCheck =
  (url: string, deadlineMs = 1800): HealthCheck =>
  async () => {
    const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 1500, enableOfflineQueue: false, retryStrategy: () => null });
    redis.on("error", () => undefined);
    // disconnect() alone leaves the socket of a connection still being set up open: at the deadline it is destroyed
    // (closed on this side at once; the peer sees the close when it next reads, as Redis does).
    const stream = () => (redis as unknown as { stream?: { destroy(): void } }).stream;
    const timer = setTimeout(() => {
      stream()?.destroy();
      redis.disconnect();
    }, deadlineMs);
    try {
      await redis.connect();
      const pong = await redis.ping();
      if (pong !== "PONG") throw new Error(`unexpected PING reply: ${pong}`);
    } finally {
      clearTimeout(timer);
      stream()?.destroy();
      redis.disconnect();
    }
  };
