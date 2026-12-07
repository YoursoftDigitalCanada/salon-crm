-- Phase 8 client wallet (PLAN.md §2G "client wallet/credit", §5.7 wallet_ledger). Credit a client holds at the salon:
-- bought at the till as a "wallet top-up" line (no tax: it's money kept for later, not a service), adjusted by hand
-- (with a note and who did it), spent as a way to pay, and given back when that payment is refunded. The ledger says
-- why each change happened; the client's balance (clients.wallet_balance) moves in the same transaction and never
-- goes below zero.
ALTER TYPE "SaleItemType" ADD VALUE 'wallet';

ALTER TABLE wallet_ledger ADD COLUMN note TEXT;
ALTER TABLE wallet_ledger ADD COLUMN created_by UUID;
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_reason CHECK (reason IN ('top_up', 'top_up_back', 'spend', 'spend_back', 'adjust'));
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_amount_nonzero CHECK (amount <> 0);
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_adjust_note CHECK (reason <> 'adjust' OR note IS NOT NULL);
CREATE INDEX wallet_ledger_tenant_id_client_id_created_at_idx ON wallet_ledger (tenant_id, client_id, created_at);
CREATE INDEX wallet_ledger_tenant_id_ref_id_idx ON wallet_ledger (tenant_id, ref_id);
ALTER TABLE clients ADD CONSTRAINT clients_wallet_balance_nonneg CHECK (wallet_balance >= 0);

-- A wallet top-up is money kept for later, not a visit or spend: the client's visits and total spent leave those lines
-- out (spending the credit later counts, like any other way to pay).
CREATE OR REPLACE FUNCTION app_recompute_client_stats(p_tenant uuid, p_client uuid) RETURNS void
LANGUAGE sql AS $$
  UPDATE clients c SET
    visits_count  = s.visits,
    total_spent   = s.spent,
    last_visit_at = s.last_at
  FROM (
    SELECT count(*) FILTER (WHERE x.visit)::int AS visits,
           coalesce(sum(x.total - x.credit), 0) AS spent,
           max(x.at) FILTER (WHERE x.visit) AS last_at
    FROM (
      SELECT sa.total,
             coalesce((SELECT sum(i.total) FROM sale_items i
                       WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text = 'wallet' AND i.deleted_at IS NULL), 0) AS credit,
             NOT EXISTS (SELECT 1 FROM sale_items i
                         WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.deleted_at IS NULL)
               OR EXISTS (SELECT 1 FROM sale_items i
                          WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text <> 'wallet' AND i.deleted_at IS NULL) AS visit,
             coalesce(sa.closed_at, sa.created_at) AS at
      FROM sales sa
      WHERE sa.tenant_id = p_tenant AND sa.client_id = p_client AND sa.status = 'paid' AND sa.deleted_at IS NULL
    ) x
  ) s
  WHERE c.id = p_client AND c.tenant_id = p_tenant
$$;

-- A sale's lines are written just after the sale: when a top-up line arrives, count the client's stats again.
CREATE OR REPLACE FUNCTION app_sale_item_client_stats() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_client uuid;
BEGIN
  SELECT client_id INTO v_client FROM sales WHERE tenant_id = NEW.tenant_id AND id = NEW.sale_id;
  IF v_client IS NOT NULL THEN
    PERFORM app_recompute_client_stats(NEW.tenant_id, v_client);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_sale_items_client_stats AFTER INSERT ON sale_items
  FOR EACH ROW WHEN (NEW.item_type::text = 'wallet') EXECUTE FUNCTION app_sale_item_client_stats();

SELECT app_secure_all();
