-- Phase 8 memberships (PLAN.md §2G "memberships", §5.7 membership_plans / client_memberships): a salon sells a plan
-- ("Gold, 49 a month: 10 % off services, 5 % off products") at the till; once the sale is paid the client is a member
-- for one period (a month or a year). Buying the same plan again while it runs adds the next period after the current
-- one. While a period runs, the till takes the plan's percent off the client's services and products. A refunded or
-- voided membership sale ends that period (the row is soft-deleted).
ALTER TABLE membership_plans ADD COLUMN description TEXT;
ALTER TABLE membership_plans ADD COLUMN is_active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE membership_plans ADD CONSTRAINT membership_plans_price_positive CHECK (price > 0);
ALTER TABLE membership_plans ADD CONSTRAINT membership_plans_interval CHECK ("interval" IN ('month', 'year'));
ALTER TABLE membership_plans ADD CONSTRAINT membership_plans_benefits_object CHECK (
  jsonb_typeof(benefits) = 'object'
  AND COALESCE((benefits->>'servicesPct')::numeric, 0) BETWEEN 0 AND 100
  AND COALESCE((benefits->>'productsPct')::numeric, 0) BETWEEN 0 AND 100
);

ALTER TABLE client_memberships ADD COLUMN starts_at TIMESTAMPTZ(3);
ALTER TABLE client_memberships ADD COLUMN sale_id UUID;
ALTER TABLE client_memberships ADD COLUMN sale_item_id UUID;
ALTER TABLE client_memberships ADD CONSTRAINT client_memberships_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE client_memberships ADD CONSTRAINT client_memberships_sale_item_id_fkey FOREIGN KEY (sale_item_id) REFERENCES sale_items(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX client_memberships_tenant_id_client_id_idx ON client_memberships (tenant_id, client_id);
ALTER TABLE client_memberships ADD CONSTRAINT client_memberships_status CHECK (status IN ('active', 'cancelled'));
ALTER TABLE client_memberships ADD CONSTRAINT client_memberships_period CHECK (starts_at IS NULL OR current_period_end IS NULL OR current_period_end > starts_at);

SELECT app_secure_all();
