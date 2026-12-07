-- Walk-in queue (PLAN.md §C "Walk-in queue", §7 CRUD /walk-ins): a phone and a note for the person waiting, the
-- appointment started when they're served, and when service started and ended.
ALTER TABLE "walk_in_queue" ADD COLUMN "phone" TEXT;
ALTER TABLE "walk_in_queue" ADD COLUMN "notes" TEXT;
ALTER TABLE "walk_in_queue" ADD COLUMN "appointment_id" UUID;
ALTER TABLE "walk_in_queue" ADD COLUMN "served_at" TIMESTAMPTZ(3);
ALTER TABLE "walk_in_queue" ADD COLUMN "finished_at" TIMESTAMPTZ(3);
ALTER TABLE "walk_in_queue" ADD CONSTRAINT "walk_in_queue_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "appointments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The day's queue at a branch, in order.
CREATE INDEX "walk_in_queue_tenant_branch_joined_idx" ON "walk_in_queue"("tenant_id", "branch_id", "joined_at");

SELECT app_secure_all();
