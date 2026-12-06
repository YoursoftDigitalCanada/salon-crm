// Local/CI database bootstrap (idempotent). Run as a Postgres superuser:
//   SETUP_URL=postgresql://localhost:5432/postgres node scripts/setup-local.mjs
// Creates the dev + test databases and the two application roles. Passwords here are LOCAL DEV values only;
// production roles are created by the infra setup with real secrets.
import pg from "pg";

const url = process.env.SETUP_URL ?? "postgresql://localhost:5432/postgres";
const DATABASES = (process.env.SETUP_DATABASES ?? "salon_crm,salon_crm_test").split(",");
const ROLES = [
  // app_user: what the API, voice service and worker connect as. Subject to row-level security.
  { name: "app_user", password: process.env.APP_USER_PASSWORD ?? "app_user_local", attrs: "LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE" },
  // app_admin: super-admin panel + tenant lookups by slug/phone. Bypasses RLS; used only on audited paths.
  { name: "app_admin", password: process.env.APP_ADMIN_PASSWORD ?? "app_admin_local", attrs: "LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE" },
];

const admin = new pg.Client({ connectionString: url });
await admin.connect();
for (const r of ROLES) {
  const exists = (await admin.query("select 1 from pg_roles where rolname = $1", [r.name])).rowCount;
  const verb = exists ? "ALTER" : "CREATE";
  await admin.query(`${verb} ROLE ${r.name} WITH ${r.attrs} PASSWORD '${r.password.replace(/'/g, "''")}'`);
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
  await c.query("GRANT USAGE ON SCHEMA public TO app_user, app_admin");
  await c.end();
}
await admin.end();
console.log("local database setup done");
