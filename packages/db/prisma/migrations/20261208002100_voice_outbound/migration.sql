-- Phase 13 (PLAN.md §2O outbound, §9 voice.dial / voice.post_call / voice.staff_absence / wa.reminder.escalate). The
-- voice agent's own calls: where each queued call came from and a key so the same thing never queues two calls, why it
-- was skipped or failed, when a worker took it; a call skipped by the calling rules (DND, opt-out) is `skipped`. The
-- call summary gets the AI calling agent's fields (call-summary.service.ts StructuredSummary: intent, nextAction,
-- followUpRequired, confidenceScore) and a memory fact its key and confidence (memory-fact.service.ts). An agent can
-- turn an unanswered WhatsApp reminder into a reminder call after N hours.
ALTER TYPE "OutboundStatus" ADD VALUE IF NOT EXISTS 'skipped';

ALTER TABLE "outbound_calls"
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN "dedupe_key" TEXT,
  ADD COLUMN "status_reason" TEXT,
  ADD COLUMN "claimed_at" TIMESTAMPTZ(3);
CREATE UNIQUE INDEX "outbound_calls_tenant_id_dedupe_key_key" ON "outbound_calls"("tenant_id", "dedupe_key");

ALTER TABLE "call_summaries"
  ADD COLUMN "intent" TEXT,
  ADD COLUMN "next_action" TEXT,
  ADD COLUMN "follow_up_required" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "confidence" DOUBLE PRECISION;

ALTER TABLE "memory_facts"
  ADD COLUMN "fact_key" TEXT,
  ADD COLUMN "confidence" DOUBLE PRECISION;

ALTER TABLE "agents" ADD COLUMN "reminder_call_after_hours" INTEGER;

