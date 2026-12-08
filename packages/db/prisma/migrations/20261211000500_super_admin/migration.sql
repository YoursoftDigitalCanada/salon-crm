-- Phase 16 (Dev B): the super-admin panel (PLAN.md §2A "Super-admin", §4 "Super-admin", §5.1, acceptance #13).

-- 1. The platform role (PLAN.md §4: "a separate platform connection role with BYPASSRLS, only on /v1/admin/*").
--    Named app_platform after app_user / app_admin. Created with a password by scripts/setup-local.mjs locally and by
--    the infra setup in production; a NOLOGIN placeholder here if it is missing, as 20261207000200_security does.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_platform') THEN CREATE ROLE app_platform NOLOGIN BYPASSRLS; END IF;
END $$;

-- 2. Impersonation sessions: a platform admin acting as a salon member (owner by default), for a short time, audited.
CREATE TABLE "impersonation_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "admin_user_id" UUID NOT NULL,
    "target_user_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "ip" TEXT,
    "user_agent" TEXT,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3),
    "end_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "impersonation_sessions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "impersonation_sessions_tenant_id_id_key" ON "impersonation_sessions"("tenant_id", "id");
CREATE INDEX "impersonation_sessions_tenant_id_started_at_idx" ON "impersonation_sessions"("tenant_id", "started_at");
CREATE INDEX "impersonation_sessions_admin_user_id_idx" ON "impersonation_sessions"("admin_user_id");
-- Not CASCADE (review fix): deleting a user who acted or was acted as is refused, so the record of who acted as whom
-- is never erased with them. NO ACTION refuses exactly as RESTRICT does (checked at statement end); the schema
-- meta-check forbids RESTRICT keys (test/meta.spec.ts), so this is the form that keeps it.
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_not_self" CHECK (admin_user_id <> target_user_id);
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_time_order" CHECK (expires_at > started_at AND (ended_at IS NULL OR ended_at >= started_at));
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_end_reason" CHECK (end_reason IS NULL OR end_reason IN ('stopped', 'stopped_by_admin', 'expired'));
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_reason_len" CHECK (char_length(reason) BETWEEN 3 AND 500);

