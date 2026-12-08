-- Phase 14 (PLAN.md §2F leads, §5.5): a lead keeps its phone in E.164 (normalised with the salon's country; the
-- client match when it is converted), and a Facebook / Instagram Lead Ads lead keeps Meta's ids. Meta can deliver the
-- same leadgen webhook more than once: (tenant_id, meta_leadgen_id) makes it one lead.
ALTER TABLE "leads"
  ADD COLUMN "phone_e164" TEXT,
  ADD COLUMN "meta_leadgen_id" TEXT,
  ADD COLUMN "meta_form_id" TEXT,
  ADD COLUMN "meta_page_id" TEXT;
-- What was typed already in E.164 is kept as such; the rest ("416-555-0100") is normalised with the salon's country by
-- the worker's one-time backfill at start-up (apps/worker/src/leads/backfill.ts, through app_leads_phone_backfill) and
-- by POST /leads/:id/convert; a number that can't be read stays null.
UPDATE "leads" SET "phone_e164" = regexp_replace("phone", '[\s().-]', '', 'g')
 WHERE "phone" IS NOT NULL AND regexp_replace("phone", '[\s().-]', '', 'g') ~ '^\+[1-9][0-9]{6,14}$';
ALTER TABLE "leads" ADD CONSTRAINT "leads_phone_e164_check" CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{6,14}$');
CREATE UNIQUE INDEX "leads_tenant_id_meta_leadgen_id_key" ON "leads"("tenant_id", "meta_leadgen_id");
CREATE INDEX "leads_tenant_id_phone_e164_idx" ON "leads"("tenant_id", "phone_e164");

-- The Facebook Page each salon connected for Lead Ads (the Page token is encrypted in integrations, provider
-- meta_leads). A Page belongs to one salon on the platform; one Page per salon.
CREATE TABLE "meta_lead_pages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "page_id" TEXT NOT NULL,
    "page_name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "meta_lead_pages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "meta_lead_pages_page_id_key" ON "meta_lead_pages"("page_id");
CREATE UNIQUE INDEX "meta_lead_pages_tenant_id_id_key" ON "meta_lead_pages"("tenant_id", "id");
CREATE UNIQUE INDEX "meta_lead_pages_tenant_id_key" ON "meta_lead_pages"("tenant_id");
CREATE INDEX "meta_lead_pages_tenant_id_idx" ON "meta_lead_pages"("tenant_id");
ALTER TABLE "meta_lead_pages" ADD CONSTRAINT "meta_lead_pages_page_id_check" CHECK (page_id ~ '^[0-9]{1,32}$');

SELECT app_secure_all();

-- POST /hooks/meta-leads: Meta's leadgen webhook names the Page, not the salon (as app_tenant_by_wa_phone_id).
CREATE OR REPLACE FUNCTION app_tenant_by_meta_page(p_page_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p.tenant_id FROM meta_lead_pages p JOIN tenants t ON t.id = p.tenant_id
   WHERE p.page_id = p_page_id AND t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due')
   LIMIT 1
$$;
ALTER FUNCTION app_tenant_by_meta_page(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenant_by_meta_page(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_by_meta_page(text) TO app_user, app_admin;

-- The worker's lead phone backfill (ids, the phone as typed and the salon's country; as app_tasks_due): leads with a
-- phone and no phone_e164, after p_after in id order, in salons that can use the app.
CREATE OR REPLACE FUNCTION app_leads_phone_backfill(p_after uuid, p_limit int) RETURNS TABLE (tenant_id uuid, lead_id uuid, phone text, country text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.tenant_id, l.id, l.phone, t.country FROM leads l JOIN tenants t ON t.id = l.tenant_id
   WHERE l.phone_e164 IS NULL AND l.phone IS NOT NULL AND btrim(l.phone) <> '' AND l.deleted_at IS NULL
     AND t.deleted_at IS NULL AND (p_after IS NULL OR l.id > p_after)
   ORDER BY l.id LIMIT LEAST(GREATEST(p_limit, 0), 1000)
$$;
ALTER FUNCTION app_leads_phone_backfill(uuid, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_leads_phone_backfill(uuid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_leads_phone_backfill(uuid, int) TO app_user, app_admin;
