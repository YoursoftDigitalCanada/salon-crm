-- A stylist's calendar feed (PLAN.md §C "plus an ICS feed"): a secret link their phone or Google/Apple/Outlook
-- calendar subscribes to. Only the sha256 of the token is kept; the link is shown once when made.
ALTER TABLE "staff" ADD COLUMN "ics_token_hash" TEXT;
CREATE UNIQUE INDEX "staff_ics_token_hash_key" ON "staff"("ics_token_hash") WHERE "ics_token_hash" IS NOT NULL;

-- Feed requests arrive without a salon: find it from the token hash (active, not removed stylists only).
CREATE OR REPLACE FUNCTION app_tenant_by_ics_token(p_hash text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT tenant_id FROM staff WHERE ics_token_hash = p_hash AND deleted_at IS NULL AND is_active
$$;
ALTER FUNCTION app_tenant_by_ics_token(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenant_by_ics_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_by_ics_token(text) TO app_user, app_admin;

SELECT app_secure_all();
