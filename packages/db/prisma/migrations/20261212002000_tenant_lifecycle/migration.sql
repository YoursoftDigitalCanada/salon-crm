-- Phase 17 review (Dev B; p17-devB-decisions.md D50-D56): what a salon's deletion leaves behind, and the jobs that finish it.
--
-- 1. Platform invoices outlive a purged salon (tax records: kept 6 years, to be confirmed with an accountant, CRA). The
--    foreign key no longer cascades: tenant_id becomes NULL, and the purge first copies who the invoice was for into
--    tenant_name / tenant_ref (tenant_ref is a plain uuid, no foreign key). With tenant_id NULL the row is outside every
--    salon's row-level security; only BYPASSRLS roles (app_platform, app_admin) and the function in 4 see it.
ALTER TABLE "platform_invoices" ALTER COLUMN "tenant_id" DROP NOT NULL;
ALTER TABLE "platform_invoices" ADD COLUMN "tenant_name" TEXT;
ALTER TABLE "platform_invoices" ADD COLUMN "tenant_ref" UUID;
ALTER TABLE "platform_invoices" DROP CONSTRAINT "platform_invoices_tenant_id_fkey";
ALTER TABLE "platform_invoices" ADD CONSTRAINT "platform_invoices_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 2. The daily sweep's list of deleted salons whose restore window is over (cutoff = now - TENANT_PURGE_DAYS). Id-only,
--    like app_rpt_tenants, and the worker's alone (the tenant jobs runner logs in as app_worker).
CREATE OR REPLACE FUNCTION app_tenants_due_for_purge(cutoff timestamptz) RETURNS TABLE (tenant_id uuid, deleted_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id, deleted_at FROM tenants WHERE deleted_at IS NOT NULL AND deleted_at < cutoff ORDER BY deleted_at, id
$$;
ALTER FUNCTION app_tenants_due_for_purge(timestamptz) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenants_due_for_purge(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenants_due_for_purge(timestamptz) TO app_worker, app_admin;

-- 3. After a purge, the people who belonged only to that salon: deleted, unless they belong to another salon, are platform
--    staff, or appear in an impersonation record (kept for the audit). Each person on their own, so one that something
--    still references is skipped, not the whole list. Returns the ids deleted. The worker's alone.
CREATE OR REPLACE FUNCTION app_delete_orphan_users(ids uuid[]) RETURNS SETOF uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid;
BEGIN
  FOREACH u IN ARRAY coalesce(ids, ARRAY[]::uuid[]) LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u);
    CONTINUE WHEN EXISTS (SELECT 1 FROM users x WHERE x.id = u AND x.is_platform_admin);
    CONTINUE WHEN EXISTS (SELECT 1 FROM impersonation_sessions s WHERE s.admin_user_id = u OR s.target_user_id = u);
    BEGIN
      DELETE FROM users WHERE id = u;
      IF FOUND THEN RETURN NEXT u; END IF;
    EXCEPTION WHEN foreign_key_violation THEN
      NULL; -- still referenced somewhere: kept
    END;
  END LOOP;
END
$$;
ALTER FUNCTION app_delete_orphan_users(uuid[]) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_delete_orphan_users(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_delete_orphan_users(uuid[]) TO app_worker, app_admin;

-- 4. Invoices of purged salons past their retention (issued before cutoff = now - 6 years): deleted by the daily sweep.
CREATE OR REPLACE FUNCTION app_expire_orphan_invoices(cutoff timestamptz) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH d AS (DELETE FROM platform_invoices WHERE tenant_id IS NULL AND issued_at < cutoff RETURNING 1) SELECT count(*)::int FROM d
$$;
ALTER FUNCTION app_expire_orphan_invoices(timestamptz) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_expire_orphan_invoices(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_expire_orphan_invoices(timestamptz) TO app_worker, app_admin;
