-- Phase 11 (PLAN.md review log #66): the rebooking reminder. A workflow can start when a service's rebooking interval
-- has passed since the client had it, so the daily scan now also picks up `client.rebook_due` workflows.
ALTER TABLE "workflows" DROP CONSTRAINT "workflows_trigger_type_check";
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_trigger_type_check"
  CHECK (trigger_type IN ('appointment.completed', 'client.birthday', 'client.no_visit', 'client.rebook_due'));

CREATE OR REPLACE FUNCTION app_daily_workflows() RETURNS TABLE (tenant_id uuid, id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT w.tenant_id, w.id, t.timezone FROM workflows w JOIN tenants t ON t.id = w.tenant_id
   WHERE w.deleted_at IS NULL AND w.is_active AND w.trigger_type IN ('client.birthday', 'client.no_visit', 'client.rebook_due')
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due') AND 'notifications' = ANY (t.enabled_modules)
   ORDER BY w.tenant_id, w.id LIMIT 10000
$$;
ALTER FUNCTION app_daily_workflows() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_daily_workflows() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_daily_workflows() TO app_user, app_admin;
