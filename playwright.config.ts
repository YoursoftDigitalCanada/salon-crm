import { defineConfig, devices } from "@playwright/test";

/**
 * Full E2E suite: every phase's specs run every time (PLAN.md §12, .overnight/SUPERVISOR.md §3).
 * Servers run from production builds (`pnpm build` first), against the local Postgres + Redis.
 */
const env = {
  NODE_ENV: "test",
  DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://localhost:5432/postgres",
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  CORS_ORIGINS: "http://localhost:4173,http://localhost:4174",
};

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: true,
  retries: 0,
  workers: process.env.CI ? 2 : 4,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "mobile", use: { ...devices["Pixel 7"] }, testMatch: /.*\.mobile\.spec\.ts/ },
  ],
  webServer: [
    { command: "node apps/api/dist/main.js", url: "http://localhost:4000/api/v1/health", env: { ...env, API_PORT: "4000" }, reuseExistingServer: false, timeout: 60_000 },
    { command: "node apps/voice/dist/main.js", url: "http://localhost:4100/api/v1/health", env: { ...env, VOICE_PORT: "4100" }, reuseExistingServer: false, timeout: 60_000 },
    { command: "pnpm --filter @salon/web preview", url: "http://localhost:4173", reuseExistingServer: false, timeout: 60_000 },
    { command: "pnpm --filter @salon/booking preview", url: "http://localhost:4174", reuseExistingServer: false, timeout: 60_000 },
  ],
});
