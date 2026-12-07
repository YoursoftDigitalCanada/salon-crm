-- Phase 8 coupons (PLAN.md §2G "Discounts (line/cart, % or fixed, coupon codes)"): a coupon can be paused without
-- deleting it and carries a note for the team. A deleted coupon's code can be used again, so codes are unique among
-- the coupons that are not deleted. A percent coupon is more than 0 and at most 100 %; a coupon used at most N times
-- is used at most N times (the till counts uses in the same transaction as the sale).
ALTER TABLE coupons ADD COLUMN description text;
ALTER TABLE coupons ADD COLUMN is_active boolean NOT NULL DEFAULT true;
DROP INDEX coupons_tenant_id_code_key;
CREATE UNIQUE INDEX coupons_tenant_code_uq ON coupons (tenant_id, code) WHERE deleted_at IS NULL;
ALTER TABLE coupons ADD CONSTRAINT coupons_value_positive CHECK (value > 0);
ALTER TABLE coupons ADD CONSTRAINT coupons_max_uses CHECK (max_uses IS NULL OR (max_uses >= 1 AND used_count <= max_uses));
ALTER TABLE coupons ADD CONSTRAINT coupons_valid_range CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from < valid_to);
ALTER TABLE coupons ADD CONSTRAINT coupons_code_format CHECK (code::text ~ '^[A-Za-z0-9_-]{3,30}$');

SELECT app_secure_all();
