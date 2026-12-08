-- WhatsApp catalog orders (Phase 11, PLAN.md §2I "Catalog: sync products/services into the WhatsApp catalog; customers
-- order retail products in chat → POS sale"; review log #72). The salon connects its Meta catalog to its WhatsApp account
-- in WhatsApp Manager (Meta gives no API for that) and gives us the catalog's id; we keep its items in step with the
-- products and services here (Meta's items_batch, one request per item keyed by our retailer id) and remember what we
-- last sent, to send only changes and remove what is gone. An order a client sends from the catalog (the `order`
-- webhook message) is kept once per Meta message id and becomes an open POS sale at our own prices.
ALTER TABLE "wa_accounts" ADD COLUMN "catalog_id" TEXT;
ALTER TABLE "wa_accounts" ADD COLUMN "catalog_items" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "wa_accounts" ADD COLUMN "catalog_synced_at" TIMESTAMPTZ(3);
ALTER TABLE "wa_accounts" ADD COLUMN "catalog_problems" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "wa_accounts" ADD CONSTRAINT "wa_accounts_catalog_id_check" CHECK (catalog_id IS NULL OR catalog_id ~ '^[0-9]{5,32}$');

CREATE TABLE "wa_orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "provider_message_id" TEXT NOT NULL,
    "catalog_id" TEXT NOT NULL,
    "client_id" UUID,
    "sale_id" UUID,
    "items" JSONB NOT NULL DEFAULT '[]',
    "text" TEXT,
    "status" TEXT NOT NULL DEFAULT 'received',
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wa_orders_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "wa_orders_tenant_id_idx" ON "wa_orders"("tenant_id");
CREATE UNIQUE INDEX "wa_orders_tenant_id_id_key" ON "wa_orders"("tenant_id", "id");
CREATE UNIQUE INDEX "wa_orders_tenant_id_provider_message_id_key" ON "wa_orders"("tenant_id", "provider_message_id");
CREATE INDEX "wa_orders_tenant_id_created_at_idx" ON "wa_orders"("tenant_id", "created_at");
ALTER TABLE "wa_orders" ADD CONSTRAINT "wa_orders_status_check" CHECK (status IN ('received', 'sale', 'failed'));
ALTER TABLE "wa_orders" ADD CONSTRAINT "wa_orders_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "wa_orders" ADD CONSTRAINT "wa_orders_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sales"("id") ON DELETE SET NULL ON UPDATE CASCADE;

SELECT app_secure_all();
