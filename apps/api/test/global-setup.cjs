// Fresh migrated + seeded database and an isolated, flushed Redis DB for the API tests.
const { prepareTestDb } = require("@salon/db/scripts/test-db.cjs");
const { Redis } = require("ioredis");

module.exports = async function globalSetup() {
  const urls = await prepareTestDb("salon_crm_apitest", { seed: true });
  process.env.TEST_DATABASE_URL = urls.app;
  process.env.TEST_ADMIN_URL = urls.admin;
  process.env.TEST_OWNER_URL = urls.owner;
  // Phase 16: the super-admin routes' own connection (app_platform, BYPASSRLS); see test/admin*.spec.ts.
  process.env.TEST_PLATFORM_URL = urls.platform;
  // Phase 17: the worker\'s login (app_worker), for the worker-only cross-salon list (SECURITY.md).
  process.env.TEST_WORKER_URL = urls.worker;
  const base = process.env.REDIS_URL ?? "redis://localhost:6379";
  const u = new URL(base);
  u.pathname = "/5";
  process.env.TEST_REDIS_URL = u.toString();
  const r = new Redis(process.env.TEST_REDIS_URL);
  await r.flushdb();
  await r.quit();
};
