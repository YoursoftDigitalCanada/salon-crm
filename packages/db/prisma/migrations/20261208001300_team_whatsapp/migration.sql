-- Phase 11 (PLAN.md §2I "Owner/staff bot", review log #69): a team member's own WhatsApp for the salon's bot. The
-- member asks for a one-time code in the app and sends it from their phone to the salon's WhatsApp number: that proves
-- the number is theirs and is their opt-in (Meta requires one). Then the owner and managers get the morning summary and
-- new-booking alerts, staff their schedule for tomorrow, and they can reply "today", "tomorrow", "done", "late 10".
CREATE TABLE "team_whatsapp" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "membership_id" UUID NOT NULL,
    "phone_e164" TEXT,
    "linked_at" TIMESTAMPTZ(3),
    "code_hash" TEXT,
    "code_expires_at" TIMESTAMPTZ(3),
    "daily_summary" BOOLEAN NOT NULL DEFAULT true,
    "new_bookings" BOOLEAN NOT NULL DEFAULT true,
    "schedule" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_whatsapp_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "team_whatsapp_tenant_id_idx" ON "team_whatsapp"("tenant_id");
CREATE UNIQUE INDEX "team_whatsapp_tenant_id_id_key" ON "team_whatsapp"("tenant_id", "id");
CREATE UNIQUE INDEX "team_whatsapp_membership_id_key" ON "team_whatsapp"("membership_id");
-- One team member per number in a salon.
CREATE UNIQUE INDEX "team_whatsapp_tenant_id_phone_e164_key" ON "team_whatsapp"("tenant_id", "phone_e164");
CREATE UNIQUE INDEX "team_whatsapp_code_hash_key" ON "team_whatsapp"("code_hash");
ALTER TABLE "team_whatsapp" ADD CONSTRAINT "team_whatsapp_membership_id_fkey" FOREIGN KEY ("membership_id") REFERENCES "memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "team_whatsapp" ADD CONSTRAINT "team_whatsapp_phone_check" CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{6,14}$');
ALTER TABLE "team_whatsapp" ADD CONSTRAINT "team_whatsapp_linked_check" CHECK ((phone_e164 IS NULL) = (linked_at IS NULL));

SELECT app_secure_all();

-- The salons whose team bot has someone to write to (the morning summary, tomorrow's schedules): WhatsApp connected,
-- messages on, at least one linked team member. Read across salons by the scheduler, so it runs as the owner.
CREATE OR REPLACE FUNCTION app_team_whatsapp_tenants() RETURNS TABLE (tenant_id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.timezone FROM tenants t
   WHERE t.deleted_at IS NULL AND t.status IN ('trial', 'active', 'past_due') AND 'notifications' = ANY (t.enabled_modules)
     AND EXISTS (SELECT 1 FROM wa_accounts a WHERE a.tenant_id = t.id AND a.deleted_at IS NULL AND a.status = 'connected')
     AND EXISTS (SELECT 1 FROM team_whatsapp w WHERE w.tenant_id = t.id AND w.linked_at IS NOT NULL)
   ORDER BY t.id LIMIT 10000
$$;
ALTER FUNCTION app_team_whatsapp_tenants() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_team_whatsapp_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_team_whatsapp_tenants() TO app_user, app_admin;
