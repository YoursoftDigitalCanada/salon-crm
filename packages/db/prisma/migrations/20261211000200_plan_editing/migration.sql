-- Phase 16 (Dev A): the platform owner edits plans (super-admin /admin/plans, through BillingService.updatePlan).
-- Provider prices can't be changed in place (Stripe Prices are immutable), so a new price gets a new provider price id;
-- the old ids stay in price_history so salons already paying them keep their price (grandfathered) and their webhooks
-- still find the plan. yearly_price_set: the yearly price was set by hand (otherwise it follows 10 × monthly).
ALTER TABLE "plans" ADD COLUMN "yearly_price_set" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "plans" ADD COLUMN "price_history" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "plans" ADD CONSTRAINT "plans_price_history_array" CHECK (jsonb_typeof(price_history) = 'array');
ALTER TABLE "plans" ADD CONSTRAINT "plans_prices_nonnegative" CHECK (price_monthly >= 0 AND price_yearly >= 0);

-- Super-admin plan editing: how many live subscriptions pay each of a plan's provider prices (counts only, no salon).
CREATE OR REPLACE FUNCTION app_plan_subscribers(p_plan uuid)
RETURNS TABLE (provider text, price_id text, "interval" text, n int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.provider, s.provider_price_id, s."interval", count(*)::int
    FROM subscriptions s
   WHERE s.plan_id = p_plan AND s.status <> 'cancelled'
   GROUP BY 1, 2, 3
   ORDER BY 1, 2, 3
$$;
ALTER FUNCTION app_plan_subscribers(uuid) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_plan_subscribers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_plan_subscribers(uuid) TO app_user, app_admin;

SELECT app_secure_all();
