-- Phase 9 low-stock alerts (PLAN.md §2H "Low-stock alerts", §5.8 "when stock crosses below the threshold → pg_notify →
-- low-stock job", acceptance #8; review log #37).

CREATE TABLE "low_stock_alerts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "qty" DECIMAL(12,4) NOT NULL,
    "threshold" INTEGER NOT NULL,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "low_stock_alerts_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "low_stock_alerts_tenant_id_idx" ON "low_stock_alerts"("tenant_id");
CREATE UNIQUE INDEX "low_stock_alerts_tenant_id_id_key" ON "low_stock_alerts"("tenant_id", "id");
CREATE INDEX "low_stock_alerts_tenant_id_sent_at_idx" ON "low_stock_alerts"("tenant_id", "sent_at");
ALTER TABLE "low_stock_alerts" ADD CONSTRAINT "low_stock_alerts_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "low_stock_alerts" ADD CONSTRAINT "low_stock_alerts_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "low_stock_alerts" ADD CONSTRAINT low_stock_alerts_threshold_ck CHECK (threshold > 0);

-- The stock ledger trigger, as before, and now: when a movement takes an active product's stock at a branch from above
-- its low-stock level to at or below it (Pronto's "at or below"), an alert is written and the API told (on commit) to
-- send it. Only the crossing alerts: stock already low that drops further doesn't, until it has been above again.
CREATE OR REPLACE FUNCTION app_apply_stock_movement() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_after numeric; v_threshold int;
BEGIN
  INSERT INTO stock_levels (tenant_id, product_id, branch_id, qty)
  VALUES (NEW.tenant_id, NEW.product_id, NEW.branch_id, NEW.qty_change)
  ON CONFLICT (product_id, branch_id) DO UPDATE SET qty = stock_levels.qty + EXCLUDED.qty
  RETURNING qty INTO v_after;
  IF NEW.qty_change < 0 THEN
    SELECT low_stock_threshold INTO v_threshold FROM products
    WHERE id = NEW.product_id AND deleted_at IS NULL AND is_active;
    IF coalesce(v_threshold, 0) > 0 AND v_after - NEW.qty_change > v_threshold AND v_after <= v_threshold THEN
      INSERT INTO low_stock_alerts (tenant_id, product_id, branch_id, qty, threshold)
      VALUES (NEW.tenant_id, NEW.product_id, NEW.branch_id, v_after, v_threshold);
      PERFORM pg_notify('low_stock', NEW.tenant_id::text);
    END IF;
  END IF;
  RETURN NEW;
END $$;

SELECT app_secure_all();
