-- Phase 16 (Dev A): fixes from the billing code review (p16-devA-decisions.md, "Review" section).

-- 1. Razorpay's subscription is made at checkout and its webhooks carry a customer id Razorpay makes at authorisation
--    (never ours): the salon is found by the subscription ids its checkouts made (the newest few). Item 5.
ALTER TABLE "tenant_billing" ADD COLUMN "pending_subscription_ids" TEXT[] NOT NULL DEFAULT '{}';
CREATE INDEX "tenant_billing_pending_subscription_ids_idx" ON "tenant_billing" USING GIN ("pending_subscription_ids");

-- 2. Subscriptions: a second paid subscription kept as a record (cancelled at the provider at once; item 10); the price
--    a waiting downgrade replaced (sent back when it is undone; item 15); the highest quantity paid this period (item 9);
--    what was last pushed to the provider (item 17).
ALTER TABLE "subscriptions" ADD COLUMN "duplicate_at" TIMESTAMPTZ(3);
ALTER TABLE "subscriptions" ADD COLUMN "pending_from_price_id" TEXT;
ALTER TABLE "subscriptions" ADD COLUMN "period_quantity" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "subscriptions" ADD COLUMN "synced" JSONB;
UPDATE "subscriptions" SET "period_quantity" = "quantity";

-- 3. Razorpay replays without the event-id header: the key made from the body (event, entity, payment, created_at). Item 7.
ALTER TABLE "billing_events" ADD COLUMN "body_key" TEXT;
CREATE UNIQUE INDEX "billing_events_provider_body_key_key" ON "billing_events"("provider", "body_key") WHERE "body_key" IS NOT NULL;

-- 4. Packs: the most bought this period; a decrease takes effect at the period's end (item 9).
ALTER TABLE "billing_addons" ADD COLUMN "period_packs" INTEGER NOT NULL DEFAULT 0;
UPDATE "billing_addons" SET "period_packs" = "packs";

-- 5. Each dunning email claimed per recipient (item 22): '' is the salon-wide claim older rows made.
ALTER TABLE "billing_notices" ADD COLUMN "recipient" TEXT NOT NULL DEFAULT '';
DROP INDEX "billing_notices_tenant_id_kind_key_key";
CREATE UNIQUE INDEX "billing_notices_tenant_id_kind_key_recipient_key" ON "billing_notices"("tenant_id", "kind", "key", "recipient");

-- 6. One free trial per owner account (item 24): set when a salon of theirs starts a trial. Owners so far have had one.
ALTER TABLE "users" ADD COLUMN "trial_used_at" TIMESTAMPTZ(3);
UPDATE "users" u SET "trial_used_at" = u."created_at"
 WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.role = 'owner');

