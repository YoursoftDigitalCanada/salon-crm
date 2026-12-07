-- Phase 9 suppliers and purchase orders (PLAN.md §2H "Suppliers + purchase orders → receive stock", §5.8).

-- When an order was sent and when the last of it came in; a note for the supplier or the front desk.
ALTER TABLE purchase_orders
  ADD COLUMN "note" TEXT,
  ADD COLUMN "ordered_at" TIMESTAMPTZ(3),
  ADD COLUMN "received_at" TIMESTAMPTZ(3);

-- A supplier has a name, the salon's own once (any case) among those not deleted.
ALTER TABLE suppliers ADD CONSTRAINT suppliers_name_ck CHECK (length(btrim(name)) BETWEEN 1 AND 120);
CREATE UNIQUE INDEX suppliers_tenant_name_uq ON suppliers (tenant_id, lower(name)) WHERE deleted_at IS NULL;

-- An order's lines: something ordered, never more received than ordered, a cost of 0 or more, each product once.
ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_total_ck CHECK (total >= 0);
ALTER TABLE purchase_order_items
  ADD CONSTRAINT purchase_order_items_qty_ck CHECK (qty_ordered > 0 AND qty_received >= 0 AND qty_received <= qty_ordered),
  ADD CONSTRAINT purchase_order_items_cost_ck CHECK (unit_cost >= 0);
CREATE UNIQUE INDEX purchase_order_items_po_product_uq ON purchase_order_items (po_id, product_id);
CREATE INDEX purchase_order_items_po_idx ON purchase_order_items (po_id);
CREATE INDEX purchase_orders_tenant_status_idx ON purchase_orders (tenant_id, status, created_at) WHERE deleted_at IS NULL;

SELECT app_secure_all();
