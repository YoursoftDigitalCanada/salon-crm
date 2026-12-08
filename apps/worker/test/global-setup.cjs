// Phase 13: a fresh migrated + seeded database and an isolated, flushed Redis DB for the worker's voice tests
// (as the API's and the voice service's; Redis DB 8 is used by no other suite).
const { prepareTestDb } = require("@salon/db/scripts/test-db.cjs");
const { Redis } = require("ioredis");

module.exports = async function globalSetup() {
  const urls = await prepareTestDb("salon_crm_workertest", { seed: true });
  // Phase 17: the worker logs in as app_worker (app_user plus app_rpt_tenants; SECURITY.md).
  process.env.TEST_DATABASE_URL = urls.worker;
  process.env.TEST_APP_URL = urls.app;
  process.env.TEST_ADMIN_URL = urls.admin;
  const u = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
  u.pathname = "/8";
  process.env.TEST_REDIS_URL = u.toString();
  const r = new Redis(process.env.TEST_REDIS_URL);
  await r.flushdb();
  await r.quit();
};
