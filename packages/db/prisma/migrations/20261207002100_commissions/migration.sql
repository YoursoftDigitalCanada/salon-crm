-- Phase 8 staff commissions (PLAN.md §2G "Staff commissions (per service/product %, or fixed) + commission report").
-- A service can pay its stylist a fixed amount instead of their percent. Each commission row says which sale it came
-- from, what it was worked out on (the line before tax, after discounts) and at what percent (none for a fixed
-- amount), and why it was written: the sale, a refund (money back takes the commission back) or a void.
ALTER TABLE services ADD COLUMN commission_fixed DECIMAL(12,2);
ALTER TABLE services ADD CONSTRAINT services_commission_fixed CHECK (commission_fixed IS NULL OR commission_fixed >= 0);

-- No commission rows exist yet (nothing wrote them before this phase).
ALTER TABLE commissions ADD COLUMN sale_id UUID NOT NULL;
ALTER TABLE commissions ADD COLUMN base DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE commissions ADD COLUMN rate DECIMAL(12,4);
ALTER TABLE commissions ADD COLUMN reason TEXT NOT NULL DEFAULT 'sale';
ALTER TABLE commissions ADD CONSTRAINT commissions_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE commissions ADD CONSTRAINT commissions_reason CHECK (reason IN ('sale', 'refund', 'void'));
ALTER TABLE commissions ADD CONSTRAINT commissions_period_format CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE commissions ADD CONSTRAINT commissions_rate_range CHECK (rate IS NULL OR (rate >= 0 AND rate <= 100));
CREATE INDEX commissions_tenant_id_staff_id_period_idx ON commissions (tenant_id, staff_id, period);
CREATE INDEX commissions_tenant_id_sale_id_idx ON commissions (tenant_id, sale_id);

SELECT app_secure_all();
