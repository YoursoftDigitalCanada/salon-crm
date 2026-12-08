// Local/CI database bootstrap (idempotent). Run as a Postgres superuser:
//   SETUP_URL=postgresql://localhost:5432/postgres node scripts/setup-local.mjs
// Creates the dev + test databases and the application roles. Passwords here are LOCAL DEV values only;
// production roles are created by the infra setup with real secrets.
import pg from "pg";

const url = process.env.SETUP_URL ?? "postgresql://localhost:5432/postgres";
const DATABASES = (process.env.SETUP_DATABASES ?? "salon_crm,salon_crm_test").split(",");
const ROLES = [
  // app_user: what the API, voice service and worker connect as. Subject to row-level security.
  { name: "app_user", password: process.env.APP_USER_PASSWORD ?? "app_user_local", attrs: "LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE" },
  // app_admin: super-admin panel + tenant lookups by slug/phone. Bypasses RLS; used only on audited paths.
  { name: "app_admin", password: process.env.APP_ADMIN_PASSWORD ?? "app_admin_local", attrs: "LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE" },
  // app_platform (Phase 16, PLAN.md §4 "Super-admin"): the API's /v1/admin/* routes only (DATABASE_PLATFORM_URL). Bypasses
  // RLS to read across salons; its table grants (mostly read-only, no password or token columns) come from the migrations.
  { name: "app_platform", password: process.env.APP_PLATFORM_PASSWORD ?? "app_platform_local", attrs: "LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE" },
];

// Several test suites run this at the same moment (turbo runs them in parallel). Roles are shared by the whole server,
// so two runs can update the same role at once and Postgres refuses one ("tuple concurrently updated", or a duplicate
// on CREATE): try again a few times; the end state is the same either way.
const RACE = /tuple concurrently updated|already exists|duplicate key value/;
async function withRetry(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= 5 || !RACE.test(String(e?.message))) throw e;
      await new Promise((r) => setTimeout(r, 100 * attempt + Math.floor(Math.random() * 100)));
    }
  }
}

const admin = new pg.Client({ connectionString: url });
await admin.connect();
for (const r of ROLES) {
  const verb = await withRetry(async () => {
    const exists = (await admin.query("select 1 from pg_roles where rolname = $1", [r.name])).rowCount;
    const v = exists ? "ALTER" : "CREATE";
    await admin.query(`${v} ROLE ${r.name} WITH ${r.attrs} PASSWORD '${r.password.replace(/'/g, "''")}'`);
    return v;
  });
  console.log(`${verb.toLowerCase()}d role ${r.name}`);
}
for (const db of DATABASES) {
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error(`bad database name ${db}`);
  const exists = (await admin.query("select 1 from pg_database where datname = $1", [db])).rowCount;
  if (!exists) {
    await admin.query(`CREATE DATABASE ${db}`);
    console.log(`created database ${db}`);
  }
  const c = new pg.Client({ connectionString: url.replace(/\/[^/?]*(\?|$)/, `/${db}$1`) });
  await c.connect();
  await c.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
  await c.query("GRANT USAGE ON SCHEMA public TO app_user, app_admin, app_platform");
  await c.end();
}
await admin.end();
console.log("local database setup done");
