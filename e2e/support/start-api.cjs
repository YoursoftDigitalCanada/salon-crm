// E2E API server: a fresh migrated + seeded database and a flushed Redis DB, then the production build.
const path = require("node:path");
const root = path.resolve(__dirname, "../..");
const apiDir = path.join(root, "apps/api");
const { prepareTestDb } = require(require.resolve("@salon/db/scripts/test-db.cjs", { paths: [apiDir] }));
const { Redis } = require(require.resolve("ioredis", { paths: [apiDir] }));

(async () => {
  const urls = await prepareTestDb("salon_crm_e2e", { seed: true });
  process.env.DATABASE_URL = urls.app;
  // Phase 16: the super-admin panel's connection (app_platform); without it /admin answers 503.
  process.env.DATABASE_PLATFORM_URL = urls.platform;
  const r = new Redis(process.env.REDIS_URL);
  await r.flushdb();
  await r.quit();
  require(path.join(apiDir, "dist/main.js"));
})().catch((e) => {
  console.error(e.stderr ? String(e.stderr) : e);
  process.exit(1);
});
