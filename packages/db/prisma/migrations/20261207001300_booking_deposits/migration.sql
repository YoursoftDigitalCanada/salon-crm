-- Phase 7: online deposits for bookings (PLAN.md §0 "Booking deposits"). The hold's deadline, the provider's checkout
-- and payment ids, the checkout link (shown on the manage page while unpaid), and when it was paid. deposit_status: pending | paid | expired | refunded | refund_failed.
ALTER TABLE "appointments" ADD COLUMN     "deposit_checkout_id" TEXT,
ADD COLUMN     "deposit_checkout_url" TEXT,
ADD COLUMN     "deposit_due_at" TIMESTAMPTZ(3),
ADD COLUMN     "deposit_paid_at" TIMESTAMPTZ(3),
ADD COLUMN     "deposit_payment_id" TEXT,
ADD COLUMN     "deposit_provider" TEXT;

ALTER TABLE "appointments" ADD CONSTRAINT "appointments_deposit_status_check"
  CHECK ("deposit_status" IS NULL OR "deposit_status" IN ('pending', 'paid', 'expired', 'refunded', 'refund_failed'));

SELECT app_secure_all();
