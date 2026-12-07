-- Phase 10: campaigns (PLAN.md §2I "Marketing campaigns: pick a segment → template → schedule → delivery/open stats",
-- §9 campaign.send; review log #47). A campaign goes to a segment or, said in so many words, to every client: a segment
-- deleted outright leaves segment_id null, and that must never read as "everyone".
ALTER TABLE "campaigns" ADD COLUMN "to_everyone" BOOLEAN NOT NULL DEFAULT false;
-- Its own words (a message template is one per event, channel and language; template_id names the one it started from).
ALTER TABLE "campaigns" ADD COLUMN "subject" TEXT;
ALTER TABLE "campaigns" ADD COLUMN "body" TEXT NOT NULL DEFAULT '';
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_subject_check" CHECK (subject IS NULL OR length(subject) <= 150);
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_body_check" CHECK (length(body) <= 5000);
CREATE INDEX "campaigns_status_scheduled_at_idx" ON "campaigns"("status", "scheduled_at");

ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_status_check" CHECK (status IN ('draft', 'scheduled', 'sending', 'sent'));
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_name_check" CHECK (length(btrim(name)) BETWEEN 1 AND 120);
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_scheduled_check" CHECK (status <> 'scheduled' OR scheduled_at IS NOT NULL);

-- Campaigns to send now, across salons that have messages on and can use the app: the scheduled ones that are due, and
-- one left half-sent (no batch for 10 minutes: the server stopped). Sending is safe to pick up again. Ids only.
CREATE OR REPLACE FUNCTION app_campaigns_due(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.tenant_id, c.id FROM campaigns c JOIN tenants t ON t.id = c.tenant_id
   WHERE c.deleted_at IS NULL
     AND ((c.status = 'scheduled' AND c.scheduled_at <= p_now) OR (c.status = 'sending' AND c.updated_at < p_now - interval '10 minutes'))
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due') AND 'notifications' = ANY (t.enabled_modules)
   ORDER BY c.scheduled_at NULLS FIRST LIMIT LEAST(GREATEST(p_limit, 0), 100)
$$;
ALTER FUNCTION app_campaigns_due(timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_campaigns_due(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_campaigns_due(timestamptz, int) TO app_user, app_admin;

SELECT app_secure_all();
