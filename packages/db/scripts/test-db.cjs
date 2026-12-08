// Create a fresh, migrated database for a test suite (db tests, api tests, E2E server).
// Usage from code: await require("@salon/db/scripts/test-db.cjs").prepareTestDb("salon_crm_apitest", { seed: true })
// CLI: node packages/db/scripts/test-db.cjs <name> [--seed]
// PG_SUPER_URL must be a superuser (local default: your OS user on localhost; CI sets postgres:postgres).
const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const pg = require("pg");

function withDb(url, db) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

async function prepareTestDb(name, opts = {}) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`bad database name ${name}`);
  const superUrl = process.env.PG_SUPER_URL ?? `postgresql://${os.userInfo().username}@localhost:5432/postgres`;
  const c = new pg.Client({ connectionString: superUrl });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await c.end();
  const root = path.resolve(__dirname, "..");
  execFileSync("node", ["scripts/setup-local.mjs"], { cwd: root, env: { ...process.env, SETUP_URL: superUrl, SETUP_DATABASES: name }, stdio: "pipe" });
  execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], { cwd: root, env: { ...process.env, DATABASE_OWNER_URL: withDb(superUrl, name) }, stdio: "pipe" });
  const host = new URL(superUrl).host;
  const urls = {
    owner: withDb(superUrl, name),
    app: `postgresql://app_user:${process.env.APP_USER_PASSWORD ?? "app_user_local"}@${host}/${name}`,
    admin: `postgresql://app_admin:${process.env.APP_ADMIN_PASSWORD ?? "app_admin_local"}@${host}/${name}`,
    // Phase 16: the super-admin routes' role (BYPASSRLS, read-mostly; DATABASE_PLATFORM_URL).
    platform: `postgresql://app_platform:${process.env.APP_PLATFORM_PASSWORD ?? "app_platform_local"}@${host}/${name}`,
    // Phase 17: the worker's role (app_user plus the worker-only cross-salon list; DATABASE_WORKER_URL).
    worker: `postgresql://app_worker:${process.env.APP_WORKER_PASSWORD ?? "app_worker_local"}@${host}/${name}`,
  };
  if (opts.seed) {
    execFileSync("node", ["dist/seed.js"], { cwd: root, env: { ...process.env, SEED_ADMIN_URL: urls.admin, SEED_APP_URL: urls.app, SEED_DATABASE: name }, stdio: "pipe" });
  }
  return urls;
}

module.exports = { prepareTestDb };

if (require.main === module) {
  const [name, flag] = process.argv.slice(2);
  prepareTestDb(name, { seed: flag === "--seed" })
    .then((u) => console.log(`prepared ${name} (${u.app.replace(/:[^:@/]+@/, ":***@")})`))
    .catch((e) => {
      console.error(e.stderr ? String(e.stderr) : e);
      process.exit(1);
    });
}
