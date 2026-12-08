-- Phase 15 reports (PLAN.md §2K "Analytics", §6 "Reports", §9 stats.rebuild), Dev A.
--
-- 1. Views the revenue, service, product, staff and campaign reports read. They are security_invoker views: whoever
--    reads them goes through the tables' own row-level security, so a salon only ever sees its own rows (the API reads
--    them as app_user inside withTenant). What counts as a sale is what the Z-report and the commissions count as one:
--      * a sale counts once it is paid in full (closed_at set, status paid), on the local day it was paid;
--      * a sale refunded later stays counted on its day; each refund counts on the day it was given back;
--      * a void sale never counts (its payments and the refunds that gave them back cancel out in the payment view);
--      * open and part-paid sales don't count until they are paid;
--      * wallet top-ups and gift cards sold are sale lines like any other (the Z-report counts them), kept apart as
--        "credit" so the reports can show what was money kept for later; spending them later is a sale paid by
--        `wallet` / `gift_card`.
CREATE VIEW rpt_sales WITH (security_invoker = true) AS
SELECT s.tenant_id, s.id AS sale_id, s.branch_id, s.client_id, s.status, s.closed_at,
       s.subtotal, s.discount_total, s.tax_total, s.tip_total, s.total
  FROM sales s
 WHERE s.deleted_at IS NULL AND s.closed_at IS NOT NULL AND s.status IN ('paid', 'refunded');

CREATE VIEW rpt_sale_lines WITH (security_invoker = true) AS
SELECT i.tenant_id, i.id AS sale_item_id, s.sale_id, s.branch_id, s.client_id, s.closed_at,
       i.item_type, i.ref_id, i.name, i.staff_id, i.qty, i.total, i.tax, i.client_package_id
  FROM sale_items i
  JOIN rpt_sales s ON s.tenant_id = i.tenant_id AND s.sale_id = i.sale_id
 WHERE i.deleted_at IS NULL;

-- Refunds on counted sales: a line's (sale_item_id) or the tip's (no line). Amounts are tax included, as the lines.
CREATE VIEW rpt_refunds WITH (security_invoker = true) AS
SELECT r.tenant_id, r.id AS refund_id, r.created_at, r.amount, r.qty, r.sale_item_id, p.method,
       s.sale_id, s.branch_id, s.client_id, s.closed_at AS sale_closed_at,
       i.item_type, i.ref_id, i.name, i.staff_id, i.total AS line_total, i.tax AS line_tax
  FROM refunds r
  JOIN payments p ON p.tenant_id = r.tenant_id AND p.id = r.payment_id
  JOIN rpt_sales s ON s.tenant_id = p.tenant_id AND s.sale_id = p.sale_id
  LEFT JOIN sale_items i ON i.tenant_id = r.tenant_id AND i.id = r.sale_item_id
 WHERE r.deleted_at IS NULL;

-- Indexes for reading a range of days.
CREATE INDEX sales_tenant_closed_at_idx ON sales (tenant_id, closed_at) WHERE deleted_at IS NULL AND closed_at IS NOT NULL;
CREATE INDEX sale_items_tenant_sale_idx ON sale_items (tenant_id, sale_id);
CREATE INDEX refunds_tenant_created_at_idx ON refunds (tenant_id, created_at);
CREATE INDEX payments_tenant_created_at_idx ON payments (tenant_id, created_at);
CREATE INDEX reviews_tenant_created_at_idx ON reviews (tenant_id, created_at);
CREATE INDEX leads_tenant_created_at_idx ON leads (tenant_id, created_at);
CREATE INDEX campaign_recipients_tenant_client_sent_idx ON campaign_recipients (tenant_id, client_id, sent_at) WHERE sent_at IS NOT NULL;

-- 2. Staff targets (PLAN.md §2K "staff utilisation + targets"): a stylist's sales target for a month, before tax.
ALTER TABLE staff ADD COLUMN monthly_target DECIMAL(12, 2);
ALTER TABLE staff ADD CONSTRAINT staff_monthly_target_positive CHECK (monthly_target IS NULL OR monthly_target >= 0);

