-- Phase 16 (Dev A): the salon side of SaaS billing (PLAN.md §0 "SaaS billing" / "Plan prices", §2A, §5.1, §9
-- billing.dunning, acceptance #12 and #23). Decisions: /p16-devA-decisions.md, copied into PLAN.md's review log.

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. The plans, seeded once as editable placeholders (PLAN.md §0): Solo CA$39/mo (1 stylist), Team CA$79/mo with 3
--    staff + CA$15 per extra staff, Pro/AI CA$199/mo per location (unlimited staff, AI receptionist with a monthly
--    minute allowance). Yearly = 2 months free (10 × monthly). The platform owner edits prices and limits in the
--    super-admin panel; a plan already there (same code) is never overwritten.
--    limits: a number is the allowance, null is unlimited, a missing key is unlimited. aiMinutes, sms and whatsapp are
--    per calendar month (UTC). Numbers not in §0 are copied from the voice agent's PLAN_LIMITS (feature-gate.service.ts:
--    STARTER voiceMinutes 500, sms 500, phoneNumbers 1; PRO sms 2500) and are placeholders to be confirmed by the owner.
--    features.perLocation: the price and the monthly allowances (and included numbers) count once per active branch.
--    features.extra: billed per unit over the allowance instead of refused (Team's extra staff, CA$15 from §0; extra
--    phone numbers CA$4.99, the agent's PhoneNumberAddonSync price). features.packs: allowance sold in packs; a pack
--    with no price is not on sale until the owner sets one.
INSERT INTO plans (code, name, price_monthly, price_yearly, currency, limits, features, provider_plan_ids, is_public, sort)
VALUES
  ('solo', 'Solo', 39.00, 390.00, 'CAD',
   '{"staff": 1, "branches": 1, "aiMinutes": 0, "sms": 500, "whatsapp": null, "phoneNumbers": 0}',
   '{"ai": false, "perLocation": false, "extra": {}, "packs": {}}',
   '{}', true, 1),
  ('team', 'Team', 79.00, 790.00, 'CAD',
   '{"staff": 3, "branches": 1, "aiMinutes": 0, "sms": 500, "whatsapp": null, "phoneNumbers": 0}',
   '{"ai": false, "perLocation": false, "extra": {"staff": {"price": 15}}, "packs": {}}',
   '{}', true, 2),
  ('pro_ai', 'Pro / AI', 199.00, 1990.00, 'CAD',
   '{"staff": null, "branches": null, "aiMinutes": 500, "sms": 2500, "whatsapp": null, "phoneNumbers": 1}',
   '{"ai": true, "perLocation": true, "extra": {"phoneNumbers": {"price": 4.99}}, "packs": {"aiMinutes": {"size": 100, "price": null}, "sms": {"size": 500, "price": null}, "whatsapp": {"size": 1000, "price": null}}}',
   '{}', true, 3)
ON CONFLICT (code) DO NOTHING;

-- The plan a new salon's 14-day trial runs on (and the limits of a salon that has no plan yet).
CREATE OR REPLACE FUNCTION app_trial_plan_code() RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT 'pro_ai'::text $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. Subscriptions: the plan paid for, a downgrade waiting for the period's end, the newest event applied.
ALTER TABLE "subscriptions" ADD COLUMN "plan_id" UUID;
ALTER TABLE "subscriptions" ADD COLUMN "pending_plan_id" UUID;
ALTER TABLE "subscriptions" ADD COLUMN "pending_interval" TEXT;
ALTER TABLE "subscriptions" ADD COLUMN "provider_price_id" TEXT;
ALTER TABLE "subscriptions" ADD COLUMN "last_event_at" TIMESTAMPTZ(3);
ALTER TABLE "subscriptions" ADD COLUMN "cancelled_at" TIMESTAMPTZ(3);
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_pending_plan_id_fkey" FOREIGN KEY ("pending_plan_id") REFERENCES "plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_provider_chk" CHECK (provider IN ('stripe', 'razorpay'));
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_interval_chk" CHECK ("interval" IN ('month', 'year') AND (pending_interval IS NULL OR pending_interval IN ('month', 'year')));
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_quantity_chk" CHECK (quantity >= 1);
-- One live subscription per salon (a cancelled one stays as history).
CREATE UNIQUE INDEX "subscriptions_one_live_per_tenant" ON "subscriptions"("tenant_id") WHERE status <> 'cancelled';

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. The platform's invoices to salons: numbered SC-000001… by the database, one row per provider invoice.
CREATE SEQUENCE IF NOT EXISTS "platform_invoice_number_seq";
ALTER TABLE "platform_invoices" ALTER COLUMN "number" SET DEFAULT ('SC-'::text || lpad((nextval('platform_invoice_number_seq'::regclass))::text, 6, '0'::text));
ALTER TABLE "platform_invoices" ADD COLUMN "provider" TEXT;
ALTER TABLE "platform_invoices" ADD COLUMN "subtotal" DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE "platform_invoices" ADD COLUMN "period_start" TIMESTAMPTZ(3);
ALTER TABLE "platform_invoices" ADD COLUMN "period_end" TIMESTAMPTZ(3);
ALTER TABLE "platform_invoices" ADD COLUMN "lines" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "platform_invoices" ADD COLUMN "hosted_url" TEXT;
CREATE UNIQUE INDEX "platform_invoices_provider_invoice_key" ON "platform_invoices"("provider", "provider_invoice_id") WHERE provider_invoice_id IS NOT NULL;
CREATE UNIQUE INDEX "platform_invoices_tenant_id_id_key" ON "platform_invoices"("tenant_id", "id");

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. New tables (models in prisma/schema/billing.prisma).
CREATE TABLE "tenant_billing" (
    "tenant_id" UUID NOT NULL,
    "provider" TEXT,
    "provider_customer_id" TEXT,
    "past_due_since" TIMESTAMPTZ(3),
    "restricted_since" TIMESTAMPTZ(3),
    "restricted_reason" TEXT,
    "suspended_since" TIMESTAMPTZ(3),
    "restored_at" TIMESTAMPTZ(3),
    "admin_suspended_at" TIMESTAMPTZ(3),
    "admin_suspended_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_billing_pkey" PRIMARY KEY ("tenant_id"),
    CONSTRAINT "tenant_billing_provider_chk" CHECK (provider IS NULL OR provider IN ('stripe', 'razorpay')),
    CONSTRAINT "tenant_billing_reason_chk" CHECK (restricted_reason IS NULL OR restricted_reason IN ('trial_ended', 'payment_failed', 'cancelled')),
    CONSTRAINT "tenant_billing_admin_reason_len" CHECK (admin_suspended_reason IS NULL OR char_length(admin_suspended_reason) <= 500)
);
CREATE UNIQUE INDEX "tenant_billing_provider_provider_customer_id_key" ON "tenant_billing"("provider", "provider_customer_id");
ALTER TABLE "tenant_billing" ADD CONSTRAINT "tenant_billing_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "billing_addons" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "metric" TEXT NOT NULL,
    "packs" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_addons_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_addons_metric_chk" CHECK (metric IN ('aiMinutes', 'sms', 'whatsapp')),
    CONSTRAINT "billing_addons_packs_chk" CHECK (packs BETWEEN 0 AND 1000)
);
CREATE UNIQUE INDEX "billing_addons_tenant_id_id_key" ON "billing_addons"("tenant_id", "id");
CREATE UNIQUE INDEX "billing_addons_tenant_id_metric_key" ON "billing_addons"("tenant_id", "metric");
ALTER TABLE "billing_addons" ADD CONSTRAINT "billing_addons_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "billing_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "event_created" TIMESTAMPTZ(3) NOT NULL,
    "outcome" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_events_outcome_chk" CHECK (outcome IN ('applied', 'stale', 'ignored'))
);
CREATE UNIQUE INDEX "billing_events_tenant_id_id_key" ON "billing_events"("tenant_id", "id");
CREATE UNIQUE INDEX "billing_events_provider_event_id_key" ON "billing_events"("provider", "event_id");
CREATE INDEX "billing_events_tenant_id_created_at_idx" ON "billing_events"("tenant_id", "created_at");
ALTER TABLE "billing_events" ADD CONSTRAINT "billing_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "billing_notices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "sent_to" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_notices_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "billing_notices_tenant_id_id_key" ON "billing_notices"("tenant_id", "id");
CREATE UNIQUE INDEX "billing_notices_tenant_id_kind_key_key" ON "billing_notices"("tenant_id", "kind", "key");
ALTER TABLE "billing_notices" ADD CONSTRAINT "billing_notices_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------------
-- 5. Usage against the plan, for one salon, inside its own transaction (RLS applies: another salon's id counts nothing).
--    Shared by the API (limits where the action happens, the Billing page), the voice service (the AI answering) and
--    the worker (the AI dialling, usage_counters). One row per metric:
--      used        what the salon has now (staff, branches, phone numbers) or used this calendar month, UTC (the rest);
--      included    the plan's allowance (× active branches on a per-location plan), + packs bought; null = unlimited;
--      hard_limit  where the action is refused: null when unlimited or when extra units are billed instead (extra);
--      extra_price the price per unit over the allowance, when the plan bills extras instead of refusing them.
--    aiMinutes: every call the AI took or placed, each started minute counted (ceil(duration_s / 60)).
--    sms: texts the salon's messages sent (notification_log, channel sms, sent / delivered / read).
--    whatsapp: billable WhatsApp messages Meta charged (wa_message_costs.billable), counted as "conversations".
CREATE OR REPLACE FUNCTION app_plan_usage(p_tenant uuid, p_now timestamptz)
RETURNS TABLE (metric text, used bigint, included bigint, hard_limit bigint, extra_price numeric, pack_size int, packs int)
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_month timestamptz := date_trunc('month', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_limits jsonb;
  v_features jsonb;
  v_branches bigint;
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
  FOREACH m IN ARRAY ARRAY['staff', 'branches', 'aiMinutes', 'sms', 'whatsapp', 'phoneNumbers'] LOOP
    v_used := CASE m
      WHEN 'staff' THEN (SELECT count(*) FROM staff s WHERE s.tenant_id = p_tenant AND s.deleted_at IS NULL AND s.is_active)
      WHEN 'branches' THEN v_branches
      WHEN 'phoneNumbers' THEN (SELECT count(*) FROM phone_numbers n WHERE n.tenant_id = p_tenant AND n.deleted_at IS NULL)
      WHEN 'aiMinutes' THEN (SELECT coalesce(sum(ceil(c.duration_s / 60.0)), 0)::bigint FROM calls c
                              WHERE c.tenant_id = p_tenant AND c.created_at >= v_month AND c.duration_s > 0
                                AND (c.direction = 'outbound' OR c.answered_by = 'ai'))
      WHEN 'sms' THEN (SELECT count(*) FROM notification_log l
                        WHERE l.tenant_id = p_tenant AND l.channel = 'sms' AND l.status IN ('sent', 'delivered', 'read')
                          AND coalesce(l.sent_at, l.created_at) >= v_month)
      WHEN 'whatsapp' THEN (SELECT count(*) FROM wa_message_costs w WHERE w.tenant_id = p_tenant AND w.billable AND w.at >= v_month)
    END;
    v_base := CASE WHEN jsonb_typeof(v_limits -> m) = 'number' THEN (v_limits ->> m)::numeric::bigint END;
    IF v_base IS NOT NULL AND coalesce((v_features ->> 'perLocation')::boolean, false) AND m IN ('aiMinutes', 'sms', 'whatsapp', 'phoneNumbers') THEN
      v_base := v_base * greatest(v_branches, 1);
    END IF;
    v_size := CASE WHEN jsonb_typeof(v_features -> 'packs' -> m -> 'size') = 'number' THEN (v_features -> 'packs' -> m ->> 'size')::int END;
    v_packs := coalesce((SELECT a.packs FROM billing_addons a WHERE a.tenant_id = p_tenant AND a.metric = m), 0);
    IF v_base IS NOT NULL AND v_size IS NOT NULL THEN v_base := v_base + v_size::bigint * v_packs; END IF;
    v_extra := CASE WHEN jsonb_typeof(v_features -> 'extra' -> m -> 'price') = 'number' THEN (v_features -> 'extra' -> m ->> 'price')::numeric END;
    metric := m; used := v_used; included := v_base; pack_size := v_size; packs := v_packs; extra_price := v_extra;
    hard_limit := CASE WHEN v_extra IS NULL THEN v_base END;
    RETURN NEXT;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION app_plan_usage(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_plan_usage(uuid, timestamptz) TO app_user, app_admin;

-- ---------------------------------------------------------------------------------------------------------------------
-- 6. Lookups that see across salons (SECURITY DEFINER, ids only, as 20261207000300_auth_lookups).
-- A provider webhook's salon: by the provider's customer id, else its subscription id. Never by metadata alone.
CREATE OR REPLACE FUNCTION app_tenant_by_billing_ref(p_provider text, p_customer text, p_subscription text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(
    (SELECT b.tenant_id FROM tenant_billing b JOIN tenants t ON t.id = b.tenant_id
      WHERE p_customer IS NOT NULL AND b.provider = p_provider AND b.provider_customer_id = p_customer AND t.deleted_at IS NULL),
    (SELECT s.tenant_id FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
      WHERE p_subscription IS NOT NULL AND s.provider = p_provider AND s.provider_subscription_id = p_subscription AND t.deleted_at IS NULL)
  )
$$;
ALTER FUNCTION app_tenant_by_billing_ref(text, text, text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenant_by_billing_ref(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_by_billing_ref(text, text, text) TO app_user, app_admin;

-- The worker's billing job: salons still on the books, in id order, a page at a time.
CREATE OR REPLACE FUNCTION app_billing_scan(p_after uuid, p_limit int) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id FROM tenants t
   WHERE t.deleted_at IS NULL AND t.status <> 'cancelled' AND (p_after IS NULL OR t.id > p_after)
   ORDER BY t.id LIMIT LEAST(GREATEST(p_limit, 0), 1000)
$$;
ALTER FUNCTION app_billing_scan(uuid, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_billing_scan(uuid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_billing_scan(uuid, int) TO app_user, app_admin;

SELECT app_secure_all();
