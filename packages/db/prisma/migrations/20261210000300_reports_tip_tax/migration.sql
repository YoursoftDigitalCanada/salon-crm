-- Phase 15 (Dev A), QA fix: tips carry no tax in either direction.
-- rpt_revenue (20261210000200) gave a tip refund ex_tax 0 and tax −(amount − 0), so a 10.00 tip given back read as
-- −10.00 tax and understated totals.tax (and tax by day / branch). A tip refund now mirrors the tip row: tax 0 and
-- ex_tax 0 (revenue before tax leaves tips out, so it leaves their refunds out too); its amount is unchanged.
-- Same columns and types, so CREATE OR REPLACE keeps the views built on it (report_appointment_revenue, 000600).
CREATE OR REPLACE VIEW rpt_revenue WITH (security_invoker = true) AS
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
       -coalesce(f.qty, 0), -f.amount,
       CASE WHEN f.sale_item_id IS NULL THEN 0 ELSE -(f.amount - e.ex_tax) END,
       -e.ex_tax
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

SELECT app_secure_all();
