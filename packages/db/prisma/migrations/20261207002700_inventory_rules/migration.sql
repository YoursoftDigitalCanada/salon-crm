-- Phase 9 inventory (PLAN.md §2H, §5.8): the rules the database holds whatever the app does.

-- A product's prices and threshold are never negative; it has a name and a unit.
ALTER TABLE products
  ADD CONSTRAINT products_prices_ck CHECK (cost_price >= 0 AND sell_price >= 0),
  ADD CONSTRAINT products_threshold_ck CHECK (low_stock_threshold >= 0),
  ADD CONSTRAINT products_name_ck CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  ADD CONSTRAINT products_unit_ck CHECK (length(btrim(unit)) BETWEEN 1 AND 20);

-- A product category's name is the salon's own once (any case) among those not deleted.
ALTER TABLE product_categories ADD CONSTRAINT product_categories_name_ck CHECK (length(btrim(name)) BETWEEN 1 AND 60);
CREATE UNIQUE INDEX product_categories_tenant_name_uq ON product_categories (tenant_id, lower(name)) WHERE deleted_at IS NULL;

-- A movement moves something; what it came from (a sale, a transfer, a purchase order) is found by its reference.
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_qty_ck CHECK (qty_change <> 0);
CREATE INDEX stock_movements_ref_idx ON stock_movements (tenant_id, ref_type, ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX stock_levels_tenant_branch_idx ON stock_levels (tenant_id, branch_id);

SELECT app_secure_all();
