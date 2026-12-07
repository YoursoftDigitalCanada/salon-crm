-- Phase 8 packages (PLAN.md §2G "memberships/packages (prepaid N sessions)", §5.7 packages / client_packages): a salon
-- sells a bundle of sessions ("5 cuts for 225") at the till; each one bought becomes the client's package once the
-- sale is paid, good until it expires. A service line at the till can use one of its sessions (the line costs
-- nothing: it was paid for when the package was sold). Sessions used are the sale lines that used them, so a void
-- gives them back; `remaining` is kept alongside for quick reading.
ALTER TABLE packages ADD COLUMN description TEXT;
ALTER TABLE packages ADD COLUMN is_active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE packages ADD CONSTRAINT packages_price_positive CHECK (price > 0);
ALTER TABLE packages ADD CONSTRAINT packages_validity CHECK (validity_days IS NULL OR validity_days BETWEEN 1 AND 3650);
ALTER TABLE packages ADD CONSTRAINT packages_items_array CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 20);

ALTER TABLE client_packages ADD COLUMN sale_item_id UUID;
ALTER TABLE client_packages ADD CONSTRAINT client_packages_sale_item_id_fkey FOREIGN KEY (sale_item_id) REFERENCES sale_items(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX client_packages_tenant_id_client_id_idx ON client_packages (tenant_id, client_id);
ALTER TABLE client_packages ADD CONSTRAINT client_packages_remaining_array CHECK (jsonb_typeof(remaining) = 'array');

ALTER TABLE sale_items ADD COLUMN client_package_id UUID;
ALTER TABLE sale_items ADD CONSTRAINT sale_items_client_package_id_fkey FOREIGN KEY (client_package_id) REFERENCES client_packages(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX sale_items_tenant_id_client_package_id_idx ON sale_items (tenant_id, client_package_id);
-- Only a service line uses a package's session.
ALTER TABLE sale_items ADD CONSTRAINT sale_items_package_use_service CHECK (client_package_id IS NULL OR item_type = 'service');

SELECT app_secure_all();
