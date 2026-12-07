-- Phase 8 refunds and void (PLAN.md §5.7 "refunds"). A refund row gives money back on one payment, for one sale line
-- (with how many of it) or for the tip (no line). One refund of a line can be spread over several payments: only the
-- first row carries the quantity, so the quantities of a line add up to what was given back. A refund made through
-- the salon's Stripe or Razorpay keeps the provider's refund id.
ALTER TABLE refunds ADD COLUMN qty integer NOT NULL DEFAULT 0;
ALTER TABLE refunds ADD COLUMN provider_refund_id text;
ALTER TABLE refunds ADD CONSTRAINT refunds_amount_positive CHECK (amount > 0);
ALTER TABLE refunds ADD CONSTRAINT refunds_qty_not_negative CHECK (qty >= 0);

SELECT app_secure_all();
