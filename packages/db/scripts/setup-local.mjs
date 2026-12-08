// Local/CI database bootstrap (idempotent). Run as a Postgres superuser:
//   SETUP_URL=postgresql://localhost:5432/postgres node scripts/setup-local.mjs
// Creates the dev + test databases and the application roles. Passwords here are LOCAL DEV values only;
// production roles are created by the infra setup with real secrets.
//
// Phase 17 review (item 3; p17-devB-decisions.md D68), production (NODE_ENV=production, the compose `migrate` step):
//   - it refuses to run unless APP_USER_PASSWORD, APP_ADMIN_PASSWORD, APP_PLATFORM_PASSWORD and APP_WORKER_PASSWORD are
//     all set (no role is ever made with a local default password);
//   - a missing role is created with its password; an existing role keeps its password unless ROTATE_ROLE_PASSWORDS=1
//     (a deploy never changes a live password by surprise; rotating is a deliberate step, GO_LIVE.md §1);
//   - app_monitor (the Postgres metrics exporter's login, role pg_monitor: statistics only, no table data) is made when
//     APP_MONITOR_PASSWORD is set (review item 13).
// Outside production a role's password is set every run, as before (the local defaults).
// SETUP_DRY_RUN=1 reads which roles exist and prints what it would do (passwords hidden), changing nothing.
import pg from "pg";

const url = process.env.SETUP_URL ?? "postgresql://localhost:5432/postgres";
const PRODUCTION = process.env.NODE_ENV === "production";
const ROTATE = process.env.ROTATE_ROLE_PASSWORDS === "1";
const DRY = process.env.SETUP_DRY_RUN === "1";
const REQUIRED = ["APP_USER_PASSWORD", "APP_ADMIN_PASSWORD", "APP_PLATFORM_PASSWORD", "APP_WORKER_PASSWORD"];
if (PRODUCTION) {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`setup-local: production needs every role's password; missing: ${missing.join(", ")} (GO_LIVE.md §1)`);
    process.exit(1);
  }
}
const DATABASES = (process.env.SETUP_DATABASES ?? "salon_crm,salon_crm_test").split(",");
const ROLES = [
  // app_user: what the API, voice service and worker connect as. Subject to row-level security.
  { name: "app_user", password: process.env.APP_USER_PASSWORD ?? "app_user_local", attrs: "LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE" },
  // app_admin: super-admin panel + tenant lookups by slug/phone. Bypasses RLS; used only on audited paths.
  { name: "app_admin", password: process.env.APP_ADMIN_PASSWORD ?? "app_admin_local", attrs: "LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE" },
  // app_platform (Phase 16, PLAN.md §4 "Super-admin"): the API's /v1/admin/* routes only (DATABASE_PLATFORM_URL). Bypasses
  // RLS to read across salons; its table grants (mostly read-only, no password or token columns) come from the migrations.
  { name: "app_platform", password: process.env.APP_PLATFORM_PASSWORD ?? "app_platform_local", attrs: "LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE" },
  // app_worker (Phase 17 security pass, SECURITY.md): the worker's login (DATABASE_WORKER_URL). A member of app_user, so
  // row-level security and every grant are the same, plus the worker-only cross-salon list app_rpt_tenants(), which
  // app_user (the API's and voice service's login) may no longer run.
  { name: "app_worker", password: process.env.APP_WORKER_PASSWORD ?? "app_worker_local", attrs: "LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE" },
  // app_monitor (Phase 17 review): the metrics exporter's login, granted pg_monitor below. Only when its password is set.
  ...(process.env.APP_MONITOR_PASSWORD ? [{ name: "app_monitor", password: process.env.APP_MONITOR_PASSWORD, attrs: "LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE" }] : []),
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
    // An existing role keeps its password in production unless rotating (its attributes are always made right).
    const setPassword = !exists || !PRODUCTION || ROTATE;
    const sql = `${v} ROLE ${r.name} WITH ${r.attrs}${setPassword ? ` PASSWORD '${r.password.replace(/'/g, "''")}'` : ""}`;
    if (DRY) console.log(`would run: ${sql.replace(/PASSWORD '.*'$/, "PASSWORD '***'")}`);
    else await admin.query(sql);
    return setPassword ? v : "KEEP";
  });
  console.log(verb === "KEEP" ? `kept role ${r.name} (password unchanged; ROTATE_ROLE_PASSWORDS=1 to change it)` : `${verb.toLowerCase()}d role ${r.name}${DRY ? " (dry run)" : ""}`);
}
if (DRY) {
  await admin.end();
  console.log("dry run: nothing changed");
  process.exit(0);
}
// app_worker inherits app_user's grants (and so its row-level security).
await withRetry(() => admin.query("GRANT app_user TO app_worker"));
// app_monitor reads Postgres's statistics views (pg_monitor), never a table of the app.
if (ROLES.some((r) => r.name === "app_monitor")) await withRetry(() => admin.query("GRANT pg_monitor TO app_monitor"));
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
  await c.query("GRANT USAGE ON SCHEMA public TO app_user, app_admin, app_platform, app_worker");
  await c.end();
}
await admin.end();
console.log("local database setup done");
