-- Phase 8 sales tax (PLAN.md §0 "Sales tax"): a tax rate is made of parts printed as their own receipt lines
-- (Quebec: GST 5 + QST 9.975; BC products: GST 5 + PST 7). An empty list means one part named after the rate.
-- `rate` stays the sum of the parts. Products get their own default rate (provincial tax often differs for goods).
-- A branch's province (Canada) or state (India) says which taxes apply where it sells.
ALTER TABLE tax_rates ADD COLUMN components jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tax_rates ADD CONSTRAINT tax_rates_components_array CHECK (jsonb_typeof(components) = 'array');
ALTER TABLE tax_rates ADD COLUMN is_product_default boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX tax_rates_one_default ON tax_rates (tenant_id) WHERE is_default AND deleted_at IS NULL;
CREATE UNIQUE INDEX tax_rates_one_product_default ON tax_rates (tenant_id) WHERE is_product_default AND deleted_at IS NULL;
ALTER TABLE branches ADD COLUMN region text;
ALTER TABLE branches ADD CONSTRAINT branches_region_code CHECK (region IS NULL OR region ~ '^[A-Z]{2}$');

SELECT app_secure_all();