-- 3. Global announcements (the table is Phase 1's): plain text, a window, and who has dismissed one.
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_title_len" CHECK (char_length(title) BETWEEN 1 AND 120);
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_body_len" CHECK (char_length(body) BETWEEN 1 AND 2000);
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_time_order" CHECK (ends_at IS NULL OR ends_at > starts_at);

CREATE TABLE "announcement_dismissals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "announcement_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "announcement_dismissals_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "announcement_dismissals_announcement_id_user_id_key" ON "announcement_dismissals"("announcement_id", "user_id");
CREATE INDEX "announcement_dismissals_user_id_idx" ON "announcement_dismissals"("user_id");
ALTER TABLE "announcement_dismissals" ADD CONSTRAINT "announcement_dismissals_announcement_id_fkey" FOREIGN KEY ("announcement_id") REFERENCES "announcements"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "announcement_dismissals" ADD CONSTRAINT "announcement_dismissals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- No salon here: each user sees and writes only their own dismissals (review log #22: no platform table readable by all).
ALTER TABLE "announcement_dismissals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "announcement_dismissals" FORCE ROW LEVEL SECURITY;
CREATE POLICY dismissal_own ON "announcement_dismissals"
  USING (user_id = app_current_user()) WITH CHECK (user_id = app_current_user());

-- 4. What app_platform may do. Read every table (across salons: BYPASSRLS), but never a password, 2FA secret,
--    session or email token, nor any provider secret: a column whose name marks it as one (app_secret_column below:
--    *_enc, *_hash, *secret*, *password*, *token*, pin, otp, api_key, keys) is left out of a column-level SELECT grant,
--    so `SELECT *` and naming the column are both refused, and a new secret column is covered by its name alone.
--    Write only the platform's own rows (announcements, impersonation sessions, audit rows). A salon's own data
--    (feature flags, …) is changed through the application's path (withTenant as app_user) or the billing service,
--    never by this role. Re-applied by app_secure_all() after every later migration.
CREATE OR REPLACE FUNCTION app_secret_column(col text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (col ~ '(password|secret|_enc$|_hash$|token)' OR col IN ('pin', 'otp', 'api_key', 'keys'))
     AND col NOT IN ('token_count', 'tokens_in', 'tokens_out', 'input_tokens', 'output_tokens')
$$;

CREATE OR REPLACE FUNCTION app_grant_platform() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  safe text;
BEGIN
  GRANT USAGE ON SCHEMA public TO app_platform;
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM app_platform;
  GRANT SELECT ON ALL TABLES IN SCHEMA public TO app_platform;
  -- Tables (and views) with a secret column: only their other columns. Table-level REVOKE drops column grants too,
  -- so the safe columns are granted afresh each time.
  FOR r IN
    SELECT c.oid, c.relname FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND app_secret_column(a.attname))
  LOOP
    EXECUTE format('REVOKE ALL ON %I FROM app_platform', r.relname);
    SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum) INTO safe
      FROM pg_attribute a WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped AND NOT app_secret_column(a.attname);
    IF safe IS NOT NULL THEN EXECUTE format('GRANT SELECT (%s) ON %I TO app_platform', safe, r.relname); END IF;
  END LOOP;
  -- users: only the columns the panel shows (narrower than the pattern: no google sub, no preferences).
  REVOKE ALL ON users FROM app_platform;
  GRANT SELECT (id, email, name, phone, avatar_url, locale, email_verified_at, is_platform_admin, last_login_at, created_at, updated_at, deleted_at)
    ON users TO app_platform;
  REVOKE ALL ON refresh_tokens, auth_tokens, oauth_accounts, _prisma_migrations FROM app_platform;
  GRANT INSERT, UPDATE, DELETE ON announcements TO app_platform;
  GRANT INSERT, UPDATE ON impersonation_sessions TO app_platform;
  GRANT INSERT ON audit_logs TO app_platform;

  -- The application roles (review fix): what they need of the platform tables, nothing more.
  -- app_user reads announcements (the banner) and, for its own salon, impersonation sessions (the banner, the
  -- guard); it may end one (POST /impersonation/stop: ended_at, end_reason) but never create, change or erase one.
  REVOKE ALL ON announcements, impersonation_sessions FROM app_user;
  GRANT SELECT ON announcements, impersonation_sessions TO app_user;
  GRANT UPDATE (ended_at, end_reason, updated_at) ON impersonation_sessions TO app_user;
  -- app_admin (the worker's BYPASSRLS role) ends a session at its expiry (the same columns); it never erases one,
  -- and the audit log is append-only for it too (no retention or purge job deletes audit rows; tenant deletion's
  -- ON DELETE CASCADE runs as the table owner and needs no grant).
  REVOKE ALL ON announcements, impersonation_sessions FROM app_admin;
  GRANT SELECT ON announcements, impersonation_sessions TO app_admin;
  GRANT UPDATE (ended_at, end_reason, updated_at) ON impersonation_sessions TO app_admin;
  REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM app_admin;
END $$;

-- Same body as 20261207000200_security's, plus the platform grants.
CREATE OR REPLACE FUNCTION app_grant_all() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  GRANT USAGE ON SCHEMA public TO app_user, app_admin;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user, app_admin;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user, app_admin;
  -- The audit log is append-only for the application.
  REVOKE UPDATE, DELETE ON audit_logs FROM app_user;
  -- Migration bookkeeping is not the application's business.
  REVOKE ALL ON _prisma_migrations FROM app_user, app_admin;
  PERFORM app_grant_platform();
END $$;

-- Same body as 20261207000200_security's, plus app_grant_platform() as the very last step (review: the app roles'
-- limits on impersonation_sessions and audit_logs must survive anything that runs before it). app_grant_all() above
-- calls it too, so a migration that redefines app_grant_all() from the older body (without the call) still ends here
-- with the limits applied; running it twice is harmless.
CREATE OR REPLACE FUNCTION app_secure_all() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app_secure_tenant_tables();
  PERFORM app_harden_tenant_fks();
  PERFORM app_attach_touch_triggers();
  PERFORM app_grant_all();
  PERFORM app_grant_platform();
END $$;

SELECT app_secure_all();
