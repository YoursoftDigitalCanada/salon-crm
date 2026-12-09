-- Phase 18C: a salon connects WhatsApp with its own Meta app instead of the platform's Embedded Signup. The owner pastes
-- the app's id and secret, a System User token, and the account and number ids. The token (and a PIN, when we
-- registered the number) stay in access_token_enc as before; the app's secret and the salon's own webhook verify token
-- are kept, encrypted like it (AES-256-GCM, JSON { appSecret, verifyToken }), in own_app_enc. The app id is not a
-- secret (it names the app for template sample uploads). Disconnecting clears both encrypted columns, which also ends
-- the salon's own webhook URL (/hooks/whatsapp/salon/:tenantId).
ALTER TYPE "WaConnectedVia" ADD VALUE IF NOT EXISTS 'own_app';
ALTER TABLE "wa_accounts" ADD COLUMN "app_id" TEXT;
ALTER TABLE "wa_accounts" ADD COLUMN "own_app_enc" TEXT;

-- Webhook routing (the platform hook arrives without a salon): which salon has this number or account, and how it is
-- connected, so the platform's hook can leave a salon on its own app to that app's hook (a salon's events come in by
-- one door only). Same rules as app_tenant_by_wa_phone_id / app_tenant_by_waba_id, plus: not for a deleted salon.
CREATE OR REPLACE FUNCTION app_wa_route_by_phone_id(p_phone_number_id text) RETURNS TABLE (tenant_id uuid, connected_via text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT w.tenant_id, w.connected_via::text FROM wa_accounts w JOIN tenants t ON t.id = w.tenant_id
   WHERE w.phone_number_id = p_phone_number_id AND w.deleted_at IS NULL AND t.deleted_at IS NULL
$$;
ALTER FUNCTION app_wa_route_by_phone_id(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_wa_route_by_phone_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_wa_route_by_phone_id(text) TO app_user, app_admin;

CREATE OR REPLACE FUNCTION app_wa_route_by_waba_id(p_waba_id text) RETURNS TABLE (tenant_id uuid, connected_via text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT w.tenant_id, w.connected_via::text FROM wa_accounts w JOIN tenants t ON t.id = w.tenant_id
   WHERE w.waba_id = p_waba_id AND w.deleted_at IS NULL AND t.deleted_at IS NULL
$$;
ALTER FUNCTION app_wa_route_by_waba_id(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_wa_route_by_waba_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_wa_route_by_waba_id(text) TO app_user, app_admin;

SELECT app_secure_all();
