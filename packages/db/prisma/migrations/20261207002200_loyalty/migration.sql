-- Phase 8 loyalty points (PLAN.md §2G "Loyalty points"). The ledger says why each change happened: earned on a sale,
-- taken back by a refund or a void, spent at the till, given back when that payment is refunded, or adjusted by hand
-- (with a note and who did it). A client's balance (clients.loyalty_points) moves in the same transaction as its row.
ALTER TABLE loyalty_ledger ADD COLUMN note TEXT;
ALTER TABLE loyalty_ledger ADD COLUMN created_by UUID;
ALTER TABLE loyalty_ledger ADD CONSTRAINT loyalty_ledger_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE loyalty_ledger ADD CONSTRAINT loyalty_ledger_reason CHECK (reason IN ('earn', 'refund', 'void', 'redeem', 'redeem_back', 'adjust'));
ALTER TABLE loyalty_ledger ADD CONSTRAINT loyalty_ledger_points_nonzero CHECK (points <> 0);
ALTER TABLE loyalty_ledger ADD CONSTRAINT loyalty_ledger_adjust_note CHECK (reason <> 'adjust' OR note IS NOT NULL);
CREATE INDEX loyalty_ledger_tenant_id_client_id_created_at_idx ON loyalty_ledger (tenant_id, client_id, created_at);
CREATE INDEX loyalty_ledger_tenant_id_ref_id_idx ON loyalty_ledger (tenant_id, ref_id);

SELECT app_secure_all();
