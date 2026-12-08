-- Phase 15 (Dev B): reporting views for call analytics and WhatsApp analytics (PLAN.md §12 phase 15: "call analytics
-- (volume, answer rate, AI-booked revenue, outcomes, sentiment) and WhatsApp analytics (delivery/read, bot bookings,
-- cost) via SQL views"). The definitions live here once, read by GET /reports/calls and /reports/whatsapp.
--
-- Every view is `security_invoker`: it is read with the caller's rights, so the tables' row-level security (the
-- salon's rows only, PLAN.md §4) applies as it does to the tables themselves. A plain view would run as its owner (the
-- migration's superuser) and see every salon. No view has an `updated_at` column: app_secure_all() attaches the
-- touch trigger to every relation with one, and a view can't take it.
-- Plain views, not materialised: they read the live rows (fresh on every request) and a salon's month is small; the
-- queries filter tenant_id and a date range on indexed columns (calls, notification_log: tenant_id + created_at).

-- What each (not deleted) appointment brought in, for the AI and WhatsApp booking figures: once the visit is completed,
-- the totals of its sales that count as sales, less what was given back on them, in minor units (hundredths, the
-- database's two decimals). A sale counts as the other reports count it (Dev A's rpt_sales, migration
-- 20261210000100_reports): paid in full (closed_at set, status paid; one refunded later stays, its refunds are taken
-- off). Open, part-paid and void sales don't count.
CREATE VIEW report_appointment_revenue WITH (security_invoker = true) AS
SELECT
  a.tenant_id,
  a.id AS appointment_id,
  a.status,
  a.source,
  a.created_at,
  CASE WHEN a.status = 'completed' THEN coalesce(paid.minor, 0) - coalesce(back.minor, 0) ELSE 0 END::bigint AS revenue_minor
FROM appointments a
LEFT JOIN LATERAL (
  SELECT round(sum(s.total) * 100)::bigint AS minor
  FROM sales s
  WHERE s.tenant_id = a.tenant_id AND s.appointment_id = a.id AND s.deleted_at IS NULL AND s.closed_at IS NOT NULL AND s.status IN ('paid', 'refunded')
) paid ON true
LEFT JOIN LATERAL (
  SELECT round(sum(r.amount) * 100)::bigint AS minor
  FROM refunds r
  JOIN payments p ON p.tenant_id = r.tenant_id AND p.id = r.payment_id
  JOIN sales s ON s.tenant_id = p.tenant_id AND s.id = p.sale_id
  WHERE s.tenant_id = a.tenant_id AND s.appointment_id = a.id AND s.deleted_at IS NULL AND s.closed_at IS NOT NULL
    AND s.status IN ('paid', 'refunded') AND r.deleted_at IS NULL
) back ON true
WHERE a.deleted_at IS NULL;

-- One row per booking an AI tool made: a `book_appointment` tool execution that succeeded (status completed and the
-- tool's own result success = true, as VoiceToolsService / WaAiService save it), on a call (call_id) or a WhatsApp
-- conversation (conversation_id), joined to the appointment its result names (output.data.ref = appointments.ref_code,
-- unique per salon). A deleted appointment isn't a booking. revenue_minor: report_appointment_revenue's.
CREATE VIEW report_ai_bookings WITH (security_invoker = true) AS
SELECT
  te.tenant_id,
  te.id AS tool_execution_id,
  te.call_id,
  te.conversation_id,
  te.created_at AS booked_at,
  ar.appointment_id,
  ar.status AS appointment_status,
  ar.source AS appointment_source,
  ar.revenue_minor
FROM tool_executions te
JOIN appointments a ON a.tenant_id = te.tenant_id AND a.ref_code = te.output -> 'data' ->> 'ref'
JOIN report_appointment_revenue ar ON ar.tenant_id = a.tenant_id AND ar.appointment_id = a.id
WHERE te.tool = 'book_appointment'
  AND te.status = 'completed'
  AND jsonb_typeof(te.output) = 'object'
  AND te.output ->> 'success' = 'true';

-- One row per real phone call (the dashboard's browser test calls, provider `browser`, and deleted calls are left
-- out), with what the analytics count. As the voice service saves calls (apps/voice incoming-calls.ts):
--   answered_by 'ai'      the AI receptionist took it (inbound) or a person picked up the AI's call (outbound);
--   answered_by 'salon'   an inbound call put through to the salon's phone and answered there (status completed);
--   answered_by 'machine' an outbound call that reached voicemail (status voicemail).
-- answered: answered_at set and not by a machine. settled: the call is over or in progress (not queued or ringing),
-- so it can be counted as answered or not. missed (inbound only): settled and never answered (busy, no answer,
-- failed or cancelled while ringing). voicemail (outbound only): a machine answered. Sentiment and outcome are the
-- post-call summary's (call_summaries, one per call; none when nothing was said or the summary hasn't run).
CREATE VIEW report_call_facts WITH (security_invoker = true) AS
SELECT
  c.tenant_id,
  c.id AS call_id,
  c.direction,
  c.status,
  c.created_at,
  c.answered_at,
  c.answered_by,
  c.duration_s,
  c.client_id,
  c.agent_id,
  (c.answered_at IS NOT NULL AND coalesce(c.answered_by, '') <> 'machine') AS answered,
  (c.status NOT IN ('queued', 'ringing')) AS settled,
  (c.direction = 'inbound' AND c.status NOT IN ('queued', 'ringing') AND c.answered_at IS NULL) AS missed,
  (c.direction = 'outbound' AND (c.status = 'voicemail' OR coalesce(c.answered_by, '') = 'machine')) AS voicemail,
  cs.sentiment,
  cs.outcome
FROM calls c
LEFT JOIN call_summaries cs ON cs.tenant_id = c.tenant_id AND cs.call_id = c.id AND cs.deleted_at IS NULL
WHERE c.deleted_at IS NULL AND c.provider <> 'browser';

-- One row per WhatsApp message the salon sent: every outgoing WhatsApp message (reminders, campaigns, receipts,
-- Inbox and bot replies alike) is a notification_log row on the whatsapp channel (Inbox replies too: InboxService.send
-- logs them as `inbox_reply`). Its status only moves forward (WaInboundService.status: queued → sent → delivered →
-- read; failed at any point), so: handed = given to Meta or failed (not still queued); delivered = delivered or read;
-- read = read (a recipient who turned read receipts off never shows as read). `bot`: a reply the WhatsApp bot wrote
-- (the Inbox message behind an inbox_reply, whose dedupe key is inbox:<message id> (NotifyService replyDedupeKey); messages.bot). Meta's pricing for the message, when its status webhook
-- carried it (wa_message_costs, one per message): our category and whether it was charged.
CREATE VIEW report_wa_messages WITH (security_invoker = true) AS
SELECT
  n.tenant_id,
  n.id AS notification_id,
  n.event,
  n.status,
  n.created_at,
  (n.status <> 'queued') AS handed,
  (n.status IN ('delivered', 'read')) AS delivered,
  (n.status = 'read') AS read,
  (n.status = 'failed') AS failed,
  coalesce(m.bot, false) AS bot,
  wc.category AS cost_category,
  wc.billable AS charged
FROM notification_log n
LEFT JOIN wa_message_costs wc ON wc.tenant_id = n.tenant_id AND wc.notification_id = n.id
LEFT JOIN messages m
  ON n.event = 'inbox_reply' AND m.tenant_id = n.tenant_id
 AND m.id = CASE WHEN n.dedupe_key ~ '^inbox:[0-9a-f-]{36}$' THEN substr(n.dedupe_key, 7)::uuid END
WHERE n.channel = 'whatsapp';

SELECT app_secure_all();
