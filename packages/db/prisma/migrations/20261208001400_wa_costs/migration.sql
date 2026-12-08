-- WhatsApp costs (Phase 11, PLAN.md §2I "cost tracking per message (Meta's per-message pricing)"; review log #71).
-- Meta charges per delivered message, by category; each message's status webhook carries its `pricing` (category,
-- type: regular = charged, free_customer_service / free_entry_point = not). wa_message_costs keeps one row per message
-- Meta priced (unused until now: empty, so its new columns can be required). What Meta actually charged comes from its
-- pricing_analytics, per day, category and type, in the account's currency: wa_cost_days.
ALTER TABLE "wa_message_costs" ADD COLUMN "notification_id" UUID;
ALTER TABLE "wa_message_costs" ADD COLUMN "provider_message_id" TEXT NOT NULL;
ALTER TABLE "wa_message_costs" ADD COLUMN "meta_category" TEXT NOT NULL;
ALTER TABLE "wa_message_costs" ADD COLUMN "pricing_type" TEXT NOT NULL;
ALTER TABLE "wa_message_costs" ADD COLUMN "recipient" TEXT;
ALTER TABLE "wa_message_costs" ADD COLUMN "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
-- A message's own price isn't in the webhook: null until known (Meta's charges are per day, below).
ALTER TABLE "wa_message_costs" ALTER COLUMN "cost" DROP NOT NULL, ALTER COLUMN "cost" DROP DEFAULT;
ALTER TABLE "wa_message_costs" ALTER COLUMN "currency" DROP NOT NULL, ALTER COLUMN "currency" DROP DEFAULT;
ALTER TABLE "wa_message_costs" ADD CONSTRAINT "wa_message_costs_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notification_log"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "wa_message_costs_tenant_id_provider_message_id_key" ON "wa_message_costs"("tenant_id", "provider_message_id");
CREATE INDEX "wa_message_costs_tenant_id_at_idx" ON "wa_message_costs"("tenant_id", "at");

CREATE TABLE "wa_cost_days" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "day" DATE NOT NULL,
    "category" TEXT NOT NULL,
    "pricing_type" TEXT NOT NULL,
    "volume" INTEGER NOT NULL DEFAULT 0,
    "cost" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "currency" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wa_cost_days_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "wa_cost_days_tenant_id_idx" ON "wa_cost_days"("tenant_id");
CREATE UNIQUE INDEX "wa_cost_days_tenant_id_id_key" ON "wa_cost_days"("tenant_id", "id");
CREATE UNIQUE INDEX "wa_cost_days_tenant_id_day_category_pricing_type_key" ON "wa_cost_days"("tenant_id", "day", "category", "pricing_type");
ALTER TABLE "wa_cost_days" ADD CONSTRAINT "wa_cost_days_volume_check" CHECK (volume >= 0);
ALTER TABLE "wa_cost_days" ADD CONSTRAINT "wa_cost_days_cost_check" CHECK (cost >= 0);

SELECT app_secure_all();

-- The salons with WhatsApp connected, for reading Meta's charges (across salons, so it runs as the owner).
CREATE OR REPLACE FUNCTION app_wa_cost_tenants() RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT a.tenant_id FROM wa_accounts a JOIN tenants t ON t.id = a.tenant_id
   WHERE a.deleted_at IS NULL AND a.status = 'connected' AND t.deleted_at IS NULL
   ORDER BY a.tenant_id LIMIT 10000
$$;
ALTER FUNCTION app_wa_cost_tenants() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_wa_cost_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_wa_cost_tenants() TO app_user, app_admin;
