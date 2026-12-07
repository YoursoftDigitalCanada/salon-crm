-- Phase 8 POS sales (PLAN.md §5.7). A sale keeps its tax lines as charged (GST 5 %, QST 9.975 % … with their base and
-- amount) so receipts and reports never recompute them; each item keeps its own share per tax and whether its price
-- included the tax. One live sale per appointment (a voided one doesn't count). Sale totals are never negative
-- (payments are already checked to be positive by the security migration).
ALTER TABLE sales ADD COLUMN taxes jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE sales ADD COLUMN note text;
ALTER TABLE sale_items ADD COLUMN taxes jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE sale_items ADD COLUMN tax_inclusive boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX sales_one_per_appointment ON sales (tenant_id, appointment_id)
  WHERE appointment_id IS NOT NULL AND status <> 'void' AND deleted_at IS NULL;
ALTER TABLE sales ADD CONSTRAINT sales_money_not_negative CHECK (
  subtotal >= 0 AND discount_total >= 0 AND tax_total >= 0 AND tip_total >= 0 AND total >= 0 AND paid_total >= 0);

SELECT app_secure_all();