-- 3. A materialised view for the clients report's all-time part (lifetime value, visits, days between visits). It lives
--    in its own schema `rpt`, which app_user can't reach, so its rows (every salon's) are never read raw: only
--    through app_rpt_client_visits(), which returns the calling salon's rows. It is refreshed nightly by the worker's
--    stats.rebuild (app_rpt_refresh(), CONCURRENTLY: the unique index allows it, readers are never blocked).
--    A visit and the money spent follow the client stats' rules (app_recompute_client_stats, Phase 8): sales paid
--    in full (status paid) with something on them that isn't wallet credit or a gift card; spent leaves those out.
CREATE SCHEMA IF NOT EXISTS rpt;
REVOKE ALL ON SCHEMA rpt FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA rpt TO app_admin;

CREATE MATERIALIZED VIEW rpt.client_visits AS
SELECT x.tenant_id, x.client_id,
       count(*) FILTER (WHERE x.visit)::int AS visits,
       coalesce(sum(x.total - x.credit), 0)::numeric(14, 2) AS spent,
       min(x.at) FILTER (WHERE x.visit) AS first_visit_at,
       max(x.at) FILTER (WHERE x.visit) AS last_visit_at
  FROM (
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
  ) x
 GROUP BY x.tenant_id, x.client_id
WITH DATA;
CREATE UNIQUE INDEX client_visits_tenant_client_uq ON rpt.client_visits (tenant_id, client_id);
ALTER MATERIALIZED VIEW rpt.client_visits OWNER TO app_admin;
REVOKE ALL ON rpt.client_visits FROM PUBLIC;

-- When each materialised view was last refreshed (no tenant rows: one line per view).
CREATE TABLE rpt.refreshes (name text PRIMARY KEY, refreshed_at timestamptz NOT NULL);
INSERT INTO rpt.refreshes (name, refreshed_at) VALUES ('client_visits', now());
ALTER TABLE rpt.refreshes OWNER TO app_admin;
REVOKE ALL ON rpt.refreshes FROM PUBLIC;

-- The calling salon's rows (app_current_tenant(), set by withTenant); nothing without a salon.
CREATE OR REPLACE FUNCTION app_rpt_client_visits() RETURNS TABLE (client_id uuid, visits int, spent numeric, first_visit_at timestamptz, last_visit_at timestamptz, refreshed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT v.client_id, v.visits, v.spent, v.first_visit_at, v.last_visit_at, (SELECT r.refreshed_at FROM rpt.refreshes r WHERE r.name = 'client_visits')
    FROM rpt.client_visits v
   WHERE app_current_tenant() IS NOT NULL AND v.tenant_id = app_current_tenant()
$$;
ALTER FUNCTION app_rpt_client_visits() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_client_visits() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_client_visits() TO app_user, app_admin;

CREATE OR REPLACE FUNCTION app_rpt_refreshed_at(p_name text) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT refreshed_at FROM rpt.refreshes WHERE name = p_name
$$;
ALTER FUNCTION app_rpt_refreshed_at(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_refreshed_at(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_refreshed_at(text) TO app_user, app_admin;

-- stats.rebuild: refresh every report view (CONCURRENTLY) and note when. Returns the time it finished.
CREATE OR REPLACE FUNCTION app_rpt_refresh() RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  REFRESH MATERIALIZED VIEW CONCURRENTLY rpt.client_visits;
  INSERT INTO rpt.refreshes (name, refreshed_at) VALUES ('client_visits', clock_timestamp())
    ON CONFLICT (name) DO UPDATE SET refreshed_at = EXCLUDED.refreshed_at;
  RETURN clock_timestamp();
END $$;
ALTER FUNCTION app_rpt_refresh() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_refresh() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_refresh() TO app_user, app_admin;

-- stats.rebuild: the salons whose client stats are recomputed (not deleted).
CREATE OR REPLACE FUNCTION app_rpt_tenants() RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id FROM tenants WHERE deleted_at IS NULL ORDER BY id
$$;
ALTER FUNCTION app_rpt_tenants() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_rpt_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rpt_tenants() TO app_user, app_admin;

-- stats.rebuild: a salon's client stats (visits, total spent, last visit) recomputed by the rules of
-- app_recompute_client_stats (20261207002600_gift_cards), touching only clients whose numbers drifted. Returns how many.
CREATE OR REPLACE FUNCTION app_rpt_rebuild_client_stats(p_tenant uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int;
BEGIN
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

SELECT app_secure_all();