-- 7. A webhook's salon: by the customer, by a subscription row, or by a subscription one of its checkouts made.
CREATE OR REPLACE FUNCTION app_tenant_by_billing_ref(p_provider text, p_customer text, p_subscription text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(
    (SELECT b.tenant_id FROM tenant_billing b JOIN tenants t ON t.id = b.tenant_id
      WHERE p_customer IS NOT NULL AND b.provider = p_provider AND b.provider_customer_id = p_customer AND t.deleted_at IS NULL),
    (SELECT s.tenant_id FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
      WHERE p_subscription IS NOT NULL AND s.provider = p_provider AND s.provider_subscription_id = p_subscription AND t.deleted_at IS NULL),
    (SELECT b.tenant_id FROM tenant_billing b JOIN tenants t ON t.id = b.tenant_id
      WHERE p_subscription IS NOT NULL AND b.provider = p_provider AND b.pending_subscription_ids @> ARRAY[p_subscription] AND t.deleted_at IS NULL
      LIMIT 1)
  )
$$;
ALTER FUNCTION app_tenant_by_billing_ref(text, text, text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenant_by_billing_ref(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_by_billing_ref(text, text, text) TO app_user, app_admin;

-- 8. Usage against the plan (20261211000100 §5), changed:
--    aiMinutes: calls the AI took or placed, each started minute counted (ceil(duration_s / 60)), except the dashboard's
--               browser test calls (provider 'browser') and outbound calls a machine answered (answered_by 'machine').
--    included:  packs counted at the most bought this period (billing_addons.period_packs); per-location allowances at
--               the most locations paid for this period (the live subscription's period_quantity) or the open branches.
CREATE OR REPLACE FUNCTION app_plan_usage(p_tenant uuid, p_now timestamptz)
RETURNS TABLE (metric text, used bigint, included bigint, hard_limit bigint, extra_price numeric, pack_size int, packs int)
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_month timestamptz := date_trunc('month', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_limits jsonb;
  v_features jsonb;
  v_branches bigint;
  v_paid_locations bigint;
  m text;
  v_used bigint;
  v_base bigint;
  v_size int;
  v_packs int;
  v_extra numeric;
BEGIN
  SELECT coalesce(p.limits, '{}'::jsonb), coalesce(p.features, '{}'::jsonb) INTO v_limits, v_features
    FROM tenants t
    LEFT JOIN plans p ON p.id = coalesce(t.plan_id, (SELECT id FROM plans WHERE code = app_trial_plan_code()))
   WHERE t.id = p_tenant;
  IF NOT FOUND THEN RETURN; END IF;
  v_limits := coalesce(v_limits, '{}'::jsonb);
  v_features := coalesce(v_features, '{}'::jsonb);
  SELECT count(*) INTO v_branches FROM branches b WHERE b.tenant_id = p_tenant AND b.deleted_at IS NULL AND b.is_active;
  SELECT coalesce(max(s.period_quantity), 0) INTO v_paid_locations FROM subscriptions s
   WHERE s.tenant_id = p_tenant AND s.status <> 'cancelled' AND s.duplicate_at IS NULL;
  FOREACH m IN ARRAY ARRAY['staff', 'branches', 'aiMinutes', 'sms', 'whatsapp', 'phoneNumbers'] LOOP
    v_used := CASE m
      WHEN 'staff' THEN (SELECT count(*) FROM staff s WHERE s.tenant_id = p_tenant AND s.deleted_at IS NULL AND s.is_active)
      WHEN 'branches' THEN v_branches
      WHEN 'phoneNumbers' THEN (SELECT count(*) FROM phone_numbers n WHERE n.tenant_id = p_tenant AND n.deleted_at IS NULL)
      WHEN 'aiMinutes' THEN (SELECT coalesce(sum(ceil(c.duration_s / 60.0)), 0)::bigint FROM calls c
                              WHERE c.tenant_id = p_tenant AND c.created_at >= v_month AND c.duration_s > 0
                                AND (c.direction = 'outbound' OR c.answered_by = 'ai')
                                AND c.provider::text <> 'browser'
                                AND c.answered_by IS DISTINCT FROM 'machine')
      WHEN 'sms' THEN (SELECT count(*) FROM notification_log l
                        WHERE l.tenant_id = p_tenant AND l.channel = 'sms' AND l.status IN ('sent', 'delivered', 'read')
                          AND coalesce(l.sent_at, l.created_at) >= v_month)
      WHEN 'whatsapp' THEN (SELECT count(*) FROM wa_message_costs w WHERE w.tenant_id = p_tenant AND w.billable AND w.at >= v_month)
    END;
    v_base := CASE WHEN jsonb_typeof(v_limits -> m) = 'number' THEN (v_limits ->> m)::numeric::bigint END;
    IF v_base IS NOT NULL AND coalesce((v_features ->> 'perLocation')::boolean, false) AND m IN ('aiMinutes', 'sms', 'whatsapp', 'phoneNumbers') THEN
      v_base := v_base * greatest(v_branches, v_paid_locations, 1);
    END IF;
    v_size := CASE WHEN jsonb_typeof(v_features -> 'packs' -> m -> 'size') = 'number' THEN (v_features -> 'packs' -> m ->> 'size')::int END;
    v_packs := coalesce((SELECT greatest(a.packs, a.period_packs) FROM billing_addons a WHERE a.tenant_id = p_tenant AND a.metric = m), 0);
    IF v_base IS NOT NULL AND v_size IS NOT NULL THEN v_base := v_base + v_size::bigint * v_packs; END IF;
    v_extra := CASE WHEN jsonb_typeof(v_features -> 'extra' -> m -> 'price') = 'number' THEN (v_features -> 'extra' -> m ->> 'price')::numeric END;
    metric := m; used := v_used; included := v_base; pack_size := v_size; packs := v_packs; extra_price := v_extra;
    hard_limit := CASE WHEN v_extra IS NULL THEN v_base END;
    RETURN NEXT;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION app_plan_usage(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_plan_usage(uuid, timestamptz) TO app_user, app_admin;

-- 9. Grants (item 23, coordinator's decision): app_billing_scan lists every salon's id, so app_user (every API request)
--    may not run it; the worker lists salons with app_rpt_tenants() as the stats rebuild does (its login is app_user).
--    app_plan_subscribers returns per-plan counts only (no ids): it stays app_user's (BillingService.adminPlans runs on
--    the API's client) and is granted to app_platform too. app_platform is made here as 20261211000500_super_admin
--    makes it (that migration runs after this one).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_platform') THEN CREATE ROLE app_platform NOLOGIN BYPASSRLS; END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app_billing_scan(uuid, int) FROM app_user;
GRANT EXECUTE ON FUNCTION app_billing_scan(uuid, int) TO app_admin;
GRANT EXECUTE ON FUNCTION app_plan_subscribers(uuid) TO app_admin, app_platform;

SELECT app_secure_all();