-- voice.dial: the salons with queued calls that are due (one row per salon, so one salon's long queue never hides
-- another's), oldest due first, among salons that can use the app; ids and counts only (as app_reminders_due).
CREATE OR REPLACE FUNCTION app_outbound_due(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, due bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.tenant_id, count(*) AS due FROM outbound_calls o JOIN tenants t ON t.id = o.tenant_id
   WHERE o.status = 'pending' AND o.deleted_at IS NULL AND o.scheduled_at <= p_now
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due')
   GROUP BY o.tenant_id
   ORDER BY min(o.scheduled_at), o.tenant_id LIMIT LEAST(GREATEST(p_limit, 0), 5000)
$$;
ALTER FUNCTION app_outbound_due(timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_outbound_due(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_outbound_due(timestamptz, int) TO app_user, app_admin;

-- wa.reminder.escalate: a WhatsApp reminder (the day before) that went out at least N hours ago (N: the salon's live
-- agent's reminder_call_after_hours), for a booking still ahead and not cancelled, with no button tap from the client
-- since and no reminder call queued for it yet.
CREATE OR REPLACE FUNCTION app_reminders_unanswered(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, appointment_id uuid, client_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT ON (n.tenant_id, a.id) n.tenant_id, a.id, a.client_id
    FROM notification_log n
    JOIN appointments a ON a.id = n.appointment_id AND a.tenant_id = n.tenant_id
    JOIN tenants t ON t.id = n.tenant_id
    JOIN LATERAL (SELECT min(g.reminder_call_after_hours) AS hours FROM agents g
                   WHERE g.tenant_id = n.tenant_id AND g.deleted_at IS NULL AND g.status = 'live' AND g.reminder_call_after_hours IS NOT NULL) s ON s.hours IS NOT NULL
   WHERE n.event = 'reminder_24h' AND n.channel = 'whatsapp' AND n.status IN ('sent', 'delivered', 'read')
     AND coalesce(n.sent_at, n.created_at) <= p_now - make_interval(hours => s.hours)
     AND a.status IN ('pending', 'confirmed') AND a.deleted_at IS NULL AND a.client_id IS NOT NULL AND a.starts_at > p_now
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due')
     AND NOT EXISTS (SELECT 1 FROM notification_log r WHERE r.tenant_id = n.tenant_id AND r.appointment_id = a.id AND r.event = 'whatsapp_reply' AND r.created_at >= n.created_at)
     AND NOT EXISTS (SELECT 1 FROM outbound_calls o WHERE o.tenant_id = n.tenant_id AND o.dedupe_key = 'reminder_escalate:' || a.id::text)
   ORDER BY n.tenant_id, a.id LIMIT LEAST(GREATEST(p_limit, 0), 5000)
$$;
ALTER FUNCTION app_reminders_unanswered(timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_reminders_unanswered(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_reminders_unanswered(timestamptz, int) TO app_user, app_admin;

-- voice.staff_absence: time off added over bookings made before it (a booking made after it was the desk's choice),
-- still ahead and not cancelled: one row per time off and client, unless that call is queued already.
CREATE OR REPLACE FUNCTION app_staff_absence_due(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, time_off_id uuid, client_id uuid, appointment_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT ON (o.tenant_id, o.id, a.client_id) o.tenant_id, o.id, a.client_id, a.id
    FROM staff_time_off o
    JOIN appointment_items i ON i.tenant_id = o.tenant_id AND i.staff_id = o.staff_id AND i.deleted_at IS NULL
                            AND i.starts_at < o.ends_at AND i.ends_at > o.starts_at
    JOIN appointments a ON a.id = i.appointment_id AND a.tenant_id = o.tenant_id
    JOIN tenants t ON t.id = o.tenant_id
   WHERE o.deleted_at IS NULL AND o.ends_at > p_now
     AND a.status IN ('pending', 'confirmed') AND a.deleted_at IS NULL AND a.client_id IS NOT NULL AND a.starts_at > p_now
     AND a.created_at < o.created_at
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due')
     AND NOT EXISTS (SELECT 1 FROM outbound_calls c WHERE c.tenant_id = o.tenant_id AND c.dedupe_key = 'staff_absence:' || o.id::text || ':' || a.client_id::text)
   ORDER BY o.tenant_id, o.id, a.client_id, a.starts_at LIMIT LEAST(GREATEST(p_limit, 0), 5000)
$$;
ALTER FUNCTION app_staff_absence_due(timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_staff_absence_due(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_staff_absence_due(timestamptz, int) TO app_user, app_admin;

-- voice.dial's sweep (review item 2): the salons with a call claimed (dialing) before p_dialing_before, or answered
-- (in_progress) and unchanged since p_in_progress_before, i.e. with no word from Twilio since; ids only.
CREATE OR REPLACE FUNCTION app_outbound_stuck(p_dialing_before timestamptz, p_in_progress_before timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.tenant_id FROM outbound_calls o JOIN tenants t ON t.id = o.tenant_id
   WHERE o.deleted_at IS NULL AND t.deleted_at IS NULL
     AND ((o.status = 'dialing' AND o.claimed_at < p_dialing_before) OR (o.status = 'in_progress' AND o.updated_at < p_in_progress_before))
   GROUP BY o.tenant_id
   ORDER BY min(o.claimed_at), o.tenant_id LIMIT LEAST(GREATEST(p_limit, 0), 5000)
$$;
ALTER FUNCTION app_outbound_stuck(timestamptz, timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_outbound_stuck(timestamptz, timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_outbound_stuck(timestamptz, timestamptz, int) TO app_user, app_admin;

-- voice.waitlist_call (review gap): a waitlist offer that was sent and is still unanswered 30 minutes into its hold,
-- the hold not yet over, in a salon with a live AI agent: one call per entry and offered time (the offer goes to one
-- client at a time, review log #68). The key is the one scans.ts queues (waitlist_call:<entry>:<offered time, ISO>).
CREATE OR REPLACE FUNCTION app_waitlist_unanswered(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, waitlist_id uuid, client_id uuid, offer_starts_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT w.tenant_id, w.id, w.client_id, w.offer_starts_at
    FROM waitlist w JOIN tenants t ON t.id = w.tenant_id
   WHERE w.status = 'offered' AND w.deleted_at IS NULL AND w.offer_starts_at IS NOT NULL
     AND w.offered_at IS NOT NULL AND w.offered_at <= p_now - interval '30 minutes'
     AND w.offer_expires_at > p_now
     AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due')
     AND EXISTS (SELECT 1 FROM agents g WHERE g.tenant_id = w.tenant_id AND g.deleted_at IS NULL AND g.status = 'live')
     AND NOT EXISTS (SELECT 1 FROM outbound_calls o WHERE o.tenant_id = w.tenant_id
                      AND o.dedupe_key = 'waitlist_call:' || w.id::text || ':' || to_char(w.offer_starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
   ORDER BY w.tenant_id, w.offered_at LIMIT LEAST(GREATEST(p_limit, 0), 5000)
$$;
ALTER FUNCTION app_waitlist_unanswered(timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_waitlist_unanswered(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_waitlist_unanswered(timestamptz, int) TO app_user, app_admin;

SELECT app_secure_all();
