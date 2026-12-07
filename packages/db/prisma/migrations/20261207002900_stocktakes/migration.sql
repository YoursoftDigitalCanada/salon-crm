-- Phase 9 stocktake (PLAN.md §2H "stock-take", review log #36).

-- A count can be limited to one category of products.
ALTER TABLE stocktakes ADD COLUMN "category_id" UUID;
ALTER TABLE stocktakes ADD CONSTRAINT "stocktakes_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "product_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Open, completed or cancelled; completed ones say when. One open count per branch at a time.
ALTER TABLE stocktakes
  ADD CONSTRAINT stocktakes_status_ck CHECK (status IN ('open', 'completed', 'cancelled')),
  ADD CONSTRAINT stocktakes_completed_ck CHECK ((status = 'completed') = (completed_at IS NOT NULL));
CREATE UNIQUE INDEX stocktakes_open_branch_uq ON stocktakes (tenant_id, branch_id) WHERE status = 'open' AND deleted_at IS NULL;
CREATE INDEX stocktakes_tenant_created_idx ON stocktakes (tenant_id, created_at);

-- Each product once on a count; nothing counted below 0.
CREATE UNIQUE INDEX stocktake_items_take_product_uq ON stocktake_items (stocktake_id, product_id);
ALTER TABLE stocktake_items ADD CONSTRAINT stocktake_items_counted_ck CHECK (counted_qty IS NULL OR counted_qty >= 0);

SELECT app_secure_all();
