-- Phase 15 (Dev B) review fixes to the calls / WhatsApp report views (migration 20261210000500 stays as it was).

-- 1. WhatsApp messages: one row per WhatsApp notification. The join to wa_message_costs is gone (a message Meta priced
--    twice, e.g. a resend, gave two rows); costs are read from wa_message_costs / wa_cost_days on their own.
--    sent:     handed to Meta: sent, delivered or read, or failed after Meta took it (it has Meta's message id);
--    not_sent: failed before Meta took it (no provider id: a local failure, e.g. no template or no number);
--    failed:   failed after Meta took it (Meta's failed status, even after delivered);
--    at:       when it went out (sent_at), or when it was made while it has not (created_at): the day it is counted on.
DROP VIEW report_wa_messages;
CREATE VIEW report_wa_messages WITH (security_invoker = true) AS
SELECT
  n.tenant_id,
  n.id AS notification_id,
  n.event,
  n.status,
  n.created_at,
  n.sent_at,
  coalesce(n.sent_at, n.created_at) AS at,
  (n.status = 'queued') AS queued,
  (n.status IN ('sent', 'delivered', 'read') OR (n.status = 'failed' AND coalesce(n.provider_id, '') <> '')) AS sent,
  (n.status = 'failed' AND coalesce(n.provider_id, '') = '') AS not_sent,
  (n.status IN ('delivered', 'read')) AS delivered,
  (n.status = 'read') AS read,
  (n.status = 'failed' AND coalesce(n.provider_id, '') <> '') AS failed,
  coalesce(m.bot, false) AS bot
FROM notification_log n
LEFT JOIN messages m
  ON n.event = 'inbox_reply' AND m.tenant_id = n.tenant_id
 AND m.id = CASE WHEN n.dedupe_key ~ '^inbox:[0-9a-f-]{36}$' THEN substr(n.dedupe_key, 7)::uuid END
WHERE n.channel = 'whatsapp';

-- 2. A visit's revenue, built on the one revenue definition (Dev A's rpt_revenue, migration 20261210000200): the
--    before-tax part (ex_tax) of the service and product lines of the visit's counted sales, less money given back on
--    those lines (each refund's before-tax share as rpt_revenue splits it). Tips, wallet top-ups, gift cards, packages
--    and memberships sold are not visit revenue; void sales never count. Only a completed visit has revenue.
--    created_by: who added the booking (null when the booking page, the WhatsApp Flow or an AI booked it:
--    PublicService passes no user).
CREATE OR REPLACE VIEW report_appointment_revenue WITH (security_invoker = true) AS
SELECT
  a.tenant_id,
  a.id AS appointment_id,
  a.status,
  a.source,
  a.created_at,
  CASE WHEN a.status = 'completed' THEN coalesce(v.minor, 0) ELSE 0 END::bigint AS revenue_minor,
  a.created_by
FROM appointments a
LEFT JOIN LATERAL (
  SELECT round(sum(r.ex_tax) * 100)::bigint AS minor
  FROM rpt_revenue r
  JOIN sales s ON s.tenant_id = r.tenant_id AND s.id = r.sale_id
  WHERE s.tenant_id = a.tenant_id AND s.appointment_id = a.id
    AND r.kind IN ('line', 'line_refund') AND r.item_type IN ('service', 'product')
) v ON true
WHERE a.deleted_at IS NULL;

-- 3. Calls: an inbound call is missed when it is over (settled) and was not answered, so one a machine took (answered
--    but not by a person or the AI) is missed too: answered + missed + still ringing = inbound. Columns unchanged.
CREATE OR REPLACE VIEW report_call_facts WITH (security_invoker = true) AS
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
  (c.direction = 'inbound' AND c.status NOT IN ('queued', 'ringing') AND NOT (c.answered_at IS NOT NULL AND coalesce(c.answered_by, '') <> 'machine')) AS missed,
  (c.direction = 'outbound' AND (c.status = 'voicemail' OR coalesce(c.answered_by, '') = 'machine')) AS voicemail,
  cs.sentiment,
  cs.outcome
FROM calls c
LEFT JOIN call_summaries cs ON cs.tenant_id = c.tenant_id AND cs.call_id = c.id AND cs.deleted_at IS NULL
WHERE c.deleted_at IS NULL AND c.provider <> 'browser';

-- 4. Indexes for reading a range of days (none of these existed: appointments, clients and messages had only
--    tenant_id, (tenant_id, branch_id, starts_at), (tenant_id, client_id, starts_at), (conversation_id, created_at)…).
CREATE INDEX tool_executions_book_created_idx ON tool_executions (tenant_id, created_at) WHERE tool = 'book_appointment';
CREATE INDEX appointments_tenant_created_at_idx ON appointments (tenant_id, created_at);
CREATE INDEX clients_tenant_created_at_idx ON clients (tenant_id, created_at);
CREATE INDEX messages_tenant_created_at_idx ON messages (tenant_id, created_at);

SELECT app_secure_all();
