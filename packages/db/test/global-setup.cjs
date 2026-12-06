// Fresh database for the db package's tests: drop, create, roles, migrations. Seeding happens per suite.
// PG_SUPER_URL must be a superuser (local default: your OS user over the local socket; CI sets postgres:postgres).
const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const pg = require("pg");

const DB = "salon_crm_dbtest";

function withDb(url, db) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

module.exports = async function globalSetup() {
  const superUrl = process.env.PG_SUPER_URL ?? `postgresql://${os.userInfo().username}@localhost:5432/postgres`;
  const c = new pg.Client({ connectionString: superUrl });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await c.end();
  const root = path.resolve(__dirname, "..");
  execFileSync("node", ["scripts/setup-local.mjs"], {
    cwd: root,
    env: { ...process.env, SETUP_URL: superUrl, SETUP_DATABASES: DB },
    stdio: "pipe",
  });
  execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: root,
    env: { ...process.env, DATABASE_OWNER_URL: withDb(superUrl, DB) },
    stdio: "pipe",
  });
  const host = new URL(superUrl).host;
  process.env.TEST_OWNER_URL = withDb(superUrl, DB);
  process.env.TEST_APP_URL = `postgresql://app_user:${process.env.APP_USER_PASSWORD ?? "app_user_local"}@${host}/${DB}`;
  process.env.TEST_ADMIN_URL = `postgresql://app_admin:${process.env.APP_ADMIN_PASSWORD ?? "app_admin_local"}@${host}/${DB}`;
};
