-- Phase 14 (PLAN.md §2F "stages New → Contacted → Interested → Booked → Won/Lost"): new salons get New, Contacted,
-- Interested, Booked (won), Lost. Salons made before this had no "Interested": it goes in right after "Contacted" (or,
-- without one, after the last open stage), and the stages behind it move down one. A salon that already has a stage
-- called Interested (any case, not deleted) is left alone.
WITH missing AS (
  SELECT t.id AS tenant_id,
         coalesce(
           (SELECT max(s.sort) FROM lead_stages s WHERE s.tenant_id = t.id AND s.deleted_at IS NULL AND lower(s.name) = 'contacted'),
           (SELECT max(s.sort) FROM lead_stages s WHERE s.tenant_id = t.id AND s.deleted_at IS NULL AND s.kind = 'open'),
           -1) AS after_sort
    FROM tenants t
   WHERE EXISTS (SELECT 1 FROM lead_stages s WHERE s.tenant_id = t.id AND s.deleted_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM lead_stages s WHERE s.tenant_id = t.id AND s.deleted_at IS NULL AND lower(s.name) = 'interested')
), shifted AS (
  UPDATE lead_stages s SET sort = s.sort + 1
    FROM missing m
   WHERE s.tenant_id = m.tenant_id AND s.sort > m.after_sort
  RETURNING s.id
)
INSERT INTO lead_stages (tenant_id, name, kind, sort)
SELECT m.tenant_id, 'Interested', 'open', m.after_sort + 1 FROM missing m;
