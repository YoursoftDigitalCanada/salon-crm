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

/**
 * The API and the voice service share the voice service's secret (the browser test call's ticket, a call's tools) and
 * the E2E database: the voice service reads it as the app's role, as e2e/support/start-api.cjs's prepareTestDb makes it
 * (packages/db/scripts/test-db.cjs: host from PG_SUPER_URL, password APP_USER_PASSWORD). The AI is the local stand-in.
 */
const VOICE_INTERNAL_TOKEN = "e2e-voice-internal-token-0123456789abcdef";
const voiceEnv = {
  DATABASE_URL: `postgresql://app_user:${process.env.APP_USER_PASSWORD ?? "app_user_local"}@${new URL(process.env.PG_SUPER_URL ?? "postgresql://localhost:5432/postgres").host}/salon_crm_e2e`,
  VOICE_PUBLIC_URL: "http://localhost:4100",
  API_INTERNAL_URL: "http://localhost:4000",
  VOICE_INTERNAL_TOKEN,
  AI_MODE: "fake",
  // Phase 18A: the salon's own Twilio keys are read (to check its webhooks), as the API keeps them.
  ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
};

/** Test-only secrets (never used outside E2E); mail is captured and readable at GET /api/v1/dev/mail. */
const apiEnv = {
  REDIS_URL: redisDb(6),
  WEB_URL: "http://localhost:4173",
  // The manage links in booking answers and emails point at the booking site's preview.
  BOOKING_URL: "http://localhost:4174",
  API_PUBLIC_URL: "http://localhost:4000",
  JWT_ACCESS_SECRET: "e2e-access-secret-0123456789abcdef0123456789",
  REFRESH_TOKEN_PEPPER: "e2e-refresh-pepper-0123456789abcdef01234567",
  ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
  MAIL_TRANSPORT: "capture",
  COOKIE_SECURE: "false",
  // Uploaded logos land in an ignored folder, served by the API at /api/v1/files.
  STORAGE_LOCAL_DIR: "test-results/e2e-uploads",
  // The browser test call (review log #74, step 6): signed for, and opened on, the voice service.
  VOICE_INTERNAL_TOKEN,
  VOICE_PUBLIC_URL: "http://localhost:4100",
};

function redisDb(n: number): string {
  const u = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
  u.pathname = `/${n}`;
  return u.toString();
}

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
    {
      // Fresh salon_crm_e2e database (migrated + demo seed) and flushed Redis DB 6, then the API build.
      command: "node e2e/support/start-api.cjs",
      url: "http://localhost:4000/api/v1/health",
      env: { ...env, ...apiEnv, API_PORT: "4000" },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    { command: "node apps/voice/dist/main.js", url: "http://localhost:4100/api/v1/health", env: { ...env, ...voiceEnv, VOICE_PORT: "4100" }, reuseExistingServer: false, timeout: 60_000 },
    { command: "pnpm --filter @salon/web preview", url: "http://localhost:4173", reuseExistingServer: false, timeout: 60_000 },
    { command: "pnpm --filter @salon/booking preview", url: "http://localhost:4174", reuseExistingServer: false, timeout: 60_000 },
  ],
});
