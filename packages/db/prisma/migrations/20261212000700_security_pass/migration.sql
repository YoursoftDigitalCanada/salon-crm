-- Phase 17 security pass (Dev A; SECURITY.md).
--
-- 1. app_rpt_tenants() lists every live salon's id. It is the worker's (stats rebuild, billing dunning), but app_user is
--    also the API's and the voice service's login, so any SQL run as the API could list every salon. It now belongs to
--    app_worker: the worker's own login, a member of app_user (same row-level security, same grants) plus this one
--    list. The role is made by packages/db/scripts/setup-local.mjs with its password; if a database is migrated before
--    that ran, it is made here without a login so the grants below hold (setup-local then sets LOGIN and the password).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    CREATE ROLE app_worker NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
GRANT app_user TO app_worker;
GRANT USAGE ON SCHEMA public TO app_worker;
REVOKE EXECUTE ON FUNCTION app_rpt_tenants() FROM app_user;
GRANT EXECUTE ON FUNCTION app_rpt_tenants() TO app_worker, app_admin;
-- Phase 17 review (finding 10): the other cross-salon functions only the worker calls go the same way. app_rpt_refresh()
-- refreshes every salon's report views and app_rpt_refreshed_at() reads when (apps/worker/src/stats/rebuild.ts; the
-- demo seed runs as app_admin). Kept for app_user because the API calls them: app_wa_cost_tenants (wa-costs.service.ts,
-- wa-catalog.service.ts), app_team_whatsapp_tenants (team-bot.service.ts), app_rpt_refresh_state (reports.service.ts).
-- app_billing_scan is already not app_user's (Phase 16 review). Reviewed list: packages/db/test/security-pass.spec.ts.
REVOKE EXECUTE ON FUNCTION app_rpt_refresh() FROM app_user;
GRANT EXECUTE ON FUNCTION app_rpt_refresh() TO app_worker, app_admin;
REVOKE EXECUTE ON FUNCTION app_rpt_refreshed_at(text) FROM app_user;
GRANT EXECUTE ON FUNCTION app_rpt_refreshed_at(text) TO app_worker, app_admin;

-- 2. Secrets at rest. webhooks_out.secret (outbound webhook signing secret; no code writes it yet) was a plaintext
--    column: renamed to secret_enc, so whoever builds outbound webhooks stores it AES-256-GCM encrypted like every other
--    provider secret (apps/api/src/common/crypto.ts). Its column privileges move with it (app_platform still can't
--    read it). channel_accounts.webhook_secret was never written or read (Telegram's secret is derived per salon,
--    Viber and Twilio sign with the encrypted config): dropped rather than left as a plaintext slot.
--    The rename doesn't encrypt anything, so it refuses to run over existing rows (review finding 14): nothing has ever
--    written this table, so a fresh or current install is empty; a row here means someone stored plaintext secrets.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM webhooks_out) THEN
    RAISE EXCEPTION 'webhooks_out has rows: their plaintext secret would be renamed to secret_enc unencrypted. Encrypt each secret with ENCRYPTION_KEY (apps/api/src/common/crypto.ts) or delete the rows, then run the migration again.';
  END IF;
END
$$;
ALTER TABLE webhooks_out RENAME COLUMN secret TO secret_enc;
COMMENT ON COLUMN webhooks_out.secret_enc IS 'Signing secret, AES-256-GCM (base64 iv|tag|ciphertext, ENCRYPTION_KEY); never plaintext';
ALTER TABLE channel_accounts DROP COLUMN webhook_secret;
