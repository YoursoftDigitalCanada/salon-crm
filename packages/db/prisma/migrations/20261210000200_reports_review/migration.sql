-- Phase 15 reports, review fixes (Dev A). Migration 20261210000100_reports stays as it was; Dev B's views on
-- rpt_sale_lines / rpt_refunds (20261210000500, 20261210000600) are untouched.

-- 1. Revenue, one definition for every report and the dashboard: rpt_revenue, one signed row per revenue event.
--      line        a counted sale's line that isn't credit (services, products, packages, memberships), on the day the
--                  sale was paid in full (closed_at): amount = the line total (tax included), tax, ex_tax = total − tax;
--      tip         a counted sale's tip, on the same day: amount = tip_total, tax 0, ex_tax 0 (before-tax revenue
--                  leaves tips out);
--      line_refund money given back on such a line, on the day it was given back (refunds.created_at), negative;
--                  its before-tax part is a running-total split of the line's refunds (refund k of a line gets
--                  round(cum_k × ex/total, 2) − round(cum_{k−1} × ex/total, 2)), so a line refunded in pieces ends at
--                  exactly −(total − tax) before tax;
--      tip_refund  money given back on the tip (a refund with no line), negative.
--    Wallet top-ups and gift cards sold (and money given back on them) are not revenue: the visit they pay for later
--    is. Void sales never count (rpt_sales has paid / refunded only). Revenue of a range = sum(amount) of the rows whose
--    `at` falls in it; before tax = sum(ex_tax). Money taken (the Z-report's cash movement) is read from payments.
CREATE VIEW rpt_revenue WITH (security_invoker = true) AS
SELECT l.tenant_id, l.closed_at AS at, 'line'::text AS kind, l.sale_id, l.sale_item_id, NULL::uuid AS refund_id,
       l.branch_id, l.client_id, l.staff_id, l.item_type::text AS item_type, l.ref_id, l.name,
       l.qty, l.total AS amount, l.tax, (l.total - l.tax) AS ex_tax
  FROM rpt_sale_lines l
 WHERE l.item_type::text NOT IN ('wallet', 'gift_card')
UNION ALL
SELECT s.tenant_id, s.closed_at, 'tip', s.sale_id, NULL, NULL, s.branch_id, s.client_id, NULL, 'tip', NULL, NULL,
       0, s.tip_total, 0, 0
  FROM rpt_sales s
 WHERE s.tip_total <> 0
UNION ALL
SELECT f.tenant_id, f.created_at, CASE WHEN f.sale_item_id IS NULL THEN 'tip_refund' ELSE 'line_refund' END, f.sale_id,
       f.sale_item_id, f.refund_id, f.branch_id, f.client_id, f.staff_id, coalesce(f.item_type::text, 'tip'), f.ref_id, f.name,
       -coalesce(f.qty, 0), -f.amount, -(f.amount - e.ex_tax), -e.ex_tax
  FROM rpt_refunds f
  -- The line's refunds up to and including this one (an index probe on refunds (tenant_id, sale_item_id, created_at),
  -- not a window over every refund, so a range's date filter still reaches rpt_refunds).
  CROSS JOIN LATERAL (
    SELECT CASE WHEN f.sale_item_id IS NULL THEN 0::numeric
                WHEN f.line_total = 0 THEN f.amount
                ELSE round(c.cum * (f.line_total - f.line_tax) / f.line_total, 2)
                   - round((c.cum - f.amount) * (f.line_total - f.line_tax) / f.line_total, 2) END AS ex_tax
      FROM (SELECT coalesce(sum(r2.amount), 0) AS cum
              FROM refunds r2
             WHERE f.sale_item_id IS NOT NULL AND r2.tenant_id = f.tenant_id AND r2.sale_item_id = f.sale_item_id
               AND r2.deleted_at IS NULL AND (r2.created_at, r2.id) <= (f.created_at, f.refund_id)) c
  ) e
 WHERE f.item_type IS NULL OR f.item_type::text NOT IN ('wallet', 'gift_card');

-- 2. rpt.client_visits again, now with a row for every client (visits 0 when none yet), so a freshly seeded salon
--    has rows after its first build; the visit and spend rules are app_recompute_client_stats' (unchanged).
DROP MATERIALIZED VIEW rpt.client_visits;
CREATE MATERIALIZED VIEW rpt.client_visits AS
SELECT c.tenant_id, c.id AS client_id,
       count(x.client_id) FILTER (WHERE x.visit)::int AS visits,
       coalesce(sum(x.total - x.credit), 0)::numeric(14, 2) AS spent,
       min(x.at) FILTER (WHERE x.visit) AS first_visit_at,
       max(x.at) FILTER (WHERE x.visit) AS last_visit_at
  FROM clients c
  LEFT JOIN (
    SELECT sa.tenant_id, sa.client_id, sa.total,
           coalesce((SELECT sum(i.total) FROM sale_items i
                      WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text IN ('wallet', 'gift_card') AND i.deleted_at IS NULL), 0) AS credit,
           NOT EXISTS (SELECT 1 FROM sale_items i
                        WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.deleted_at IS NULL)
             OR EXISTS (SELECT 1 FROM sale_items i
                         WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text NOT IN ('wallet', 'gift_card') AND i.deleted_at IS NULL) AS visit,
           coalesce(sa.closed_at, sa.created_at) AS at
      FROM sales sa
     WHERE sa.status = 'paid' AND sa.deleted_at IS NULL AND sa.client_id IS NOT NULL
  ) x ON x.tenant_id = c.tenant_id AND x.client_id = c.id
 GROUP BY c.tenant_id, c.id
WITH DATA;
CREATE UNIQUE INDEX client_visits_tenant_client_uq ON rpt.client_visits (tenant_id, client_id);
ALTER MATERIALIZED VIEW rpt.client_visits OWNER TO app_admin;
REVOKE ALL ON rpt.client_visits FROM PUBLIC;

-- 3. Each refresh's outcome: refreshed_at = the last successful build; last_attempt_at / ok / error = the last try.
ALTER TABLE rpt.refreshes ADD COLUMN last_attempt_at timestamptz;
ALTER TABLE rpt.refreshes ADD COLUMN ok boolean NOT NULL DEFAULT true;
ALTER TABLE rpt.refreshes ADD COLUMN error text;
UPDATE rpt.refreshes SET refreshed_at = now(), last_attempt_at = now(), ok = true, error = NULL WHERE name = 'client_visits';

-- The last build of a view, for the reports' "as of" and stale flags.
CREATE OR REPLACE FUNCTION app_rpt_refresh_state(p_name text)
RETURNS TABLE (refreshed_at timestamptz, last_attempt_at timestamptz, ok boolean, error text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.refreshed_at, r.last_attempt_at, r.ok, r.error FROM rpt.refreshes r WHERE r.name = p_name
$$;
ALTER FUNCTION app_rpt_refresh_state(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_refresh_state(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_refresh_state(text) TO app_user, app_admin;

-- 4. app_rpt_refresh: one refresh at a time (a transaction-level advisory lock; a second caller returns at once with
--    status "skipped"), and every outcome written down (a failure keeps the last good build and records the error).
--    The worker has no admin database URL (DATABASE_URL is app_user), so app_user keeps EXECUTE; the lock is the guard.
DROP FUNCTION app_rpt_refresh();
CREATE FUNCTION app_rpt_refresh() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t0 timestamptz := clock_timestamp();
  msg text;
BEGIN
  IF NOT pg_try_advisory_xact_lock(7015150001) THEN
    RETURN jsonb_build_object('status', 'skipped');
  END IF;
  BEGIN
    REFRESH MATERIALIZED VIEW CONCURRENTLY rpt.client_visits;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;
    INSERT INTO rpt.refreshes (name, refreshed_at, last_attempt_at, ok, error) VALUES ('client_visits', '-infinity', t0, false, msg)
      ON CONFLICT (name) DO UPDATE SET last_attempt_at = EXCLUDED.last_attempt_at, ok = false, error = EXCLUDED.error;
    RETURN jsonb_build_object('status', 'failed', 'error', msg, 'at', t0);
  END;
  INSERT INTO rpt.refreshes (name, refreshed_at, last_attempt_at, ok, error) VALUES ('client_visits', clock_timestamp(), t0, true, NULL)
    ON CONFLICT (name) DO UPDATE SET refreshed_at = EXCLUDED.refreshed_at, last_attempt_at = EXCLUDED.last_attempt_at, ok = true, error = NULL;
  RETURN jsonb_build_object('status', 'ok', 'at', clock_timestamp());
END $$;
ALTER FUNCTION app_rpt_refresh() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_refresh() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_refresh() TO app_user, app_admin;

-- 5. app_rpt_rebuild_client_stats: only the calling salon (withTenant's app.tenant_id), and race-free against a sale
--    being paid at the same moment: first lock the salon's client rows (FOR UPDATE: waits for a sale's recompute in
--    flight), then compute and write in the next statement, which (READ COMMITTED, plpgsql) reads a snapshot taken
--    after the locks, so it sees what those sales committed. A sale paid after the locks waits for this transaction
--    and recomputes its client afterwards.
CREATE OR REPLACE FUNCTION app_rpt_rebuild_client_stats(p_tenant uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int;
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM app_current_tenant() THEN
    RAISE EXCEPTION 'app_rpt_rebuild_client_stats: only the current salon can be rebuilt' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM clients WHERE tenant_id = p_tenant ORDER BY id FOR UPDATE;
  WITH x AS (
    SELECT sa.client_id, sa.total,
           coalesce((SELECT sum(i.total) FROM sale_items i
                      WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text IN ('wallet', 'gift_card') AND i.deleted_at IS NULL), 0) AS credit,
           NOT EXISTS (SELECT 1 FROM sale_items i
                        WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.deleted_at IS NULL)
             OR EXISTS (SELECT 1 FROM sale_items i
                         WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text NOT IN ('wallet', 'gift_card') AND i.deleted_at IS NULL) AS visit,
           coalesce(sa.closed_at, sa.created_at) AS at
      FROM sales sa
     WHERE sa.tenant_id = p_tenant AND sa.status = 'paid' AND sa.deleted_at IS NULL AND sa.client_id IS NOT NULL
  ), s AS (
    SELECT c.id,
           count(x.client_id) FILTER (WHERE x.visit)::int AS visits,
           coalesce(sum(x.total - x.credit), 0) AS spent,
           max(x.at) FILTER (WHERE x.visit) AS last_at
      FROM clients c LEFT JOIN x ON x.client_id = c.id
     WHERE c.tenant_id = p_tenant
     GROUP BY c.id
  )
  UPDATE clients c SET visits_count = s.visits, total_spent = s.spent, last_visit_at = s.last_at
    FROM s
   WHERE c.tenant_id = p_tenant AND c.id = s.id
     AND (c.visits_count, c.total_spent, c.last_visit_at) IS DISTINCT FROM (s.visits, s.spent, s.last_at);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
ALTER FUNCTION app_rpt_rebuild_client_stats(uuid) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_rebuild_client_stats(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_rebuild_client_stats(uuid) TO app_user, app_admin;

-- app_rpt_tenants stays an id-only lookup (as app_tasks_due, app_tenant_by_meta_page); search_path pinned again.
CREATE OR REPLACE FUNCTION app_rpt_tenants() RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id FROM tenants WHERE deleted_at IS NULL ORDER BY id
$$;
ALTER FUNCTION app_rpt_tenants() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_tenants() TO app_user, app_admin;

-- 6. Indexes. Campaign messages by sent day (the campaigns report starts from the range's messages).
CREATE INDEX campaign_recipients_tenant_sent_idx ON campaign_recipients (tenant_id, sent_at) WHERE sent_at IS NOT NULL;
-- Refunds of a line in order (rpt_revenue's running-total split).
CREATE INDEX refunds_tenant_item_created_idx ON refunds (tenant_id, sale_item_id, created_at) WHERE deleted_at IS NULL;
-- 20261210000100 added (tenant_id, created_at) on refunds and payments, which Phase 8 (20261207001800_pos_register)
-- already had as refunds_tenant_created_idx / payments_tenant_created_idx: the copies go.
DROP INDEX IF EXISTS refunds_tenant_created_at_idx;
DROP INDEX IF EXISTS payments_tenant_created_at_idx;

SELECT app_secure_all();
