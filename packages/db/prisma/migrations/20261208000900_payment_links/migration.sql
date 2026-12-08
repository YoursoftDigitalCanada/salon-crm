-- Phase 11 "Pay balance" (PLAN.md §2I "Deposits/payments in chat", review log #61): a link to the salon's own Stripe or
-- Razorpay checkout for what a sale still owes. Paid through the provider's webhook, it becomes an online payment on
-- the sale. One open link per sale at a time (a new one replaces it).
CREATE TABLE "payment_links" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "sale_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "checkout_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "payment_id" TEXT,
    "created_by" UUID,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "paid_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_links_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "payment_links_tenant_id_idx" ON "payment_links"("tenant_id");
CREATE UNIQUE INDEX "payment_links_tenant_id_id_key" ON "payment_links"("tenant_id", "id");
CREATE INDEX "payment_links_tenant_id_sale_id_idx" ON "payment_links"("tenant_id", "sale_id");
CREATE INDEX "payment_links_checkout_id_idx" ON "payment_links"("checkout_id");
ALTER TABLE "payment_links" ADD CONSTRAINT "payment_links_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payment_links" ADD CONSTRAINT "payment_links_status_check" CHECK (status IN ('open', 'paid', 'expired', 'cancelled', 'refunded', 'refund_failed'));
ALTER TABLE "payment_links" ADD CONSTRAINT "payment_links_amount_check" CHECK (amount > 0);
ALTER TABLE "payment_links" ADD CONSTRAINT "payment_links_provider_check" CHECK (provider IN ('stripe', 'razorpay'));
CREATE UNIQUE INDEX "payment_links_one_open" ON "payment_links"("tenant_id", "sale_id") WHERE status = 'open';

SELECT app_secure_all();
