-- Phase 10: the workflow engine (PLAN.md §2I "Workflow builder", §5.9 workflows/workflow_runs, §9 workflow.tick and
-- birthday/reactivation daily; review log #45). A run has a key so the same thing never starts twice for a workflow:
-- one per finished visit, one per client per birthday year, one per lapse.
ALTER TABLE "workflow_runs" ADD COLUMN "run_key" TEXT NOT NULL;
CREATE UNIQUE INDEX "workflow_runs_tenant_id_workflow_id_run_key_key" ON "workflow_runs"("tenant_id", "workflow_id", "run_key");

ALTER TABLE "workflows" ADD CONSTRAINT "workflows_trigger_type_check"
  CHECK (trigger_type IN ('appointment.completed', 'client.birthday', 'client.no_visit'));
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_name_check" CHECK (length(btrim(name)) BETWEEN 1 AND 120);
-- One of each preset per salon (the ones created for it; a deleted one may come back).
CREATE UNIQUE INDEX "workflows_one_preset" ON "workflows"("tenant_id", "preset_key") WHERE preset_key IS NOT NULL AND deleted_at IS NULL;

-- Runs whose next step is due, across salons that have messages on and can use the app: ids only.
CREATE OR REPLACE FUNCTION app_workflow_runs_due(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.tenant_id, r.id FROM workflow_runs r
    JOIN workflows w ON w.id = r.workflow_id
    JOIN tenants t ON t.id = r.tenant_id
   WHERE r.status = 'queued' AND r.next_run_at <= p_now
     AND w.deleted_at IS NULL AND w.is_active
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due') AND 'notifications' = ANY (t.enabled_modules)
   ORDER BY r.next_run_at LIMIT LEAST(GREATEST(p_limit, 0), 1000)
$$;
ALTER FUNCTION app_workflow_runs_due(timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_workflow_runs_due(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_workflow_runs_due(timestamptz, int) TO app_user, app_admin;

-- The switched-on workflows that start from the calendar (birthdays, a client not seen for N days), with the salon's
-- time zone: the daily scan starts them from 09:00 local.
CREATE OR REPLACE FUNCTION app_daily_workflows() RETURNS TABLE (tenant_id uuid, id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT w.tenant_id, w.id, t.timezone FROM workflows w JOIN tenants t ON t.id = w.tenant_id
   WHERE w.deleted_at IS NULL AND w.is_active AND w.trigger_type IN ('client.birthday', 'client.no_visit')
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due') AND 'notifications' = ANY (t.enabled_modules)
   ORDER BY w.tenant_id, w.id LIMIT 10000
$$;
ALTER FUNCTION app_daily_workflows() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_daily_workflows() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_daily_workflows() TO app_user, app_admin;

SELECT app_secure_all();
