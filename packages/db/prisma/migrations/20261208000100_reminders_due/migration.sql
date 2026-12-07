-- Phase 10: the reminders scanner (PLAN.md §9 reminders.scan, review log #43). Every 5 minutes the API asks which
-- confirmed appointments with a client start inside a window, across salons that have messages switched on and can
-- use the app; ids only. The notification log's dedupe key makes each reminder go out once.
CREATE OR REPLACE FUNCTION app_reminders_due(p_from timestamptz, p_to timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.tenant_id, a.id FROM appointments a JOIN tenants t ON t.id = a.tenant_id
   WHERE a.status = 'confirmed' AND a.deleted_at IS NULL AND a.client_id IS NOT NULL
     AND a.starts_at >= p_from AND a.starts_at < p_to
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due') AND 'notifications' = ANY (t.enabled_modules)
   ORDER BY a.starts_at LIMIT LEAST(GREATEST(p_limit, 0), 5000)
$$;
ALTER FUNCTION app_reminders_due(timestamptz, timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_reminders_due(timestamptz, timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_reminders_due(timestamptz, timestamptz, int) TO app_user, app_admin;

SELECT app_secure_all();
