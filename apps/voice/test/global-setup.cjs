// A fresh migrated + seeded database and an isolated, flushed Redis DB for the voice tests (as the API's).
const { prepareTestDb } = require("@salon/db/scripts/test-db.cjs");
const { Redis } = require("ioredis");

module.exports = async function globalSetup() {
  const urls = await prepareTestDb("salon_crm_voicetest", { seed: true });
  process.env.TEST_DATABASE_URL = urls.app;
  process.env.TEST_ADMIN_URL = urls.admin;
  const u = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
  u.pathname = "/7";
  process.env.TEST_REDIS_URL = u.toString();
  const r = new Redis(process.env.TEST_REDIS_URL);
  await r.flushdb();
  await r.quit();
};
