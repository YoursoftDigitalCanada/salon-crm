-- Phase 14 (PLAN.md §2K tasks): when a task's due time passes and it isn't done, its assignee is told once
-- (task_due). A notice row per (task, due time, assignee) is the dedupe: moving the due time, or giving the task to
-- someone else, makes a new one possible (the new assignee is told). Reopening a task with the same due time and the
-- same assignee stays silent: that person was already told about that due time (intended).
CREATE TABLE "task_due_notices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "due_at" TIMESTAMPTZ(3) NOT NULL,
    "assignee_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "task_due_notices_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "task_due_notices_tenant_id_id_key" ON "task_due_notices"("tenant_id", "id");
CREATE UNIQUE INDEX "task_due_notices_tenant_id_task_id_due_at_assignee_user_id_key" ON "task_due_notices"("tenant_id", "task_id", "due_at", "assignee_user_id");
CREATE INDEX "task_due_notices_tenant_id_idx" ON "task_due_notices"("tenant_id");
ALTER TABLE "task_due_notices" ADD CONSTRAINT "task_due_notices_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- The scan's own index: open tasks with an assignee and a due time.
CREATE INDEX "tasks_due_open_idx" ON "tasks"("due_at") WHERE deleted_at IS NULL AND status <> 'done' AND assignee_user_id IS NOT NULL AND due_at IS NOT NULL;

SELECT app_secure_all();

-- The worker's task-due scan (PLAN.md §9 style, as app_outbound_due): tasks whose due time passed in the last
-- p_window, not done, with an assignee, and no notice yet for that due time and assignee, in salons that can use the app. Ids only.
-- The window keeps a newly deployed scan (or one that was down) from telling everyone about months-old tasks.
CREATE OR REPLACE FUNCTION app_tasks_due(p_now timestamptz, p_window interval, p_limit int) RETURNS TABLE (tenant_id uuid, task_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT k.tenant_id, k.id FROM tasks k JOIN tenants t ON t.id = k.tenant_id
   WHERE k.deleted_at IS NULL AND k.status <> 'done' AND k.assignee_user_id IS NOT NULL AND k.due_at IS NOT NULL
     AND k.due_at <= p_now AND k.due_at > p_now - p_window
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due')
     AND NOT EXISTS (SELECT 1 FROM task_due_notices n WHERE n.tenant_id = k.tenant_id AND n.task_id = k.id AND n.due_at = k.due_at AND n.assignee_user_id = k.assignee_user_id)
   ORDER BY k.due_at, k.id LIMIT LEAST(GREATEST(p_limit, 0), 5000)
$$;
ALTER FUNCTION app_tasks_due(timestamptz, interval, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tasks_due(timestamptz, interval, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tasks_due(timestamptz, interval, int) TO app_user, app_admin;
