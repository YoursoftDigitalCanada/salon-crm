// Fresh database for the db package's tests. Seeding happens per suite.
const { prepareTestDb } = require("../scripts/test-db.cjs");

module.exports = async function globalSetup() {
  const urls = await prepareTestDb("salon_crm_dbtest");
  process.env.TEST_OWNER_URL = urls.owner;
  process.env.TEST_APP_URL = urls.app;
  process.env.TEST_ADMIN_URL = urls.admin;
  process.env.TEST_PLATFORM_URL = urls.platform;
  // Phase 17: the worker\'s login (app_worker), for the worker-only cross-salon list (SECURITY.md).
  process.env.TEST_WORKER_URL = urls.worker;
};
