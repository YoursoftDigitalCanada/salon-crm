-- Phase 11: WhatsApp templates (PLAN.md review log #55). Meta's template status webhooks name the WhatsApp Business
-- account (WABA), not a number, so the salons on that account are found by its id. Two salons (two branches run as
-- separate salons) may share one WABA, so this returns every one.
CREATE OR REPLACE FUNCTION app_tenant_by_waba_id(p_waba_id text) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT tenant_id FROM wa_accounts WHERE waba_id = p_waba_id AND deleted_at IS NULL
$$;
ALTER FUNCTION app_tenant_by_waba_id(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenant_by_waba_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_by_waba_id(text) TO app_user, app_admin;
CREATE INDEX wa_accounts_waba_id_idx ON wa_accounts (waba_id) WHERE deleted_at IS NULL;

-- One live template per account, name and language is Meta's rule already (wa_templates_wa_account_id_name_language_key);
-- ours: one live template per salon, event and language.
CREATE UNIQUE INDEX wa_templates_one_per_event ON wa_templates (tenant_id, event_key, language) WHERE deleted_at IS NULL AND event_key IS NOT NULL;
