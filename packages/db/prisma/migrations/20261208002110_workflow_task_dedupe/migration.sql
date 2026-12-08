-- Phase 13 review item 17: a workflow run that is run again (after a crash, or a step that failed and was retried)
-- repeats its task step; the step's key (wf:<run>:<step>:task, as the call step's wf:<run>:<step>:call) makes it one
-- task. Tasks made by hand have no key.
ALTER TABLE "tasks" ADD COLUMN "dedupe_key" TEXT;
CREATE UNIQUE INDEX "tasks_tenant_id_dedupe_key_key" ON "tasks"("tenant_id", "dedupe_key");
