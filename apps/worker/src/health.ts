// Phase 17 (Dev B): the worker has no HTTP API, so it gets the small health, readiness and metrics server from
// server-kit (packages/server-kit/src/health-server.ts), on the private network only (compose publishes no port).
import type { Server } from "node:http";
import { type HealthCheck, startHealthServer as start } from "@salon/server-kit";

export interface WorkerHealthOptions {
  port: number;
  host?: string;
  version: string;
  checks: Record<string, HealthCheck>;
}

export function startHealthServer(opts: WorkerHealthOptions): Promise<Server> {
  return start({ service: "worker", ...opts });
}
