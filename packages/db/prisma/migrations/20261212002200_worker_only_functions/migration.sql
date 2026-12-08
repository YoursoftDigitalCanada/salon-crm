-- Phase 17 QA (Dev A; SECURITY.md "Cross-salon functions"): more SECURITY DEFINER functions that read every salon and
-- that only the worker calls (apps/worker; a search of apps/api/src, apps/voice/src and packages finds no other caller)
-- move from app_user (the API's and the voice service's login) to app_worker (the worker's login, a member of app_user)
-- and app_admin, as app_rpt_tenants() did in 20261212000700_security_pass.
--   app_leads_phone_backfill: every salon's lead phones (personal data); apps/worker/src/leads/backfill.ts
--   app_outbound_due, app_outbound_stuck: apps/worker/src/voice/dial.ts
--   app_reminders_unanswered, app_staff_absence_due, app_waitlist_unanswered: apps/worker/src/voice/scans.ts
--   app_tasks_due: apps/worker/src/leads/task-due.ts
-- Kept for app_user: app_rpt_rebuild_client_stats (refuses any salon but the session's own; tests call it as app_user).
REVOKE EXECUTE ON FUNCTION app_leads_phone_backfill(uuid, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_leads_phone_backfill(uuid, int) TO app_worker, app_admin;
REVOKE EXECUTE ON FUNCTION app_outbound_due(timestamptz, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_outbound_due(timestamptz, int) TO app_worker, app_admin;
REVOKE EXECUTE ON FUNCTION app_outbound_stuck(timestamptz, timestamptz, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_outbound_stuck(timestamptz, timestamptz, int) TO app_worker, app_admin;
REVOKE EXECUTE ON FUNCTION app_reminders_unanswered(timestamptz, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_reminders_unanswered(timestamptz, int) TO app_worker, app_admin;
REVOKE EXECUTE ON FUNCTION app_staff_absence_due(timestamptz, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_staff_absence_due(timestamptz, int) TO app_worker, app_admin;
REVOKE EXECUTE ON FUNCTION app_waitlist_unanswered(timestamptz, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_waitlist_unanswered(timestamptz, int) TO app_worker, app_admin;
REVOKE EXECUTE ON FUNCTION app_tasks_due(timestamptz, interval, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_tasks_due(timestamptz, interval, int) TO app_worker, app_admin;
