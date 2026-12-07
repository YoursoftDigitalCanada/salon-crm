-- Phase 8 gift cards (PLAN.md §2G "gift cards", §5.7 gift_cards; payments method gift_card). A gift card is sold at the
-- till as a line with its face value (no tax: tax is charged when the card pays for something); once the sale is paid
-- the card exists with its own code and balance. It pays like any other way of paying, by its code; each such payment
-- points at the card. The balance is the face value less what it paid, plus what was given back on those payments, and
-- never goes below 0 or above the face value. A card is refunded (soft-deleted) only while it is unused.
ALTER TABLE gift_cards ADD COLUMN sale_item_id UUID;
ALTER TABLE gift_cards ADD CONSTRAINT gift_cards_sale_item_id_fkey FOREIGN KEY (sale_item_id) REFERENCES sale_items(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX gift_cards_tenant_id_client_id_idx ON gift_cards (tenant_id, client_id);
ALTER TABLE gift_cards ADD CONSTRAINT gift_cards_initial_positive CHECK (initial_amount > 0);
ALTER TABLE gift_cards ADD CONSTRAINT gift_cards_balance_range CHECK (balance >= 0 AND balance <= initial_amount);
ALTER TABLE gift_cards ADD CONSTRAINT gift_cards_code_format CHECK (code ~ '^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$');

ALTER TABLE payments ADD COLUMN gift_card_id UUID;
ALTER TABLE payments ADD CONSTRAINT payments_gift_card_id_fkey FOREIGN KEY (gift_card_id) REFERENCES gift_cards(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX payments_tenant_id_gift_card_id_idx ON payments (tenant_id, gift_card_id);
ALTER TABLE payments ADD CONSTRAINT payments_gift_card_method CHECK (gift_card_id IS NULL OR method = 'gift_card');

-- A gift card bought is money kept for later, not a visit or spend (as a wallet top-up): the client's visits and total
-- spent leave those lines out; spending the card later counts.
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
                       WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text IN ('wallet', 'gift_card') AND i.deleted_at IS NULL), 0) AS credit,
             NOT EXISTS (SELECT 1 FROM sale_items i
                         WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.deleted_at IS NULL)
               OR EXISTS (SELECT 1 FROM sale_items i
                          WHERE i.tenant_id = sa.tenant_id AND i.sale_id = sa.id AND i.item_type::text NOT IN ('wallet', 'gift_card') AND i.deleted_at IS NULL) AS visit,
             coalesce(sa.closed_at, sa.created_at) AS at
      FROM sales sa
      WHERE sa.tenant_id = p_tenant AND sa.client_id = p_client AND sa.status = 'paid' AND sa.deleted_at IS NULL
    ) x
  ) s
  WHERE c.id = p_client AND c.tenant_id = p_tenant
$$;

DROP TRIGGER trg_sale_items_client_stats ON sale_items;
CREATE TRIGGER trg_sale_items_client_stats AFTER INSERT ON sale_items
  FOR EACH ROW WHEN (NEW.item_type::text IN ('wallet', 'gift_card')) EXECUTE FUNCTION app_sale_item_client_stats();

SELECT app_secure_all();
