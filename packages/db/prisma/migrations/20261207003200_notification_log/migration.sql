-- Phase 10: the notification log keeps what was sent, so a failed message can be sent again as it was (PLAN.md review log #41).
ALTER TABLE "notification_log" ADD COLUMN "subject" TEXT;
ALTER TABLE "notification_log" ADD COLUMN "body" TEXT NOT NULL DEFAULT '';
ALTER TABLE "notification_log" ADD COLUMN "link" TEXT;
ALTER TABLE "notification_log" ADD COLUMN "sent_at" TIMESTAMPTZ(3);
ALTER TABLE "notification_log" ADD COLUMN "next_attempt_at" TIMESTAMPTZ(3);
CREATE INDEX "notification_log_tenant_id_created_at_idx" ON "notification_log" ("tenant_id", "created_at" DESC);
ALTER TABLE "notification_log" ADD CONSTRAINT "notification_log_attempts_check" CHECK ("attempts" >= 0);
ALTER TABLE "notification_log" ADD CONSTRAINT "notification_log_sent_check" CHECK ("status" NOT IN ('sent', 'delivered', 'read') OR "sent_at" IS NOT NULL);

-- After a restart, messages still waiting are queued again: they are found across salons, ids only.
CREATE OR REPLACE FUNCTION app_notifications_waiting(p_limit int) RETURNS TABLE (tenant_id uuid, id uuid, next_attempt_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT n.tenant_id, n.id, n.next_attempt_at FROM notification_log n
   WHERE n.status = 'queued' ORDER BY n.created_at LIMIT LEAST(GREATEST(p_limit, 0), 1000)
$$;
ALTER FUNCTION app_notifications_waiting(int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_notifications_waiting(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notifications_waiting(int) TO app_user, app_admin;

SELECT app_secure_all();
